import type { InboxAccessGuard } from '../inbox/access-guard.ts';
import type { InboxAccessContext } from '../inbox/types.ts';
import type { EventStore } from '../store/event-store.ts';
import type { AttachmentMetadata, StoredEvent } from '../store/types.ts';
import type { AttachmentStore } from './attachment-store.ts';
import { PdfPageRenderer } from './pdf-renderer.ts';
import {
  AttachmentStoreError,
  AttachmentValidationError,
  type SupportedImageMimeType,
} from './types.ts';

export type AttachmentPreviewErrorCode =
  | 'not_found'
  | 'invalid_argument'
  | 'unsupported_attachment_type'
  | 'attachment_too_large'
  | 'pdf_page_out_of_range'
  | 'pdf_render_cancelled'
  | 'pdf_render_timeout'
  | 'pdf_render_failed'
  | 'integrity_error';

export class AttachmentPreviewError extends Error {
  readonly code: AttachmentPreviewErrorCode;
  readonly status: 400 | 404 | 413 | 500;

  constructor(
    code: AttachmentPreviewErrorCode,
    message: string,
    status: 400 | 404 | 413 | 500 = 400,
  ) {
    super(message);
    this.name = 'AttachmentPreviewError';
    this.code = code;
    this.status = status;
  }
}

export interface ImageAttachmentPreview {
  readonly eventId: string;
  readonly attachmentId: string;
  readonly filename: string;
  readonly mimeType: SupportedImageMimeType;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly sha256: string;
  readonly dataBase64: string;
}

export interface PdfPagePreview {
  readonly eventId: string;
  readonly attachmentId: string;
  readonly filename: string;
  readonly pageNumber: number;
  readonly pageCount: number;
  readonly mimeType: 'image/png';
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
  readonly dataBase64: string;
}

export interface PdfPagePreviewOptions {
  readonly requestKey?: string;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AttachmentPreviewServiceOptions {
  readonly eventStore: EventStore;
  readonly attachmentStore: AttachmentStore;
  readonly accessGuard: InboxAccessGuard;
  readonly pdfRenderer?: PdfPageRenderer;
}

function isVisibleEvent(event: StoredEvent): boolean {
  return event.status === 'accepted' || event.status === 'opened';
}

function isImageMime(mimeType: string): mimeType is SupportedImageMimeType {
  return mimeType === 'image/png' || mimeType === 'image/jpeg';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function mapStoreError(error: unknown): AttachmentPreviewError {
  if (error instanceof AttachmentStoreError) {
    if (error.code === 'ATTACHMENT_NOT_FOUND') {
      return new AttachmentPreviewError('not_found', 'Attachment not found', 404);
    }
    if (error.code === 'ATTACHMENT_INVALID_PATH') {
      return new AttachmentPreviewError('not_found', 'Attachment not found', 404);
    }
    return new AttachmentPreviewError(
      'integrity_error',
      'Attachment could not be safely read',
      500,
    );
  }
  return new AttachmentPreviewError('integrity_error', 'Attachment could not be safely read', 500);
}

function mapValidationError(error: unknown): AttachmentPreviewError {
  if (error instanceof AttachmentValidationError) {
    switch (error.code) {
      case 'attachment_too_large':
        return new AttachmentPreviewError(
          'attachment_too_large',
          'Attachment exceeds maximum allowed size',
          413,
        );
      case 'pdf_page_out_of_range':
        return new AttachmentPreviewError(
          'pdf_page_out_of_range',
          'Requested PDF page is out of range',
          400,
        );
      case 'pdf_render_cancelled':
        return new AttachmentPreviewError(
          'pdf_render_cancelled',
          'PDF page render was cancelled',
          400,
        );
      case 'pdf_render_timeout':
        return new AttachmentPreviewError(
          'pdf_render_timeout',
          'PDF page render timed out',
          400,
        );
      default:
        return new AttachmentPreviewError(
          'pdf_render_failed',
          'Unable to render PDF page preview',
          400,
        );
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
  private readonly eventStore: EventStore;
  private readonly attachmentStore: AttachmentStore;
  private readonly accessGuard: InboxAccessGuard;
  private readonly pdfRenderer: PdfPageRenderer;

  constructor(options: AttachmentPreviewServiceOptions) {
    this.eventStore = options.eventStore;
    this.attachmentStore = options.attachmentStore;
    this.accessGuard = options.accessGuard;
    this.pdfRenderer = options.pdfRenderer ?? new PdfPageRenderer();
  }

  /**
   * Read and return an authorized original PNG/JPEG attachment as base64.
   */
  getImagePreview(
    context: InboxAccessContext,
    eventId: string,
    attachmentId: string,
  ): ImageAttachmentPreview {
    this.accessGuard.assertAuthorized(context, 'attachment.read');
    const meta = this.requireAttachmentMetadata(eventId, attachmentId);

    if (!isImageMime(meta.mimeType)) {
      throw new AttachmentPreviewError(
        'unsupported_attachment_type',
        'Attachment is not a previewable image',
        400,
      );
    }

    let readResult;
    try {
      readResult = this.attachmentStore.readAttachment(eventId, attachmentId, meta);
    } catch (error) {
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
  async getPdfPagePreview(
    context: InboxAccessContext,
    eventId: string,
    attachmentId: string,
    pageNumber: number,
    options: PdfPagePreviewOptions = {},
  ): Promise<PdfPagePreview> {
    const principal = this.accessGuard.assertAuthorized(context, 'attachment.read');
    const meta = this.requireAttachmentMetadata(eventId, attachmentId);

    if (meta.mimeType !== 'application/pdf') {
      throw new AttachmentPreviewError(
        'unsupported_attachment_type',
        'Attachment is not a PDF document',
        400,
      );
    }

    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
      throw new AttachmentPreviewError(
        'pdf_page_out_of_range',
        'PDF pageNumber must be a positive integer',
        400,
      );
    }

    if (meta.pageCount !== undefined && pageNumber > meta.pageCount) {
      throw new AttachmentPreviewError(
        'pdf_page_out_of_range',
        'Requested PDF page is out of range',
        400,
      );
    }

    let readResult;
    try {
      readResult = this.attachmentStore.readAttachment(eventId, attachmentId, meta);
    } catch (error) {
      throw mapStoreError(error);
    }

    const callerKey = principal.sessionId ?? principal.deviceId;
    const baseKey = `${principal.hostId}:${callerKey}:${eventId}:${attachmentId}`;
    const requestKey =
      isNonEmptyString(options.requestKey) ? `${baseKey}:${options.requestKey}` : baseKey;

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
    } catch (error) {
      throw mapValidationError(error);
    }
  }

  /**
   * Cancel all active PDF page renders managed by this service.
   */
  dispose(): void {
    this.pdfRenderer.dispose();
  }

  private requireAttachmentMetadata(eventId: string, attachmentId: string): AttachmentMetadata {
    if (!isNonEmptyString(eventId) || !isNonEmptyString(attachmentId)) {
      throw new AttachmentPreviewError(
        'invalid_argument',
        'eventId and attachmentId must be non-empty strings',
        400,
      );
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
