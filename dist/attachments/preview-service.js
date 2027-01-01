import { PdfPageRenderer } from "./pdf-renderer.js";
import { AttachmentStoreError, AttachmentValidationError, } from "./types.js";
export class AttachmentPreviewError extends Error {
    code;
    status;
    constructor(code, message, status = 400) {
        super(message);
        this.name = 'AttachmentPreviewError';
        this.code = code;
        this.status = status;
    }
}
function isVisibleEvent(event) {
    return event.status === 'accepted' || event.status === 'opened';
}
function isImageMime(mimeType) {
    return mimeType === 'image/png' || mimeType === 'image/jpeg';
}
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
function mapStoreError(error) {
    if (error instanceof AttachmentStoreError) {
        if (error.code === 'ATTACHMENT_NOT_FOUND') {
            return new AttachmentPreviewError('not_found', 'Attachment not found', 404);
        }
        if (error.code === 'ATTACHMENT_INVALID_PATH') {
            return new AttachmentPreviewError('not_found', 'Attachment not found', 404);
        }
        return new AttachmentPreviewError('integrity_error', 'Attachment could not be safely read', 500);
    }
    return new AttachmentPreviewError('integrity_error', 'Attachment could not be safely read', 500);
}
function mapValidationError(error) {
    if (error instanceof AttachmentValidationError) {
        switch (error.code) {
            case 'attachment_too_large':
                return new AttachmentPreviewError('attachment_too_large', 'Attachment exceeds maximum allowed size', 413);
            case 'pdf_page_out_of_range':
                return new AttachmentPreviewError('pdf_page_out_of_range', 'Requested PDF page is out of range', 400);
            case 'pdf_render_cancelled':
                return new AttachmentPreviewError('pdf_render_cancelled', 'PDF page render was cancelled', 400);
            case 'pdf_render_timeout':
                return new AttachmentPreviewError('pdf_render_timeout', 'PDF page render timed out', 400);
            default:
                return new AttachmentPreviewError('pdf_render_failed', 'Unable to render PDF page preview', 400);
        }
    }
    return new AttachmentPreviewError('pdf_render_failed', 'Unable to render PDF page preview', 400);
}
/**
 * Guarded host-side attachment preview service serving original validated
 * PNG/JPEG images and bounded on-demand rendered PDF page PNGs strictly over
 * authorized Orca device RPC contexts without exposing host filesystem paths.
 */
export class AttachmentPreviewService {
    eventStore;
    attachmentStore;
    accessGuard;
    pdfRenderer;
    constructor(options) {
        this.eventStore = options.eventStore;
        this.attachmentStore = options.attachmentStore;
        this.accessGuard = options.accessGuard;
        this.pdfRenderer = options.pdfRenderer ?? new PdfPageRenderer();
    }
    /**
     * Read and return an authorized original PNG/JPEG attachment as base64.
     */
    getImagePreview(context, eventId, attachmentId) {
        this.accessGuard.assertAuthorized(context, 'attachment.read');
        const meta = this.requireAttachmentMetadata(eventId, attachmentId);
        if (!isImageMime(meta.mimeType)) {
            throw new AttachmentPreviewError('unsupported_attachment_type', 'Attachment is not a previewable image', 400);
        }
        let readResult;
        try {
            readResult = this.attachmentStore.readAttachment(eventId, attachmentId, meta);
        }
        catch (error) {
            throw mapStoreError(error);
        }
        return {
            eventId,
            attachmentId,
            filename: meta.filename,
            mimeType: meta.mimeType,
            sizeBytes: readResult.bytes.length,
            width: meta.width ?? null,
            height: meta.height ?? null,
            sha256: readResult.metadata.sha256,
            dataBase64: readResult.bytes.toString('base64'),
        };
    }
    /**
     * Render a single 1-based PDF page on demand inside an isolated worker,
     * cancelling any superseded in-flight render for the same caller/attachment.
     */
    async getPdfPagePreview(context, eventId, attachmentId, pageNumber, options = {}) {
        const principal = this.accessGuard.assertAuthorized(context, 'attachment.read');
        const meta = this.requireAttachmentMetadata(eventId, attachmentId);
        if (meta.mimeType !== 'application/pdf') {
            throw new AttachmentPreviewError('unsupported_attachment_type', 'Attachment is not a PDF document', 400);
        }
        if (!Number.isInteger(pageNumber) || pageNumber < 1) {
            throw new AttachmentPreviewError('pdf_page_out_of_range', 'PDF pageNumber must be a positive integer', 400);
        }
        if (meta.pageCount !== undefined && pageNumber > meta.pageCount) {
            throw new AttachmentPreviewError('pdf_page_out_of_range', 'Requested PDF page is out of range', 400);
        }
        let readResult;
        try {
            readResult = this.attachmentStore.readAttachment(eventId, attachmentId, meta);
        }
        catch (error) {
            throw mapStoreError(error);
        }
        const callerKey = principal.sessionId ?? principal.deviceId;
        const baseKey = `${principal.hostId}:${callerKey}:${eventId}:${attachmentId}`;
        const requestKey = isNonEmptyString(options.requestKey) ? `${baseKey}:${options.requestKey}` : baseKey;
        try {
            const rendered = await this.pdfRenderer.renderPage({
                requestKey,
                bytes: readResult.bytes,
                pageNumber,
                ...(options.signal !== undefined ? { signal: options.signal } : {}),
                ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
                ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
                ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            });
            return {
                eventId,
                attachmentId,
                filename: meta.filename,
                pageNumber: rendered.pageNumber,
                pageCount: rendered.pageCount,
                mimeType: 'image/png',
                width: rendered.width,
                height: rendered.height,
                sha256: rendered.sha256,
                dataBase64: rendered.bytes.toString('base64'),
            };
        }
        catch (error) {
            throw mapValidationError(error);
        }
    }
    /**
     * Cancel all active PDF page renders managed by this service.
     */
    dispose() {
        this.pdfRenderer.dispose();
    }
    requireAttachmentMetadata(eventId, attachmentId) {
        if (!isNonEmptyString(eventId) || !isNonEmptyString(attachmentId)) {
            throw new AttachmentPreviewError('invalid_argument', 'eventId and attachmentId must be non-empty strings', 400);
        }
        const event = this.eventStore.getById(eventId);
        if (!event || !isVisibleEvent(event)) {
            throw new AttachmentPreviewError('not_found', 'Attachment not found', 404);
        }
        const meta = event.attachments.find((att) => att.id === attachmentId);
        if (!meta) {
            throw new AttachmentPreviewError('not_found', 'Attachment not found', 404);
        }
        return meta;
    }
}
