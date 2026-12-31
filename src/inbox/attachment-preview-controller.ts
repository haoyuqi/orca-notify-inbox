import type {
  ImageAttachmentPreview,
  PdfPagePreview,
} from '../attachments/preview-service.ts';
import type { Disposable } from '../worker/types.ts';
import { classifyInboxError } from './detail-controller.ts';
import type { InboxAttachmentDto, InboxDelta } from './types.ts';

export const DEFAULT_PREVIEW_CACHE_MAX_ENTRIES = 16;
export const DEFAULT_PREVIEW_CACHE_MAX_BYTES = 16 * 1024 * 1024;

const ALLOWED_PREVIEW_MIME_TYPES = new Set<string>(['image/png', 'image/jpeg']);
const BASE64_SAFE_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const AUTH_INVALIDATION_CODES = new Set<string>([
  'unauthorized_device',
  'revoked_device',
  'wrong_host',
  'unauthorized_panel',
  'http_token_forbidden',
]);

export type AttachmentPreviewKind = 'image' | 'pdf' | 'unsupported';
export type AttachmentPreviewStatus = 'idle' | 'loading' | 'loaded' | 'error';

export interface AttachmentPreviewClient {
  getImagePreview(
    eventId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<ImageAttachmentPreview> | ImageAttachmentPreview;
  getPdfPagePreview(
    eventId: string,
    attachmentId: string,
    pageNumber: number,
    options?: {
      readonly signal?: AbortSignal;
      readonly requestKey?: string;
    },
  ): Promise<PdfPagePreview> | PdfPagePreview;
}

export interface AttachmentCardState {
  readonly eventId: string;
  readonly attachmentId: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly width: number | null;
  readonly height: number | null;
  readonly pageCount: number | null;
  readonly kind: AttachmentPreviewKind;
  readonly expanded: boolean;
  readonly status: AttachmentPreviewStatus;
  readonly currentPage: number;
  readonly dataUrl: string | null;
  readonly previewWidth: number | null;
  readonly previewHeight: number | null;
  readonly errorCode: string | null;
  readonly error: string | null;
}

export interface PreviewCacheStats {
  readonly entryCount: number;
  readonly totalBytes: number;
  readonly maxEntries: number;
  readonly maxBytes: number;
}

export interface AttachmentPreviewControllerState {
  readonly activeHostId: string;
  readonly activeEventId: string | null;
  readonly cards: readonly AttachmentCardState[];
  readonly cacheStats: PreviewCacheStats;
}

export interface AttachmentPreviewControllerOptions {
  readonly client: AttachmentPreviewClient;
  readonly activeHostId: string;
  readonly maxCacheEntries?: number;
  readonly maxCacheBytes?: number;
  readonly onChange?: (state: AttachmentPreviewControllerState) => void;
}

interface CachedPreviewEntry {
  readonly key: string;
  readonly hostId: string;
  readonly eventId: string;
  readonly attachmentId: string;
  readonly pageNumber: number | null;
  readonly dataUrl: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly pageCount: number | null;
  readonly byteSize: number;
}

interface InFlightRequest {
  readonly token: number;
  readonly controller: AbortController;
}

function classifyKind(mimeType: string): AttachmentPreviewKind {
  if (mimeType === 'image/png' || mimeType === 'image/jpeg') {
    return 'image';
  }
  if (mimeType === 'application/pdf') {
    return 'pdf';
  }
  return 'unsupported';
}

function estimateBase64DecodedBytes(dataBase64: string): number {
  const len = dataBase64.length;
  if (len === 0) return 0;
  let padding = 0;
  if (dataBase64.endsWith('==')) {
    padding = 2;
  } else if (dataBase64.endsWith('=')) {
    padding = 1;
  }
  return Math.max(0, Math.floor((len * 3) / 4) - padding);
}

function buildSafeDataUrl(mimeType: string, dataBase64: string): string | null {
  if (!ALLOWED_PREVIEW_MIME_TYPES.has(mimeType)) {
    return null;
  }
  if (
    typeof dataBase64 !== 'string' ||
    dataBase64.length === 0 ||
    dataBase64.length % 4 !== 0 ||
    !BASE64_SAFE_RE.test(dataBase64)
  ) {
    return null;
  }
  return `data:${mimeType};base64,${dataBase64}`;
}

function cacheKeyFor(
  hostId: string,
  eventId: string,
  attachmentId: string,
  pageNumber: number | null,
): string {
  return `${hostId}\0${eventId}\0${attachmentId}\0${pageNumber === null ? 'orig' : pageNumber}`;
}

function cardKeyFor(eventId: string, attachmentId: string): string {
  return `${eventId}\0${attachmentId}`;
}

function extractErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      return rec.code.toLowerCase();
    }
    if (typeof rec.error === 'string' && rec.error.length > 0) {
      return rec.error.toLowerCase();
    }
  }
  return '';
}

