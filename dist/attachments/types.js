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
export const SUPPORTED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg'];
export const SUPPORTED_PDF_MIME_TYPE = 'application/pdf';
export const SUPPORTED_ATTACHMENT_MIME_TYPES = [
    'image/png',
    'image/jpeg',
    'application/pdf',
];
export const MIME_TO_EXTENSION = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'application/pdf': 'pdf',
});
export const EXTENSION_TO_MIME = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    pdf: 'application/pdf',
});
export class AttachmentValidationError extends Error {
    code;
    status;
    constructor(code, message, status = 400) {
        super(message);
        this.name = 'AttachmentValidationError';
        this.code = code;
        this.status = status;
    }
}
export class AttachmentStoreError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'AttachmentStoreError';
        this.code = code;
    }
}
