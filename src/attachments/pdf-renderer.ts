import { Worker } from 'node:worker_threads';
import { resolvePdfWorkerUrl } from './pdf-validator.ts';
import {
  AttachmentValidationError,
  DEFAULT_PDF_RENDER_HEIGHT,
  DEFAULT_PDF_RENDER_WIDTH,
  DEFAULT_PDF_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_PDF_WORKER_MAX_YOUNG_GEN_MB,
  DEFAULT_PDF_WORKER_STACK_MB,
  DEFAULT_PDF_WORKER_TIMEOUT_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_PDF_DECOMPRESSION_RATIO,
  MAX_PDF_INFLATED_STREAM_BYTES,
  MAX_PDF_OBJECTS,
  MAX_PDF_PAGES,
  MAX_PDF_RENDER_HEIGHT,
  MAX_PDF_RENDER_WIDTH,
  MAX_PDF_TOTAL_INFLATED_BYTES,
  type AttachmentValidationErrorCode,
  type RenderPdfPageOptions,
  type RenderedPdfPage,
} from './types.ts';

type RenderWorkerResponse =
  | {
      readonly ok: true;
      readonly mode: 'renderPage';
      readonly page: {
        readonly pageNumber: number;
        readonly pageCount: number;
        readonly mimeType: 'image/png';
        readonly width: number;
        readonly height: number;
        readonly bytes: Uint8Array;
        readonly sha256: string;
      };
    }
  | {
      readonly ok: false;
      readonly code: AttachmentValidationErrorCode;
      readonly status: 400 | 413;
      readonly message: string;
    };

interface ActiveRenderJob {
  cancel(reason: string): void;
}

/**
 * Worker-isolated, bounded on-demand PDF page renderer with per-`requestKey`
 * stale-request cancellation, `AbortSignal` support, and clean worker disposal.
 */
export class PdfPageRenderer {
  readonly #activeJobs = new Map<string, ActiveRenderJob>();
  #disposed = false;

  get activeCount(): number {
    return this.#activeJobs.size;
  }

  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * Cancel an in-flight render for `requestKey`, if any.
   */
  cancel(requestKey: string): boolean {
    const job = this.#activeJobs.get(requestKey);
    if (!job) {
      return false;
    }
    job.cancel('PDF render request was cancelled');
    return true;
  }