function classifyPreviewError(error: unknown): { readonly code: string; readonly message: string } {
  const rawCode = extractErrorCode(error);
  const classified = classifyInboxError(error);
  if (AUTH_INVALIDATION_CODES.has(classified.code)) {
    return { code: classified.code, message: classified.message };
  }
  if (classified.code === 'not_found') {
    return { code: 'not_found', message: 'This attachment is no longer available.' };
  }
  if (classified.code === 'offline') {
    return { code: 'offline', message: 'Offline — unable to load attachment preview.' };
  }
  if (rawCode === 'pdf_page_out_of_range') {
    return { code: 'pdf_page_out_of_range', message: 'Requested PDF page is out of range.' };
  }
  if (rawCode === 'pdf_render_timeout') {
    return { code: 'pdf_render_timeout', message: 'PDF preview timed out. Please retry.' };
  }
  if (rawCode === 'pdf_render_cancelled') {
    return { code: 'pdf_render_cancelled', message: 'PDF preview was cancelled.' };
  }
  if (rawCode === 'unsupported_attachment_type') {
    return {
      code: 'unsupported_attachment_type',
      message: 'Preview is not supported for this file type.',
    };
  }
  if (rawCode === 'attachment_too_large') {
    return { code: 'attachment_too_large', message: 'Attachment is too large to preview.' };
  }
  return { code: rawCode || 'preview_failed', message: 'Unable to load attachment preview.' };
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') {
    return true;
  }
  const code = extractErrorCode(error);
  return code === 'abort_err' || code === 'pdf_render_cancelled';
}

function initialCardState(eventId: string, att: InboxAttachmentDto): AttachmentCardState {
  return Object.freeze({
    eventId,
    attachmentId: att.id,
    filename: att.filename,
    mimeType: att.mimeType,
    sizeBytes: att.sizeBytes,
    width: att.width ?? null,
    height: att.height ?? null,
    pageCount: att.pageCount ?? null,
    kind: classifyKind(att.mimeType),
    expanded: false,
    status: 'idle',
    currentPage: 1,
    dataUrl: null,
    previewWidth: null,
    previewHeight: null,
    errorCode: null,
    error: null,
  });
}

/**
 * Headless client controller for on-demand image and PDF attachment previews.
 *
 * Security & resource invariants:
 * - PDFs are always collapsed by default; opening an event NEVER triggers PDF rendering.
 * - Bounded LRU preview cache (`maxCacheEntries`, `maxCacheBytes`).
 * - Rapid/concurrent page flips or attachment switches cancel stale in-flight requests
 *   and discard out-of-order responses.
 * - Immediate cache wipe on host switch or access revocation / 403 auth errors;
 *   targeted event eviction on event deletion.
 */
export class AttachmentPreviewController implements Disposable {
  private readonly client: AttachmentPreviewClient;
  private readonly maxCacheEntries: number;
  private readonly maxCacheBytes: number;
  private readonly listeners = new Set<(state: AttachmentPreviewControllerState) => void>();
  private readonly cache = new Map<string, CachedPreviewEntry>();
  private readonly inFlight = new Map<string, InFlightRequest>();
  private readonly cardsById = new Map<string, AttachmentCardState>();
  private cardOrder: string[] = [];

