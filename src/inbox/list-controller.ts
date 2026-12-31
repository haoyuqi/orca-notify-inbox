import type { Severity } from '../config/types.ts';
import type { InboxCursor, InboxStats } from '../store/types.ts';
import type { Disposable } from '../worker/types.ts';
import { shouldApplyEventVersion } from './realtime-hub.ts';
import type {
  InboxDelta,
  InboxListItemDto,
  InboxListPage,
  InboxQuery,
  InboxSyncResponse,
} from './types.ts';

export type InboxListFilter = 'all' | 'unread';

export const DEFAULT_INBOX_PAGE_SIZE = 20;
const MAX_INBOX_PAGE_SIZE = 100;
const MAX_ERROR_MESSAGE_LENGTH = 200;

export interface InboxListDataClient {
  list(query: InboxQuery): Promise<InboxListPage> | InboxListPage;
  getStats(): Promise<InboxStats> | InboxStats;
}

export interface InboxListState {
  readonly filter: InboxListFilter;
  readonly source: string | null;
  readonly severity: Severity | null;
  readonly search: string;
  readonly hasActiveFilters: boolean;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly error: string | null;
  readonly empty: boolean;
  readonly hasMore: boolean;
  readonly nextCursor: InboxCursor | null;
  readonly items: readonly InboxListItemDto[];
  readonly stats: InboxStats | null;
  readonly availableSources: readonly string[];
  readonly hostEpoch: string | null;
  readonly lastSeq: number;
  readonly needsResync: boolean;
}

export interface InboxListControllerOptions {
  readonly client: InboxListDataClient;
  readonly pageSize?: number;
  readonly defaultFilter?: InboxListFilter;
  readonly onChange?: (state: InboxListState) => void;
}

/**
 * Case-insensitive literal substring matcher for inbox list rows. Treats all
 * SQL LIKE wildcards, regex metacharacters, brackets, quotes, and Unicode as
 * plain literals, and never probes `bodyPreview` for `sensitive: true` rows.
 *
 * Note: list DTOs carry only the truncated `bodyPreview` (first 160 chars) for
 * non-sensitive events, so live delta matching operates on `title` and the
 * visible `bodyPreview` while server queries search the full non-sensitive body.
 */
export function matchesLiteralSearch(item: InboxListItemDto, query: string): boolean {
  if (query.length === 0) {
    return true;
  }
  const needle = query.toLowerCase();
  if (item.title.toLowerCase().includes(needle)) {
    return true;
  }
  if (!item.sensitive && item.bodyPreview.toLowerCase().includes(needle)) {
    return true;
  }
  return false;
}

function compareItemsDesc(a: InboxListItemDto, b: InboxListItemDto): number {
  if (a.inboxAt !== b.inboxAt) {
    return a.inboxAt > b.inboxAt ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id > b.id ? -1 : 1;
  }
  return 0;
}

function sanitizeErrorMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'Failed to load notifications.';
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (trimmed.length === 0) {
    return 'Failed to load notifications.';
  }
  const redacted = trimmed
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/pn_[A-Za-z0-9._-]+/g, '[redacted]');
  return redacted.slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

function mergeSources(statsSources: readonly string[], items: Iterable<InboxListItemDto>): string[] {
  const set = new Set<string>(statsSources);
  for (const item of items) {
    if (item.source.length > 0) {
      set.add(item.source);
    }
  }
  return Array.from(set).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function clampPageSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_INBOX_PAGE_SIZE;
  }
  return Math.max(1, Math.min(MAX_INBOX_PAGE_SIZE, Math.trunc(value)));
}

/**
 * Headless state controller for the inbox list view. Defaults to `unread`,
 * drives keyset pagination, combined filtering, literal substring search,
 * retry recovery, and version-convergent real-time delta application without
 * ever marking events as read.
 */
export class InboxListController {
  private readonly client: InboxListDataClient;
  private readonly pageSize: number;
  private readonly defaultFilter: InboxListFilter;
  private readonly listeners = new Set<(state: InboxListState) => void>();

  private filter: InboxListFilter;
  private source: string | null = null;
  private severity: Severity | null = null;
  private search = '';

  private loading = false;
  private loadingMore = false;
  private error: string | null = null;
  private nextCursor: InboxCursor | null = null;
  private hasMore = false;
  private stats: InboxStats | null = null;
  private availableSources: string[] = [];
  private hostEpoch: string | null = null;
  private lastSeq = 0;
  private needsResync = false;

