import type { AttachmentMetadata } from '../store/types.ts';

export const MAX_ATTACHMENTS = 2;
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENT_BASE64_LENGTH = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;
export const MAX_ATTACHMENT_FILENAME_LENGTH = 128;

export const MAX_IMAGE_WIDTH = 4096;
export const MAX_IMAGE_HEIGHT = 4096;
export const MAX_IMAGE_PIXELS = MAX_IMAGE_WIDTH * MAX_IMAGE_HEIGHT;

export const MAX_PDF_PAGES = 50;
export const MAX_PDF_OBJECTS = 2_000;
export const MAX_PDF_INFLATED_STREAM_BYTES = 8 * 1024 * 1024;
export const MAX_PDF_TOTAL_INFLATED_BYTES = 16 * 1024 * 1024;
export const MAX_PDF_DECOMPRESSION_RATIO = 100;
export const MAX_PDF_RENDER_WIDTH = 1600;
export const MAX_PDF_RENDER_HEIGHT = 1600;
export const DEFAULT_PDF_RENDER_WIDTH = 960;
export const DEFAULT_PDF_RENDER_HEIGHT = 1242;

export const DEFAULT_IMAGE_WORKER_TIMEOUT_MS = 5_000;
export const DEFAULT_IMAGE_WORKER_MAX_OLD_GEN_MB = 64;
export const DEFAULT_IMAGE_WORKER_MAX_YOUNG_GEN_MB = 16;
export const DEFAULT_IMAGE_WORKER_STACK_MB = 4;

export const DEFAULT_PDF_WORKER_TIMEOUT_MS = 5_000;
export const DEFAULT_PDF_WORKER_MAX_OLD_GEN_MB = 64;
export const DEFAULT_PDF_WORKER_MAX_YOUNG_GEN_MB = 16;
export const DEFAULT_PDF_WORKER_STACK_MB = 4;

export const SUPPORTED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg'] as const;
export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number];

export const SUPPORTED_PDF_MIME_TYPE = 'application/pdf' as const;
export type SupportedPdfMimeType = typeof SUPPORTED_PDF_MIME_TYPE;

export const SUPPORTED_ATTACHMENT_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'application/pdf',
] as const;
export type SupportedAttachmentMimeType = (typeof SUPPORTED_ATTACHMENT_MIME_TYPES)[number];

export const MIME_TO_EXTENSION: Readonly<Record<SupportedAttachmentMimeType, 'png' | 'jpg' | 'pdf'>> =
  Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'application/pdf': 'pdf',
  });

export const EXTENSION_TO_MIME: Readonly<Record<'png' | 'jpg' | 'pdf', SupportedAttachmentMimeType>> =
  Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    pdf: 'application/pdf',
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
  | 'attachment_validation_failed'
  | 'invalid_pdf_signature'
  | 'corrupt_pdf'
  | 'pdf_encrypted'
  | 'pdf_active_content_rejected'
  | 'pdf_embedded_file_rejected'
  | 'pdf_page_limit_exceeded'
  | 'pdf_object_limit_exceeded'
  | 'pdf_decompression_bomb'
  | 'pdf_page_out_of_range'
  | 'pdf_render_cancelled'
  | 'pdf_render_timeout'
  | 'pdf_render_failed';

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

export interface ValidatedPdfMetadata {
  readonly mimeType: SupportedPdfMimeType;
  readonly pageCount: number;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ValidatedAttachment {
  readonly id: string;
  readonly displayFilename: string;
  readonly mimeType: SupportedAttachmentMimeType;
  readonly width?: number;
  readonly height?: number;
  readonly pageCount?: number;
  readonly sizeBytes: number;
  readonly sha256: string;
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

export interface ValidatePdfOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxPages?: number;
  readonly maxObjects?: number;
  readonly maxInflatedStreamBytes?: number;
  readonly maxTotalInflatedBytes?: number;
  readonly maxDecompressionRatio?: number;
  readonly maxOldGenerationSizeMb?: number;
  readonly maxYoungGenerationSizeMb?: number;
  readonly stackSizeMb?: number;
}

export interface ValidateAttachmentOptions extends ValidateImageOptions {
  readonly maxPages?: number;
  readonly maxObjects?: number;
  readonly maxInflatedStreamBytes?: number;
  readonly maxTotalInflatedBytes?: number;
  readonly maxDecompressionRatio?: number;
}

export interface RenderPdfPageOptions {
  readonly requestKey: string;
  readonly bytes: Buffer;
  readonly pageNumber: number;
  readonly signal?: AbortSignal;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly maxPages?: number;
  readonly maxObjects?: number;
  readonly maxInflatedStreamBytes?: number;
  readonly maxTotalInflatedBytes?: number;
  readonly maxDecompressionRatio?: number;
  readonly maxOldGenerationSizeMb?: number;
  readonly maxYoungGenerationSizeMb?: number;
  readonly stackSizeMb?: number;
}

export interface RenderedPdfPage {
  readonly pageNumber: number;
  readonly pageCount: number;
  readonly mimeType: 'image/png';
  readonly width: number;
  readonly height: number;
  readonly bytes: Buffer;
  readonly sha256: string;
}

export interface ReadAttachmentResult {
  readonly metadata: AttachmentMetadata;
  readonly bytes: Buffer;
}