  private activeHostId: string;
  private activeEventId: string | null = null;
  private totalCacheBytes = 0;
  private scopeToken = 0;
  private requestCounter = 0;
  private disposed = false;
  private snapshot: AttachmentPreviewControllerState;

  constructor(options: AttachmentPreviewControllerOptions) {
    this.client = options.client;
    this.activeHostId = options.activeHostId;
    this.maxCacheEntries = Math.max(
      1,
      Math.floor(options.maxCacheEntries ?? DEFAULT_PREVIEW_CACHE_MAX_ENTRIES),
    );
    this.maxCacheBytes = Math.max(
      1,
      Math.floor(options.maxCacheBytes ?? DEFAULT_PREVIEW_CACHE_MAX_BYTES),
    );
    if (options.onChange) {
      this.listeners.add(options.onChange);
    }
    this.snapshot = this.buildSnapshot();
  }

  getState(): AttachmentPreviewControllerState {
    return this.snapshot;
  }

  getCacheStats(): PreviewCacheStats {
    return this.snapshot.cacheStats;
  }

  subscribe(listener: (state: AttachmentPreviewControllerState) => void): Disposable {
    this.listeners.add(listener);
    let unsubscribed = false;
    return {
      dispose: () => {
        if (unsubscribed) return;
        unsubscribed = true;
        this.listeners.delete(listener);
      },
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.scopeToken += 1;
    this.abortAllInFlight();
    this.clearCacheInternal();
    this.cardsById.clear();
    this.cardOrder = [];
    this.listeners.clear();
  }

  /**
   * Bind the controller to an opened event's attachments.
   * All cards start collapsed and idle; zero preview/render calls are issued.
   */
  openEvent(
    eventId: string | null,
    attachments: readonly InboxAttachmentDto[] = [],
  ): AttachmentPreviewControllerState {
    if (this.disposed) {
      return this.snapshot;
    }
    this.scopeToken += 1;
    this.abortAllInFlight();
    this.activeEventId = eventId;
    this.cardsById.clear();
    this.cardOrder = [];

    if (eventId !== null) {
      for (const att of attachments) {
        this.cardsById.set(att.id, initialCardState(eventId, att));
        this.cardOrder.push(att.id);
      }
    }

    this.emitChange();
    return this.snapshot;
  }

  /**
   * Switch active host: aborts all in-flight preview requests, wipes ALL cached
   * previews from the previous host, and clears active cards.
   */
  setActiveHost(hostId: string): AttachmentPreviewControllerState {
    if (this.disposed || hostId === this.activeHostId) {
      return this.snapshot;
    }
    this.activeHostId = hostId;
    this.scopeToken += 1;
    this.abortAllInFlight();
    this.clearCacheInternal();
    this.activeEventId = null;
    this.cardsById.clear();
    this.cardOrder = [];
    this.emitChange();
    return this.snapshot;
  }

  /**
   * Immediately wipe all cached previews and clear rendered preview data on
   * device revocation or authorization failure.
   */
  handleAccessRevoked(
    code: string = 'revoked_device',
    message: string = 'Access to attachments was revoked for this device.',
  ): AttachmentPreviewControllerState {
    if (this.disposed) {
      return this.snapshot;
    }
    this.scopeToken += 1;
    this.abortAllInFlight();
    this.clearCacheInternal();
    for (const id of this.cardOrder) {
      const card = this.cardsById.get(id);
      if (!card) continue;
      this.cardsById.set(
        id,
        Object.freeze({
          ...card,
          expanded: false,
          status: card.dataUrl !== null || card.status === 'loading' ? 'error' : card.status,
          dataUrl: null,
          previewWidth: null,
          previewHeight: null,
          errorCode: code,
          error: message,
        }),
      );
    }
    this.emitChange();
    return this.snapshot;
  }

  /**
   * Evict all cached previews for a deleted event and clear its active cards.
   */
  handleEventDeleted(eventId: string): AttachmentPreviewControllerState {
    if (this.disposed) {
      return this.snapshot;
    }
    const evicted = this.evictEventFromCache(eventId);
    let activeChanged = false;
    if (this.activeEventId === eventId) {
      this.scopeToken += 1;
      this.abortAllInFlight();
      this.activeEventId = null;
      this.cardsById.clear();
      this.cardOrder = [];
      activeChanged = true;
    }
    if (evicted || activeChanged) {
      this.emitChange();
    }
    return this.snapshot;
  }

  /**
   * Forward real-time inbox deltas to invalidate caches when events are deleted.
   */
  applyDelta(delta: InboxDelta): AttachmentPreviewControllerState {
    if (delta.type === 'event_deleted') {
      return this.handleEventDeleted(delta.eventId);
    }
    return this.snapshot;
  }

  /**
   * Load original image preview on demand (using bounded LRU cache on hit).
   */
  async loadImage(attachmentId: string): Promise<AttachmentCardState | null> {
    if (this.disposed || this.activeEventId === null) {
      return null;
    }
    const card = this.cardsById.get(attachmentId);
    if (!card) {
      return null;
    }
    if (card.kind !== 'image') {
      const updated = Object.freeze({
        ...card,
        status: 'error' as const,
        errorCode: 'unsupported_attachment_type',
        error: 'Preview is not supported for this file type.',
      });
      this.cardsById.set(attachmentId, updated);
      this.emitChange();
      return updated;
    }

    const hostId = this.activeHostId;
    const eventId = this.activeEventId;
    const key = cacheKeyFor(hostId, eventId, attachmentId, null);
    const cached = this.getFromCache(key);
    if (cached) {
      this.cancelInFlight(eventId, attachmentId);
      const updated = Object.freeze({
        ...card,
        expanded: true,
        status: 'loaded' as const,
        dataUrl: cached.dataUrl,
        previewWidth: cached.width,
        previewHeight: cached.height,
        errorCode: null,
        error: null,
      });
      this.cardsById.set(attachmentId, updated);
      this.emitChange();
      return updated;
    }

    const { scopeToken, reqToken, controller } = this.startInFlight(eventId, attachmentId);
    this.cardsById.set(
      attachmentId,
      Object.freeze({
        ...card,
        expanded: true,
        status: 'loading',
        errorCode: null,
        error: null,
      }),
    );
    this.emitChange();

    try {
      const preview = await this.client.getImagePreview(eventId, attachmentId, controller.signal);
      if (!this.isCurrentRequest(scopeToken, eventId, attachmentId, reqToken)) {
        return this.cardsById.get(attachmentId) ?? null;
      }
      this.finishInFlight(eventId, attachmentId, reqToken);

      const dataUrl = buildSafeDataUrl(preview.mimeType, preview.dataBase64);
      if (!dataUrl) {
        const failed = Object.freeze({
          ...this.cardsById.get(attachmentId)!,
          status: 'error' as const,
          dataUrl: null,
          previewWidth: null,
          previewHeight: null,
          errorCode: 'invalid_preview_payload',
          error: 'Received an invalid image preview.',
        });
        this.cardsById.set(attachmentId, failed);
        this.emitChange();
        return failed;
      }

      const byteSize = Math.max(preview.sizeBytes, estimateBase64DecodedBytes(preview.dataBase64));
      this.putInCache({
        key,
        hostId,
        eventId,
        attachmentId,
        pageNumber: null,
        dataUrl,
        width: preview.width,
        height: preview.height,
        pageCount: null,
        byteSize,
      });

      const currentCard = this.cardsById.get(attachmentId)!;
      const loaded = Object.freeze({
        ...currentCard,
        expanded: true,
        status: 'loaded' as const,
        width: preview.width ?? currentCard.width,
        height: preview.height ?? currentCard.height,
        dataUrl,
        previewWidth: preview.width,
        previewHeight: preview.height,
        errorCode: null,
        error: null,
      });
      this.cardsById.set(attachmentId, loaded);
      this.emitChange();
      return loaded;
    } catch (error) {
      if (!this.isCurrentRequest(scopeToken, eventId, attachmentId, reqToken)) {
        return this.cardsById.get(attachmentId) ?? null;
      }
      this.finishInFlight(eventId, attachmentId, reqToken);
      if (isAbortError(error)) {
        return this.cardsById.get(attachmentId) ?? null;
      }
      return this.handleRequestError(eventId, attachmentId, error);
    }
  }

  /**
   * Collapse an image preview card without evicting it from the bounded cache.
   */
  collapseImage(attachmentId: string): AttachmentCardState | null {
    const card = this.cardsById.get(attachmentId);
    if (!card || card.kind !== 'image') {
      return card ?? null;
    }
    this.cancelInFlight(card.eventId, attachmentId);
    const updated = Object.freeze({
      ...card,
      expanded: false,
      status: card.dataUrl !== null ? ('loaded' as const) : ('idle' as const),
    });
    this.cardsById.set(attachmentId, updated);
    this.emitChange();
    return updated;
  }

  /**
   * Expand a collapsed PDF card and load its current page (page 1 by default).
   */
  async expandPdf(attachmentId: string): Promise<AttachmentCardState | null> {
    const card = this.cardsById.get(attachmentId);
    if (!card || card.kind !== 'pdf') {
      return card ?? null;
    }
    return this.goToPdfPage(attachmentId, card.currentPage);
  }

  /**
   * Collapse a PDF card and cancel any in-flight page render.
   */
  collapsePdf(attachmentId: string): AttachmentCardState | null {
    const card = this.cardsById.get(attachmentId);
    if (!card || card.kind !== 'pdf') {
      return card ?? null;
    }
    this.cancelInFlight(card.eventId, attachmentId);
    const updated = Object.freeze({
      ...card,
      expanded: false,
      status: card.dataUrl !== null ? ('loaded' as const) : ('idle' as const),
    });
    this.cardsById.set(attachmentId, updated);
    this.emitChange();
    return updated;
  }

  /**
   * Load a specific 1-based page of an expanded PDF card, enforcing strict
   * boundaries and cancelling any superseded in-flight render.
   */
  async goToPdfPage(
    attachmentId: string,
    pageNumber: number,
  ): Promise<AttachmentCardState | null> {
    if (this.disposed || this.activeEventId === null) {
      return null;
    }
    const card = this.cardsById.get(attachmentId);
    if (!card) {
      return null;
    }
    if (card.kind !== 'pdf') {
      return card;
    }
    if (
      !Number.isInteger(pageNumber) ||
      pageNumber < 1 ||
      (card.pageCount !== null && pageNumber > card.pageCount)
    ) {
      const rejected = Object.freeze({
        ...card,
        errorCode: 'pdf_page_out_of_range',
        error: 'Requested PDF page is out of range.',
      });
      this.cardsById.set(attachmentId, rejected);
      this.emitChange();
      return rejected;
    }

    const hostId = this.activeHostId;
    const eventId = this.activeEventId;
    const key = cacheKeyFor(hostId, eventId, attachmentId, pageNumber);
    const cached = this.getFromCache(key);
    if (cached) {
      this.cancelInFlight(eventId, attachmentId);
      const updated = Object.freeze({
        ...card,
        expanded: true,
        status: 'loaded' as const,
        currentPage: pageNumber,
        pageCount: cached.pageCount ?? card.pageCount,
        dataUrl: cached.dataUrl,
        previewWidth: cached.width,
        previewHeight: cached.height,
        errorCode: null,
        error: null,
      });
      this.cardsById.set(attachmentId, updated);
      this.emitChange();
      return updated;
    }

    const { scopeToken, reqToken, controller } = this.startInFlight(eventId, attachmentId);
    this.cardsById.set(
      attachmentId,
      Object.freeze({
        ...card,
        expanded: true,
        status: 'loading',
        currentPage: pageNumber,
        dataUrl: null,
        previewWidth: null,
        previewHeight: null,
        errorCode: null,
        error: null,
      }),
    );
    this.emitChange();

    try {
      const preview = await this.client.getPdfPagePreview(eventId, attachmentId, pageNumber, {
        signal: controller.signal,
        requestKey: `${eventId}:${attachmentId}`,
      });
      if (!this.isCurrentRequest(scopeToken, eventId, attachmentId, reqToken)) {
        return this.cardsById.get(attachmentId) ?? null;
      }
      this.finishInFlight(eventId, attachmentId, reqToken);

      const dataUrl = buildSafeDataUrl(preview.mimeType, preview.dataBase64);
      if (!dataUrl) {
        const failed = Object.freeze({
          ...this.cardsById.get(attachmentId)!,
          status: 'error' as const,
          dataUrl: null,
          previewWidth: null,
          previewHeight: null,
          errorCode: 'invalid_preview_payload',
          error: 'Received an invalid PDF page preview.',
        });
        this.cardsById.set(attachmentId, failed);
        this.emitChange();
        return failed;
      }

      const byteSize = estimateBase64DecodedBytes(preview.dataBase64);
      this.putInCache({
        key,
        hostId,
        eventId,
        attachmentId,
        pageNumber: preview.pageNumber,
        dataUrl,
        width: preview.width,
        height: preview.height,
        pageCount: preview.pageCount,
        byteSize,
      });

      const currentCard = this.cardsById.get(attachmentId)!;
      const loaded = Object.freeze({
        ...currentCard,
        expanded: true,
        status: 'loaded' as const,
        currentPage: preview.pageNumber,
        pageCount: preview.pageCount,
        dataUrl,
        previewWidth: preview.width,
        previewHeight: preview.height,
        errorCode: null,
        error: null,
      });
      this.cardsById.set(attachmentId, loaded);
      this.emitChange();
      return loaded;
    } catch (error) {
      if (!this.isCurrentRequest(scopeToken, eventId, attachmentId, reqToken)) {
        return this.cardsById.get(attachmentId) ?? null;
      }
      this.finishInFlight(eventId, attachmentId, reqToken);
      if (isAbortError(error)) {
        return this.cardsById.get(attachmentId) ?? null;
      }
      return this.handleRequestError(eventId, attachmentId, error);
    }
  }

  /**
   * Advance a PDF card to the next page when within bounds.
   */
  async nextPdfPage(attachmentId: string): Promise<AttachmentCardState | null> {
    const card = this.cardsById.get(attachmentId);
    if (!card || card.kind !== 'pdf') {
      return card ?? null;
    }
    if (card.pageCount !== null && card.currentPage >= card.pageCount) {
      return card;
    }
    return this.goToPdfPage(attachmentId, card.currentPage + 1);
  }

  /**
   * Move a PDF card to the previous page when greater than page 1.
   */
  async prevPdfPage(attachmentId: string): Promise<AttachmentCardState | null> {
    const card = this.cardsById.get(attachmentId);
    if (!card || card.kind !== 'pdf') {
      return card ?? null;
    }
    if (card.currentPage <= 1) {
      return card;
    }
    return this.goToPdfPage(attachmentId, card.currentPage - 1);
  }

  /**
   * Retry loading the current image or PDF page after a failure.
   */
  async retry(attachmentId: string): Promise<AttachmentCardState | null> {
    const card = this.cardsById.get(attachmentId);
    if (!card) {
      return null;
    }
    if (card.kind === 'image') {
      return this.loadImage(attachmentId);
    }
    if (card.kind === 'pdf') {
      return this.goToPdfPage(attachmentId, card.currentPage);
    }
    return card;
  }

  private handleRequestError(
    eventId: string,
    attachmentId: string,
    error: unknown,
  ): AttachmentCardState | null {
    const classified = classifyPreviewError(error);

    if (AUTH_INVALIDATION_CODES.has(classified.code)) {
      this.handleAccessRevoked(classified.code, classified.message);
      return this.cardsById.get(attachmentId) ?? null;
    }

    if (classified.code === 'not_found') {
      this.evictEventFromCache(eventId);
    }

    const card = this.cardsById.get(attachmentId);
    if (!card) {
      return null;
    }
    const failed = Object.freeze({
      ...card,
      status: 'error' as const,
      dataUrl: null,
      previewWidth: null,
      previewHeight: null,
      errorCode: classified.code,
      error: classified.message,
    });
    this.cardsById.set(attachmentId, failed);
    this.emitChange();
    return failed;
  }

  private startInFlight(
    eventId: string,
    attachmentId: string,
  ): { readonly scopeToken: number; readonly reqToken: number; readonly controller: AbortController } {
    this.cancelInFlight(eventId, attachmentId);
    const key = cardKeyFor(eventId, attachmentId);
    const reqToken = ++this.requestCounter;
    const controller = new AbortController();
    this.inFlight.set(key, { token: reqToken, controller });
    return { scopeToken: this.scopeToken, reqToken, controller };
  }

  private isCurrentRequest(
    scopeToken: number,
    eventId: string,
    attachmentId: string,
    reqToken: number,
  ): boolean {
    if (this.disposed || scopeToken !== this.scopeToken || this.activeEventId !== eventId) {
      return false;
    }
    const active = this.inFlight.get(cardKeyFor(eventId, attachmentId));
    return active !== undefined && active.token === reqToken;
  }

  private finishInFlight(eventId: string, attachmentId: string, reqToken: number): void {
    const key = cardKeyFor(eventId, attachmentId);
    const active = this.inFlight.get(key);
    if (active && active.token === reqToken) {
      this.inFlight.delete(key);
    }
  }

  private cancelInFlight(eventId: string, attachmentId: string): void {
    const key = cardKeyFor(eventId, attachmentId);
    const active = this.inFlight.get(key);
    if (active) {
      this.inFlight.delete(key);
      active.controller.abort();
    }
  }

  private abortAllInFlight(): void {
    const entries = Array.from(this.inFlight.values());
    this.inFlight.clear();
    for (const entry of entries) {
      entry.controller.abort();
    }
  }

  private getFromCache(key: string): CachedPreviewEntry | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      return undefined;
    }
    // Refresh recency (LRU) by moving to the end of the Map.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private putInCache(entry: CachedPreviewEntry): void {
    if (entry.byteSize > this.maxCacheBytes) {
      return;
    }
    const existing = this.cache.get(entry.key);
    if (existing) {
      this.totalCacheBytes -= existing.byteSize;
      this.cache.delete(entry.key);
    }
    this.cache.set(entry.key, entry);
    this.totalCacheBytes += entry.byteSize;