  private readonly itemsById = new Map<string, InboxListItemDto>();
  private readonly versions = new Map<string, number>();
  private readonly deletedVersions = new Map<string, number>();
  private sortedItems: InboxListItemDto[] = [];

  private requestToken = 0;
  private lastFailedAction: 'initial' | 'more' | null = null;
  private snapshot: InboxListState;

  constructor(options: InboxListControllerOptions) {
    this.client = options.client;
    this.pageSize = clampPageSize(options.pageSize);
    this.defaultFilter = options.defaultFilter ?? 'unread';
    this.filter = this.defaultFilter;
    if (options.onChange) {
      this.listeners.add(options.onChange);
    }
    this.snapshot = this.buildSnapshot();
  }

  getState(): InboxListState {
    return this.snapshot;
  }

  subscribe(listener: (state: InboxListState) => void): Disposable {
    this.listeners.add(listener);
    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.listeners.delete(listener);
      },
    };
  }

  async loadInitial(): Promise<InboxListState> {
    const token = ++this.requestToken;
    this.loading = true;
    this.loadingMore = false;
    this.error = null;
    this.lastFailedAction = null;
    this.emitChange();

    try {
      const [page, stats] = await Promise.all([
        this.client.list(this.buildQuery(null)),
        this.client.getStats(),
      ]);
      if (token !== this.requestToken) {
        return this.snapshot;
      }

      this.itemsById.clear();
      this.versions.clear();
      this.deletedVersions.clear();

      for (const item of page.items) {
        const sanitized = this.normalizeItem(item);
        this.versions.set(sanitized.id, sanitized.inboxVersion);
        if (this.matchesActiveFilters(sanitized)) {
          this.itemsById.set(sanitized.id, sanitized);
        }
      }

      this.stats = stats;
      this.availableSources = mergeSources(stats.sources, this.itemsById.values());
      this.hostEpoch = page.hostEpoch.length > 0 ? page.hostEpoch : this.hostEpoch;
      this.lastSeq = page.currentSeq;
      this.nextCursor = page.nextCursor;
      this.hasMore = page.nextCursor !== null;
      this.needsResync = false;
      this.loading = false;
      this.error = null;
      this.lastFailedAction = null;
      this.rebuildSortedItems();
      this.emitChange();
      return this.snapshot;
    } catch (err) {
      if (token !== this.requestToken) {
        return this.snapshot;
      }
      this.loading = false;
      this.error = sanitizeErrorMessage(err);
      this.lastFailedAction = 'initial';
      this.emitChange();
      return this.snapshot;
    }
  }

  async loadMore(): Promise<InboxListState> {
    if (this.loading || this.loadingMore || !this.hasMore || !this.nextCursor) {
      return this.snapshot;
    }

    const token = this.requestToken;
    const cursor = this.nextCursor;
    this.loadingMore = true;
    this.error = null;
    this.lastFailedAction = null;
    this.emitChange();

    try {
      const page = await this.client.list(this.buildQuery(cursor));
      if (token !== this.requestToken) {
        return this.snapshot;
      }

      for (const item of page.items) {
        const sanitized = this.normalizeItem(item);
        const deletedVersion = this.deletedVersions.get(sanitized.id);
        if (deletedVersion !== undefined && sanitized.inboxVersion <= deletedVersion) {
          continue;
        }
        const currentVersion = this.versions.get(sanitized.id);
        if (currentVersion !== undefined && sanitized.inboxVersion <= currentVersion) {
          continue;
        }
        this.versions.set(sanitized.id, sanitized.inboxVersion);
        if (this.matchesActiveFilters(sanitized)) {
          this.itemsById.set(sanitized.id, sanitized);
        } else {
          this.itemsById.delete(sanitized.id);
        }
      }

      if (page.hostEpoch.length > 0 && this.hostEpoch !== null && this.hostEpoch !== page.hostEpoch) {
        this.needsResync = true;
      } else {
        if (page.hostEpoch.length > 0) {
          this.hostEpoch = page.hostEpoch;
        }
        this.lastSeq = Math.max(this.lastSeq, page.currentSeq);
      }

      this.nextCursor = page.nextCursor;
      this.hasMore = page.nextCursor !== null;
      this.loadingMore = false;
      this.error = null;
      this.lastFailedAction = null;
      this.availableSources = mergeSources(this.stats?.sources ?? [], this.itemsById.values());
      this.rebuildSortedItems();
      this.emitChange();
      return this.snapshot;
    } catch (err) {
      if (token !== this.requestToken) {
        return this.snapshot;
      }
      this.loadingMore = false;
      this.error = sanitizeErrorMessage(err);
      this.lastFailedAction = 'more';
      this.emitChange();
      return this.snapshot;
    }
  }

  async retry(): Promise<InboxListState> {
    if (this.lastFailedAction === 'more' && this.nextCursor !== null && this.itemsById.size > 0) {
      return this.loadMore();
    }
    return this.loadInitial();
  }

  async setFilter(filter: InboxListFilter): Promise<InboxListState> {
    if (this.filter === filter && this.error === null) {
      return this.snapshot;
    }
    this.filter = filter;
    return this.loadInitial();
  }

  async setSource(source: string | null): Promise<InboxListState> {
    const normalized = source !== null && source.length > 0 ? source : null;
    if (this.source === normalized && this.error === null) {
      return this.snapshot;
    }
    this.source = normalized;
    return this.loadInitial();
  }

  async setSeverity(severity: Severity | null): Promise<InboxListState> {
    if (this.severity === severity && this.error === null) {
      return this.snapshot;
    }
    this.severity = severity;
    return this.loadInitial();
  }

  async setSearch(search: string): Promise<InboxListState> {
    if (this.search === search && this.error === null) {
      return this.snapshot;
    }
    this.search = search;
    return this.loadInitial();
  }

  async clearFilters(): Promise<InboxListState> {
    this.filter = this.defaultFilter;
    this.source = null;
    this.severity = null;
    this.search = '';
    return this.loadInitial();
  }

  applyDelta(delta: InboxDelta): InboxListState {
    if (delta.type === 'resync_required') {
      this.needsResync = true;
      if (delta.stats !== undefined) {
        this.stats = delta.stats;
        this.availableSources = [...delta.stats.sources].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      }
      this.emitChange();
      return this.snapshot;
    }

    if (this.hostEpoch !== null && this.hostEpoch !== delta.hostEpoch) {
      this.needsResync = true;
      this.emitChange();
      return this.snapshot;
    }

    if (this.hostEpoch === null) {
      this.hostEpoch = delta.hostEpoch;
    }

    const previousSeq = this.lastSeq;
    this.lastSeq = Math.max(this.lastSeq, delta.seq);

    if (delta.type === 'stats_changed') {
      if (delta.seq >= previousSeq || this.stats === null) {
        this.stats = delta.stats;
        this.availableSources = mergeSources(delta.stats.sources, this.itemsById.values());
      }
      this.emitChange();
      return this.snapshot;
    }

    if (delta.type === 'event_deleted') {
      const prevDeleted = this.deletedVersions.get(delta.eventId);
      const nextDeleted =
        prevDeleted !== undefined ? Math.max(prevDeleted, delta.inboxVersion) : delta.inboxVersion;
      this.deletedVersions.set(delta.eventId, nextDeleted);

      const currentVersion = this.versions.get(delta.eventId);
      if (currentVersion === undefined || currentVersion <= delta.inboxVersion) {
        this.versions.delete(delta.eventId);
        this.itemsById.delete(delta.eventId);
        this.rebuildSortedItems();
      }
      this.emitChange();
      return this.snapshot;
    }

    const deletedVersion = this.deletedVersions.get(delta.eventId);
    if (deletedVersion !== undefined && delta.inboxVersion <= deletedVersion) {
      return this.snapshot;
    }

    const currentVersion = this.versions.get(delta.eventId);
    if (
      currentVersion !== undefined &&
      !shouldApplyEventVersion(
        { hostEpoch: this.hostEpoch, inboxVersion: currentVersion },
        { hostEpoch: delta.hostEpoch, inboxVersion: delta.inboxVersion },
      )
    ) {
      return this.snapshot;
    }

    if (deletedVersion !== undefined) {
      this.deletedVersions.delete(delta.eventId);
    }

    if (delta.type === 'event_created' || delta.type === 'event_updated') {
      const sanitized = this.normalizeItem(delta.item);
      this.versions.set(delta.eventId, delta.inboxVersion);
      if (this.matchesActiveFilters(sanitized)) {
        this.itemsById.set(sanitized.id, sanitized);
        this.availableSources = mergeSources(this.stats?.sources ?? this.availableSources, [
          sanitized,
        ]);
      } else {
        this.itemsById.delete(sanitized.id);
      }
      this.rebuildSortedItems();
      this.emitChange();
      return this.snapshot;
    }

    // read_state_changed
    const existing = this.itemsById.get(delta.eventId);
    const nextItem: InboxListItemDto | undefined =
      delta.item !== undefined
        ? this.normalizeItem(delta.item)
        : existing !== undefined
          ? {
              ...existing,
              inboxUnread: delta.inboxUnread,
              inboxVersion: delta.inboxVersion,
            }
          : undefined;

    this.versions.set(delta.eventId, delta.inboxVersion);
    if (nextItem !== undefined && this.matchesActiveFilters(nextItem)) {
      this.itemsById.set(nextItem.id, nextItem);
      this.availableSources = mergeSources(this.stats?.sources ?? this.availableSources, [
        nextItem,
      ]);
    } else {
      this.itemsById.delete(delta.eventId);
    }
    this.rebuildSortedItems();
    this.emitChange();
    return this.snapshot;
  }

  applySync(response: InboxSyncResponse): InboxListState {
    if (response.resyncRequired) {
      this.itemsById.clear();
      this.versions.clear();
      this.deletedVersions.clear();
      for (const item of response.snapshot) {
        const sanitized = this.normalizeItem(item);
        this.versions.set(sanitized.id, sanitized.inboxVersion);
        if (this.matchesActiveFilters(sanitized)) {
          this.itemsById.set(sanitized.id, sanitized);
        }
      }
      this.hostEpoch = response.hostEpoch;
      this.lastSeq = response.currentSeq;
      this.stats = response.stats;
      this.availableSources = mergeSources(response.stats.sources, this.itemsById.values());
      this.nextCursor = null;
      this.hasMore = false;
      this.needsResync = false;
      this.error = null;
      this.rebuildSortedItems();
      this.emitChange();
      return this.snapshot;
    }

    if (this.hostEpoch === null) {
      this.hostEpoch = response.hostEpoch;
    }
    for (const delta of response.deltas) {
      this.applyDelta(delta);
    }
    this.hostEpoch = response.hostEpoch;
    this.lastSeq = Math.max(this.lastSeq, response.currentSeq);
    this.stats = response.stats;
    this.availableSources = mergeSources(response.stats.sources, this.itemsById.values());
    this.needsResync = false;
    this.emitChange();
    return this.snapshot;
  }

  getKnownVersions(): Readonly<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const [id, version] of this.versions) {
      out[id] = version;
    }
    return out;
  }

  private buildQuery(cursor: InboxCursor | null): InboxQuery {
    return {
      filter: this.filter,
      ...(this.source !== null ? { source: this.source } : {}),
      ...(this.severity !== null ? { severity: this.severity } : {}),
      ...(this.search.length > 0 ? { search: this.search } : {}),
      limit: this.pageSize,
      ...(cursor !== null ? { cursor } : {}),
    };
  }

  private matchesActiveFilters(item: InboxListItemDto): boolean {
    if (this.filter === 'unread' && !item.inboxUnread) {
      return false;
    }
    if (this.source !== null && item.source !== this.source) {
      return false;
    }
    if (this.severity !== null && item.severity !== this.severity) {
      return false;
    }
    if (!matchesLiteralSearch(item, this.search)) {
      return false;
    }
    return true;
  }

  private normalizeItem(item: InboxListItemDto): InboxListItemDto {
    if (!item.sensitive || item.bodyPreview === '') {
      return item;
    }
    return { ...item, bodyPreview: '' };
  }

  private rebuildSortedItems(): void {
    this.sortedItems = Array.from(this.itemsById.values()).sort(compareItemsDesc);
  }

  private buildSnapshot(): InboxListState {
    const hasActiveFilters =
      this.filter !== this.defaultFilter ||
      this.source !== null ||
      this.severity !== null ||
      this.search.length > 0;
    return Object.freeze({
      filter: this.filter,
      source: this.source,
      severity: this.severity,
      search: this.search,
      hasActiveFilters,
      loading: this.loading,
      loadingMore: this.loadingMore,
      error: this.error,
      empty: this.sortedItems.length === 0,
      hasMore: this.hasMore,
      nextCursor: this.nextCursor,
      items: Object.freeze([...this.sortedItems]),
      stats: this.stats,
      availableSources: Object.freeze([...this.availableSources]),
      hostEpoch: this.hostEpoch,
      lastSeq: this.lastSeq,
      needsResync: this.needsResync,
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
