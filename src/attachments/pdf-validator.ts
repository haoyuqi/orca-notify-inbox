import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  AttachmentValidationError,
  DEFAULT_PDF_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_PDF_WORKER_MAX_YOUNG_GEN_MB,
  DEFAULT_PDF_WORKER_STACK_MB,
  DEFAULT_PDF_WORKER_TIMEOUT_MS,
  MAX_ATTACHMENT_BYTES,
  MAX_PDF_DECOMPRESSION_RATIO,
  MAX_PDF_INFLATED_STREAM_BYTES,
  MAX_PDF_OBJECTS,
  MAX_PDF_PAGES,
  MAX_PDF_TOTAL_INFLATED_BYTES,
  SUPPORTED_PDF_MIME_TYPE,
  type AttachmentValidationErrorCode,
  type ValidatePdfOptions,
  type ValidatedPdfMetadata,
} from './types.ts';

type InspectWorkerResponse =
  | {
      readonly ok: true;
      readonly mode: 'inspect';
      readonly metadata: ValidatedPdfMetadata;
    }
  | {
      readonly ok: false;
      readonly code: AttachmentValidationErrorCode;
      readonly status: 400 | 413;
      readonly message: string;
    };

/**
 * Resolve the PDF worker script URL for both TypeScript source execution and
 * compiled JavaScript `dist/` builds.
 */
export function resolvePdfWorkerUrl(): URL {
  const isTs = import.meta.url.endsWith('.ts');
  const preferred = new URL(isTs ? './pdf-worker.ts' : './pdf-worker.js', import.meta.url);
  if (existsSync(fileURLToPath(preferred))) {
    return preferred;
  }
  const fallback = new URL(isTs ? './pdf-worker.js' : './pdf-worker.ts', import.meta.url);
  if (existsSync(fileURLToPath(fallback))) {
    return fallback;
  }
  throw new AttachmentValidationError(
    'attachment_validation_failed',
    'PDF worker script could not be located',
    400,
  );
}

/**
 * Validate and inspect raw PDF bytes inside an isolated `node:worker_threads`
 * worker with bounded timeout and V8 memory resource limits.
 */
export function validatePdfInWorker(
  bytes: Buffer,
  options: ValidatePdfOptions = {},
): Promise<ValidatedPdfMetadata> {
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

  if (bytes.length === 0) {
    return Promise.reject(
      new AttachmentValidationError('corrupt_pdf', 'PDF payload is empty', 400),
    );
  }
  if (bytes.length > maxBytes) {
    return Promise.reject(
      new AttachmentValidationError(
        'attachment_too_large',
        `Attachment exceeds maximum decoded size of ${maxBytes} bytes`,
        413,
      ),
    );
  }

  let workerUrl: URL;
  try {
    workerUrl = resolvePdfWorkerUrl();
  } catch (error) {
    return Promise.reject(error);
  }

  // Transfer an isolated copy so the caller's Buffer remains intact for storage.
  const transferCopy = new Uint8Array(bytes.byteLength);
  transferCopy.set(bytes);

  return new Promise<ValidatedPdfMetadata>((resolve, reject) => {
    let settled = false;
    let worker: Worker | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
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

    const succeed = (metadata: ValidatedPdfMetadata) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(metadata);
    };

    try {
      worker = new Worker(workerUrl, {
        workerData: {
          mode: 'inspect',
          bytes: transferCopy,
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
          'attachment_validation_failed',
          'Failed to spawn PDF validation worker',
          400,
        ),
      );
      return;
    }

    timer = setTimeout(() => {
      fail(
        new AttachmentValidationError(
          'attachment_validation_timeout',
          'PDF validation timed out',
          400,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    worker.once('message', (raw: unknown) => {
      if (typeof raw !== 'object' || raw === null) {
        fail(
          new AttachmentValidationError(
            'attachment_validation_failed',
            'PDF validation worker returned an invalid response',
            400,
          ),
        );
        return;
      }

      const response = raw as Partial<InspectWorkerResponse>;
      if (response.ok === true && response.metadata) {
        const { mimeType, pageCount, sizeBytes, sha256 } = response.metadata;
        if (
          mimeType === SUPPORTED_PDF_MIME_TYPE &&
          Number.isInteger(pageCount) &&
          pageCount >= 1 &&
          Number.isInteger(sizeBytes) &&
          typeof sha256 === 'string' &&
          sha256.length === 64
        ) {
          succeed({ mimeType, pageCount, sizeBytes, sha256 });
          return;
        }
        fail(
          new AttachmentValidationError(
            'attachment_validation_failed',
            'PDF validation worker returned invalid metadata',
            400,
          ),
        );
        return;
      }

      const code =
        response.ok === false && typeof response.code === 'string'
          ? response.code
          : 'attachment_validation_failed';
      const status = response.ok === false && response.status === 413 ? 413 : 400;
      const message =
        response.ok === false && typeof response.message === 'string'
          ? response.message
          : 'PDF validation failed';
      fail(new AttachmentValidationError(code, message, status));
    });

    worker.once('error', () => {
      fail(
        new AttachmentValidationError(
          'attachment_validation_failed',
          'PDF validation worker encountered an error',
          400,
        ),
      );
    });

    worker.once('exit', () => {
      if (!settled) {
        fail(
          new AttachmentValidationError(
            'attachment_validation_failed',
            'PDF validation worker exited without a result',
            400,
          ),
        );
      }
    });
  });
}
