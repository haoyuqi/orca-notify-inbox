import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { WireAttachment } from '../events/types.ts';
import { decodeStrictBase64, sanitizeDisplayFilename } from './base64.ts';
import { validatePdfInWorker } from './pdf-validator.ts';
import {
  AttachmentValidationError,
  DEFAULT_IMAGE_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_IMAGE_WORKER_MAX_YOUNG_GEN_MB,
  DEFAULT_IMAGE_WORKER_STACK_MB,
  DEFAULT_IMAGE_WORKER_TIMEOUT_MS,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_WIDTH,
  SUPPORTED_PDF_MIME_TYPE,
  type AttachmentValidationErrorCode,
  type SupportedImageMimeType,
  type ValidateAttachmentOptions,
  type ValidateImageOptions,
  type ValidatedAttachment,
  type ValidatedImageMetadata,
} from './types.ts';

type WorkerResponse =
  | {
      readonly ok: true;
      readonly metadata: ValidatedImageMetadata;
    }
  | {
      readonly ok: false;
      readonly code: AttachmentValidationErrorCode;
      readonly status: 400 | 413;
      readonly message: string;
    };

function isSupportedImageMimeType(mimeType: string): mimeType is SupportedImageMimeType {
  return mimeType === 'image/png' || mimeType === 'image/jpeg';
}

function resolveImageWorkerUrl(): URL {
  const isTs = import.meta.url.endsWith('.ts');
  const preferred = new URL(isTs ? './image-worker.ts' : './image-worker.js', import.meta.url);
  if (existsSync(fileURLToPath(preferred))) {
    return preferred;
  }
  const fallback = new URL(isTs ? './image-worker.js' : './image-worker.ts', import.meta.url);
  if (existsSync(fileURLToPath(fallback))) {
    return fallback;
  }
  throw new AttachmentValidationError(
    'attachment_validation_failed',
    'Image validation worker script could not be located',
    400,
  );
}

/**
 * Validate raw PNG or JPEG bytes inside an isolated `node:worker_threads` worker
 * with bounded timeout and V8 memory resource limits.
 */
export function validateImageInWorker(
  bytes: Buffer,
  declaredMimeType: string,
  options: ValidateImageOptions = {},
): Promise<ValidatedImageMetadata> {
  const normalizedMime = declaredMimeType.trim().toLowerCase();
  if (!isSupportedImageMimeType(normalizedMime)) {
    return Promise.reject(
      new AttachmentValidationError(
        'unsupported_attachment_type',
        `Unsupported image attachment MIME type "${normalizedMime}"`,
        400,
      ),
    );
  }

  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const maxWidth = options.maxWidth ?? MAX_IMAGE_WIDTH;
  const maxHeight = options.maxHeight ?? MAX_IMAGE_HEIGHT;
  const maxPixels = options.maxPixels ?? MAX_IMAGE_PIXELS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMAGE_WORKER_TIMEOUT_MS;
  const maxOldGenerationSizeMb =
    options.maxOldGenerationSizeMb ?? DEFAULT_IMAGE_WORKER_MAX_OLD_GEN_MB;
  const maxYoungGenerationSizeMb =
    options.maxYoungGenerationSizeMb ?? DEFAULT_IMAGE_WORKER_MAX_YOUNG_GEN_MB;
  const stackSizeMb = options.stackSizeMb ?? DEFAULT_IMAGE_WORKER_STACK_MB;

  if (bytes.length === 0) {
    return Promise.reject(
      new AttachmentValidationError('corrupt_image', 'Image payload is empty', 400),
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
    workerUrl = resolveImageWorkerUrl();
  } catch (error) {
    return Promise.reject(error);
  }

  // Transfer an isolated copy so the caller's Buffer remains attached for storage.
  const transferCopy = new Uint8Array(bytes.byteLength);
  transferCopy.set(bytes);

  return new Promise<ValidatedImageMetadata>((resolve, reject) => {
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

    const succeed = (metadata: ValidatedImageMetadata) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(metadata);
    };

    try {
      worker = new Worker(workerUrl, {
        workerData: {
          bytes: transferCopy,
          mimeType: normalizedMime,
          maxWidth,
          maxHeight,
          maxPixels,
          maxBytes,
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
          'Failed to spawn image validation worker',
          400,
        ),
      );
      return;
    }

    timer = setTimeout(() => {
      fail(
        new AttachmentValidationError(
          'attachment_validation_timeout',
          'Image validation timed out',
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
            'Image validation worker returned an invalid response',
            400,
          ),
        );
        return;
      }

      const response = raw as Partial<WorkerResponse>;
      if (response.ok === true && response.metadata) {
        const { mimeType, width, height, sizeBytes, sha256 } = response.metadata;
        if (
          isSupportedImageMimeType(mimeType) &&
          Number.isInteger(width) &&
          Number.isInteger(height) &&
          Number.isInteger(sizeBytes) &&
          typeof sha256 === 'string' &&
          sha256.length === 64
        ) {
          succeed({ mimeType, width, height, sizeBytes, sha256 });
          return;
        }
        fail(
          new AttachmentValidationError(
            'attachment_validation_failed',
            'Image validation worker returned invalid metadata',
            400,
          ),
        );
        return;
      }

      const code =
        typeof response.ok === 'boolean' && response.ok === false && typeof response.code === 'string'
          ? response.code
          : 'attachment_validation_failed';
      const status =
        response.ok === false && response.status === 413 ? 413 : 400;
      const message =
        response.ok === false && typeof response.message === 'string'
          ? response.message
          : 'Image validation failed';
      fail(new AttachmentValidationError(code, message, status));
    });

    worker.once('error', () => {
      fail(
        new AttachmentValidationError(
          'attachment_validation_failed',
          'Image validation worker encountered an error',
          400,
        ),
      );
    });

    worker.once('exit', () => {
      if (!settled) {
        fail(
          new AttachmentValidationError(
            'attachment_validation_failed',
            'Image validation worker exited without a result',
            400,
          ),
        );
      }
    });
  });
}

