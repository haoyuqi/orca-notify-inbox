import type { AttachmentMetadata } from '../store/types.ts';

export const MAX_ATTACHMENTS = 2;
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENT_BASE64_LENGTH = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
export const MAX_ATTACHMENT_FILENAME_LENGTH = 128;

export const MAX_IMAGE_WIDTH = 4096;
export const MAX_IMAGE_HEIGHT = 4096;
export const MAX_IMAGE_PIXELS = MAX_IMAGE_WIDTH * MAX_IMAGE_HEIGHT;

export const DEFAULT_IMAGE_WORKER_TIMEOUT_MS = 5_000;
export const DEFAULT_IMAGE_WORKER_MAX_OLD_GEN_MB = 64;
export const DEFAULT_IMAGE_WORKER_MAX_YOUNG_GEN_MB = 16;
export const DEFAULT_IMAGE_WORKER_STACK_MB = 4;

export const SUPPORTED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg'] as const;
export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

export const MIME_TO_EXTENSION: Readonly<Record<SupportedImageMimeType, 'png' | 'jpg'>> =
  Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
  });

export const EXTENSION_TO_MIME: Readonly<Record<'png' | 'jpg', SupportedImageMimeType>> =
  Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
  });

export type AttachmentValidationErrorCode =
  | 'invalid_attachment_base64'
  | 'attachment_too_large'
  | 'too_many_attachments'
  | 'unsupported_attachment_type'
  | 'invalid_image_signature'
  | 'mime_mismatch'
  | 'corrupt_image'
  | 'image_dimensions_exceeded'
  | 'attachment_validation_timeout'
  | 'attachment_validation_failed';

export class AttachmentValidationError extends Error {
  readonly code: AttachmentValidationErrorCode;
  readonly status: 400 | 413;

  constructor(code: AttachmentValidationErrorCode, message: string, status: 400 | 413 = 400) {
    super(message);
    this.name = 'AttachmentValidationError';
    this.code = code;
    this.status = status;
  }
}

export type AttachmentStoreErrorCode =
  | 'ATTACHMENT_SYMLINK_REJECTED'
  | 'ATTACHMENT_INSECURE_PERMISSIONS'
  | 'ATTACHMENT_INVALID_PATH'
  | 'ATTACHMENT_NOT_FOUND'
  | 'ATTACHMENT_INTEGRITY_ERROR'
  | 'ATTACHMENT_IO_ERROR';

export class AttachmentStoreError extends Error {
  readonly code: AttachmentStoreErrorCode;

  constructor(code: AttachmentStoreErrorCode, message: string) {
    super(message);
    this.name = 'AttachmentStoreError';
    this.code = code;
  }
}

export interface ValidatedImageMetadata {
  readonly mimeType: SupportedImageMimeType;
  readonly width: number;
  readonly height: number;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ValidatedAttachment extends ValidatedImageMetadata {
  readonly id: string;
  readonly displayFilename: string;
  readonly bytes: Buffer;
}

export interface ValidateImageOptions {
  readonly timeoutMs?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly maxPixels?: number;
  readonly maxBytes?: number;
  readonly maxOldGenerationSizeMb?: number;
  readonly maxYoungGenerationSizeMb?: number;
  readonly stackSizeMb?: number;
}

export interface ReadAttachmentResult {
  readonly metadata: AttachmentMetadata;
  readonly bytes: Buffer;
}