    while (this.cache.size > this.maxCacheEntries || this.totalCacheBytes > this.maxCacheBytes) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (oldest) {
        this.totalCacheBytes -= oldest.byteSize;
      }
    }
  }

  private evictEventFromCache(eventId: string): boolean {
    let evicted = false;
    for (const [key, entry] of Array.from(this.cache.entries())) {
      if (entry.eventId === eventId) {
        this.cache.delete(key);
        this.totalCacheBytes -= entry.byteSize;
        evicted = true;
      }
    }
    return evicted;
  }

  private clearCacheInternal(): void {
    this.cache.clear();
    this.totalCacheBytes = 0;
  }

  private buildSnapshot(): AttachmentPreviewControllerState {
    const cards: AttachmentCardState[] = [];
    for (const id of this.cardOrder) {
      const card = this.cardsById.get(id);
      if (card) {
        cards.push(card);
      }
    }
    return Object.freeze({
      activeHostId: this.activeHostId,
      activeEventId: this.activeEventId,
      cards: Object.freeze(cards),
      cacheStats: Object.freeze({
        entryCount: this.cache.size,
        totalBytes: this.totalCacheBytes,
        maxEntries: this.maxCacheEntries,
        maxBytes: this.maxCacheBytes,
      }),
    });
  }

  private emitChange(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(this.snapshot);
      } catch {
        // UI listener errors must not corrupt controller state.
      }
    }
  }
}