  /**
   * Cancel and terminate all active PDF render workers.
   */
  dispose(): void {
    this.#disposed = true;
    const jobs = [...this.#activeJobs.values()];
    this.#activeJobs.clear();
    for (const job of jobs) {
      job.cancel('PDF page renderer was disposed');
    }
  }

  /**
   * Render a single 1-based PDF page to a self-contained PNG buffer inside an
   * isolated worker thread. Any prior in-flight render for the same `requestKey`
   * is immediately aborted and terminated with `pdf_render_cancelled`.
   */
  renderPage(options: RenderPdfPageOptions): Promise<RenderedPdfPage> {
    if (this.#disposed) {
      return Promise.reject(
        new AttachmentValidationError(
          'pdf_render_cancelled',
          'PDF page renderer has been disposed',
          400,
        ),
      );
    }

    const requestKey = options.requestKey;
    if (typeof requestKey !== 'string' || requestKey.length === 0) {
      return Promise.reject(
        new AttachmentValidationError(
          'pdf_render_failed',
          'PDF render requestKey must be a non-empty string',
          400,
        ),
      );
    }

    // Supersede and immediately terminate any older in-flight render for the same key.
    const existing = this.#activeJobs.get(requestKey);
    if (existing) {
      this.#activeJobs.delete(requestKey);
      existing.cancel('PDF render request was superseded by a newer page request');
    }

    if (options.signal?.aborted) {
      return Promise.reject(
        new AttachmentValidationError(
          'pdf_render_cancelled',
          'PDF render request was cancelled',
          400,
        ),
      );
    }

    const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_BYTES;
    const maxPages = options.maxPages ?? MAX_PDF_PAGES;
    const maxObjects = options.maxObjects ?? MAX_PDF_OBJECTS;
    const maxInflatedStreamBytes = options.maxInflatedStreamBytes ?? MAX_PDF_INFLATED_STREAM_BYTES;
    const maxTotalInflatedBytes = options.maxTotalInflatedBytes ?? MAX_PDF_TOTAL_INFLATED_BYTES;
    const maxDecompressionRatio = options.maxDecompressionRatio ?? MAX_PDF_DECOMPRESSION_RATIO;
    const timeoutMs = options.timeoutMs ?? DEFAULT_PDF_WORKER_TIMEOUT_MS;
    const maxOldGenerationSizeMb =
      options.maxOldGenerationSizeMb ?? DEFAULT_PDF_WORKER_MAX_OLD_GEN_MB;
    const maxYoungGenerationSizeMb =
      options.maxYoungGenerationSizeMb ?? DEFAULT_PDF_WORKER_MAX_YOUNG_GEN_MB;
    const stackSizeMb = options.stackSizeMb ?? DEFAULT_PDF_WORKER_STACK_MB;

    const maxWidth = Math.min(
      MAX_PDF_RENDER_WIDTH,
      Math.max(1, Math.floor(options.maxWidth ?? DEFAULT_PDF_RENDER_WIDTH)),
    );
    const maxHeight = Math.min(
      MAX_PDF_RENDER_HEIGHT,
      Math.max(1, Math.floor(options.maxHeight ?? DEFAULT_PDF_RENDER_HEIGHT)),
    );

    if (options.bytes.length === 0) {
      return Promise.reject(
        new AttachmentValidationError('corrupt_pdf', 'PDF payload is empty', 400),
      );
    }
    if (options.bytes.length > maxBytes) {
      return Promise.reject(
        new AttachmentValidationError(
          'attachment_too_large',
          `Attachment exceeds maximum decoded size of ${maxBytes} bytes`,
          413,
        ),
      );
    }
    if (!Number.isInteger(options.pageNumber) || options.pageNumber < 1) {
      return Promise.reject(
        new AttachmentValidationError(
          'pdf_page_out_of_range',
          'PDF pageNumber must be a positive integer',
          400,
        ),
      );
    }

    let workerUrl: URL;
    try {
      workerUrl = resolvePdfWorkerUrl();
    } catch (error) {
      return Promise.reject(error);
    }

    const transferCopy = new Uint8Array(options.bytes.byteLength);
    transferCopy.set(options.bytes);

    return new Promise<RenderedPdfPage>((resolve, reject) => {
      let settled = false;
      let worker: Worker | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const signal = options.signal;

      const onAbort = () => {
        fail(
          new AttachmentValidationError(
            'pdf_render_cancelled',
            'PDF render request was aborted',
            400,
          ),
        );
      };

      const cleanup = () => {
        if (this.#activeJobs.get(requestKey) === job) {
          this.#activeJobs.delete(requestKey);
        }
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        if (worker !== undefined) {
          const current = worker;
          worker = undefined;
          void current.terminate().catch(() => {});
        }
      };

      const fail = (err: AttachmentValidationError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const succeed = (page: RenderedPdfPage) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(page);
      };

      const job: ActiveRenderJob = {
        cancel(reason: string) {
          fail(new AttachmentValidationError('pdf_render_cancelled', reason, 400));
        },
      };

      this.#activeJobs.set(requestKey, job);

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }

      try {
        worker = new Worker(workerUrl, {
          workerData: {
            mode: 'renderPage',
            bytes: transferCopy,
            pageNumber: options.pageNumber,
            maxWidth,
            maxHeight,
            maxBytes,
            maxPages,
            maxObjects,
            maxInflatedStreamBytes,
            maxTotalInflatedBytes,
            maxDecompressionRatio,
          },
          transferList: [transferCopy.buffer],
          resourceLimits: {
            maxOldGenerationSizeMb,
            maxYoungGenerationSizeMb,
            stackSizeMb,
          },
        });
      } catch {
        fail(
          new AttachmentValidationError(
            'pdf_render_failed',
            'Failed to spawn PDF rendering worker',
            400,
          ),
        );
        return;
      }

      timer = setTimeout(() => {
        fail(
          new AttachmentValidationError(
            'pdf_render_timeout',
            'PDF page rendering timed out',
            400,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      worker.once('message', (raw: unknown) => {
        if (typeof raw !== 'object' || raw === null) {
          fail(
            new AttachmentValidationError(
              'pdf_render_failed',
              'PDF rendering worker returned an invalid response',
              400,
            ),
          );
          return;
        }

        const response = raw as Partial<RenderWorkerResponse>;
        if (response.ok === true && response.page) {
          const { pageNumber, pageCount, mimeType, width, height, bytes, sha256 } = response.page;
          if (
            mimeType === 'image/png' &&
            Number.isInteger(pageNumber) &&
            pageNumber >= 1 &&
            Number.isInteger(pageCount) &&
            pageCount >= pageNumber &&
            Number.isInteger(width) &&
            width >= 1 &&
            width <= MAX_PDF_RENDER_WIDTH &&
            Number.isInteger(height) &&
            height >= 1 &&
            height <= MAX_PDF_RENDER_HEIGHT &&
            bytes instanceof Uint8Array &&
            bytes.byteLength > 0 &&
            typeof sha256 === 'string' &&
            sha256.length === 64
          ) {
            succeed({
              pageNumber,
              pageCount,
              mimeType,
              width,
              height,
              bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
              sha256,
            });
            return;
          }
          fail(
            new AttachmentValidationError(
              'pdf_render_failed',
              'PDF rendering worker returned invalid page output',
              400,
            ),
          );
          return;
        }

        const code =
          response.ok === false && typeof response.code === 'string'
            ? response.code
            : 'pdf_render_failed';
        const status = response.ok === false && response.status === 413 ? 413 : 400;
        const message =
          response.ok === false && typeof response.message === 'string'
            ? response.message
            : 'PDF page rendering failed';
        fail(new AttachmentValidationError(code, message, status));
      });

      worker.once('error', () => {
        fail(
          new AttachmentValidationError(
            'pdf_render_failed',
            'PDF rendering worker encountered an error',
            400,
          ),
        );
      });

      worker.once('exit', () => {
        if (!settled) {
          fail(
            new AttachmentValidationError(
              'pdf_render_failed',
              'PDF rendering worker exited without a result',
              400,
            ),
          );
        }
      });
    });
  }
}