/**
 * Strictly decode Base64, sanitize display filename, and validate a single PNG, JPEG,
 * or PDF attachment inside an isolated worker thread.
 */
export async function validateAndDecodeAttachment(
  attachment: WireAttachment,
  options: ValidateAttachmentOptions = {},
): Promise<ValidatedAttachment> {
  const mimeType = attachment.mimeType.trim().toLowerCase();
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_BYTES;

  if (mimeType === SUPPORTED_PDF_MIME_TYPE) {
    const bytes = decodeStrictBase64(attachment.contentBase64, maxBytes);
    const pdfOptions = {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
      ...(options.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
      ...(options.maxObjects !== undefined ? { maxObjects: options.maxObjects } : {}),
      ...(options.maxInflatedStreamBytes !== undefined
        ? { maxInflatedStreamBytes: options.maxInflatedStreamBytes }
        : {}),
      ...(options.maxTotalInflatedBytes !== undefined
        ? { maxTotalInflatedBytes: options.maxTotalInflatedBytes }
        : {}),
      ...(options.maxDecompressionRatio !== undefined
        ? { maxDecompressionRatio: options.maxDecompressionRatio }
        : {}),
      ...(options.maxOldGenerationSizeMb !== undefined
        ? { maxOldGenerationSizeMb: options.maxOldGenerationSizeMb }
        : {}),
      ...(options.maxYoungGenerationSizeMb !== undefined
        ? { maxYoungGenerationSizeMb: options.maxYoungGenerationSizeMb }
        : {}),
      ...(options.stackSizeMb !== undefined ? { stackSizeMb: options.stackSizeMb } : {}),
    };
    const metadata = await validatePdfInWorker(bytes, pdfOptions);
    return {
      id: randomUUID(),
      displayFilename: sanitizeDisplayFilename(attachment.filename),
      mimeType: metadata.mimeType,
      pageCount: metadata.pageCount,
      sizeBytes: metadata.sizeBytes,
      sha256: metadata.sha256,
      bytes,
    };
  }

  if (!isSupportedImageMimeType(mimeType)) {
    throw new AttachmentValidationError(
      'unsupported_attachment_type',
      `Unsupported attachment MIME type "${mimeType}"`,
      400,
    );
  }

  const bytes = decodeStrictBase64(attachment.contentBase64, maxBytes);
  const metadata = await validateImageInWorker(bytes, mimeType, options);

  return {
    id: randomUUID(),
    displayFilename: sanitizeDisplayFilename(attachment.filename),
    mimeType: metadata.mimeType,
    width: metadata.width,
    height: metadata.height,
    sizeBytes: metadata.sizeBytes,
    sha256: metadata.sha256,
    bytes,
  };
}

/**
 * Validate and decode all wire attachments for an event before quota deduction or persistence.
 */
export async function validateAndDecodeAttachments(
  attachments: readonly WireAttachment[],
  options: ValidateAttachmentOptions = {},
): Promise<ValidatedAttachment[]> {
  if (attachments.length === 0) {
    return [];
  }
  if (attachments.length > MAX_ATTACHMENTS) {
    throw new AttachmentValidationError(
      'too_many_attachments',
      `Events may include at most ${MAX_ATTACHMENTS} attachments`,
      400,
    );
  }

  const validated: ValidatedAttachment[] = [];
  for (const attachment of attachments) {
    validated.push(await validateAndDecodeAttachment(attachment, options));
  }
  return validated;
}
