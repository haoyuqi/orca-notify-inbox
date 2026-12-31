import { randomUUID } from 'node:crypto';
import type { Severity } from '../config/types.ts';
import type { InboxStats } from '../store/types.ts';
import type { InboxAccessGuard } from './access-guard.ts';
import type {
  InboxAccessContext,
  InboxClientState,
  InboxDelta,
  InboxDeltaListener,
  InboxEventCreatedDelta,
  InboxEventDeletedDelta,
  InboxEventUpdatedDelta,
  InboxListItemDto,
  InboxReadStateChangedDelta,
  InboxResyncReason,
  InboxResyncRequiredDelta,
  InboxStatsChangedDelta,
  InboxSubscriptionHandle,
  InboxSyncRequest,
  InboxSyncResponse,
  InboxVersionedRef,
} from './types.ts';

export const DEFAULT_REALTIME_HISTORY_SIZE = 500;
const MAX_KNOWN_VERSION_CHECKS = 1_000;

export interface InboxRealtimeHubOptions {
  readonly accessGuard: InboxAccessGuard;
  readonly hostEpoch?: string;
  readonly maxHistorySize?: number;
  readonly getStats?: () => InboxStats;
  readonly getSnapshot?: () => readonly InboxListItemDto[];
  readonly getEventVersion?: (eventId: string) => number | undefined;
  readonly clock?: () => number;
}

/**
 * Sanitized host-local status projection summary emitted to internal status-bar
 * observers. Intentionally excludes event titles, bodies, sources, tags, and
 * attachment metadata so status rendering can never leak private event data.
 */
export interface InboxStatusEventSummary {
  readonly type: InboxDelta['type'];
  readonly hostEpoch: string;
  readonly seq: number;
  readonly eventId?: string;
  readonly inboxVersion?: number;
  readonly severity?: Severity;
  readonly inboxUnread?: boolean;
  readonly stats?: InboxStats;
}

export type InboxStatusObserver = (summary: InboxStatusEventSummary) => void;

interface SubscriptionEntry {
  readonly subscriptionId: string;
  readonly deviceId: string;
  readonly sessionId: string | null;
  readonly onEvent: InboxDeltaListener;
}

function emptyStats(): InboxStats {
  return {
    totalCount: 0,
    unreadCount: 0,
    unreadBySeverity: { info: 0, warning: 0, error: 0, critical: 0 },
    criticalUnread: 0,
    hasCriticalUnread: false,
    sources: [],
  };
}

function deltaEventId(delta: InboxDelta): string | undefined {
  switch (delta.type) {
    case 'event_created':
    case 'event_updated':
    case 'read_state_changed':
    case 'event_deleted':
      return delta.eventId;
    default:
      return undefined;
  }
}

/**
 * Pure version guard deciding whether an incoming update for an event should
 * overwrite the currently held version. Rejects stale versions and refuses to
 * mix updates from different `hostEpoch` values.
 */
export function shouldApplyEventVersion(
  current: InboxVersionedRef | undefined,
  incoming: InboxVersionedRef,
): boolean {
  if (!current) {
    return true;
  }
  if (current.hostEpoch !== incoming.hostEpoch) {
    return false;
  }
  return incoming.inboxVersion > current.inboxVersion;
}

export function createEmptyInboxClientState(hostEpoch: string | null = null): InboxClientState {
  return {
    hostEpoch,
    lastSeq: 0,
    items: {},
    versions: {},
    deletedVersions: {},
    stats: null,
    needsResync: false,
  };
}

/**
 * Deterministic client-side reducer reconciling real-time deltas by
 * `(hostEpoch, inboxVersion)`. Out-of-order stale updates never overwrite newer
 * state, deleted items cannot be resurrected by stale updates, and host epoch
 * changes flag `needsResync: true` instead of mixing epochs.
 */
export function reconcileInboxUpdate(
  state: InboxClientState,
  delta: InboxDelta,
): InboxClientState {
  if (delta.type === 'resync_required') {
    return {
      ...state,
      needsResync: true,
      ...(delta.stats !== undefined ? { stats: delta.stats } : {}),
    };
  }

  if (state.hostEpoch !== null && state.hostEpoch !== delta.hostEpoch) {
    return {
      ...state,
      needsResync: true,
    };
  }

  const hostEpoch = state.hostEpoch ?? delta.hostEpoch;
  const lastSeq = Math.max(state.lastSeq, delta.seq);

  if (delta.type === 'stats_changed') {
    const applyStats = delta.seq >= state.lastSeq || state.stats === null;
    return {
      ...state,
      hostEpoch,
      lastSeq,
      stats: applyStats ? delta.stats : state.stats,
    };
  }

  if (delta.type === 'event_deleted') {
    const prevDeleted = state.deletedVersions[delta.eventId];
    const nextDeletedVersion =
      prevDeleted !== undefined ? Math.max(prevDeleted, delta.inboxVersion) : delta.inboxVersion;
    const currentVersion = state.versions[delta.eventId];
    const nextDeletedVersions = {
      ...state.deletedVersions,
      [delta.eventId]: nextDeletedVersion,
    };

    if (currentVersion !== undefined && currentVersion > delta.inboxVersion) {
      return {
        ...state,
        hostEpoch,
        lastSeq,
        deletedVersions: nextDeletedVersions,
      };
    }

    const nextItems = { ...state.items };
    const nextVersions = { ...state.versions };
    delete nextItems[delta.eventId];
    delete nextVersions[delta.eventId];

    return {
      ...state,
      hostEpoch,
      lastSeq,
      items: nextItems,
      versions: nextVersions,
      deletedVersions: nextDeletedVersions,
    };
  }

  const currentVersion = state.versions[delta.eventId];
  const deletedVersion = state.deletedVersions[delta.eventId];
  if (deletedVersion !== undefined && delta.inboxVersion <= deletedVersion) {
    return { ...state, hostEpoch, lastSeq };
  }
  if (
    currentVersion !== undefined &&
    !shouldApplyEventVersion(
      { hostEpoch, inboxVersion: currentVersion },
      { hostEpoch: delta.hostEpoch, inboxVersion: delta.inboxVersion },
    )
  ) {
    return { ...state, hostEpoch, lastSeq };
  }

  const nextDeletedVersions =
    deletedVersion !== undefined ? { ...state.deletedVersions } : state.deletedVersions;
  if (deletedVersion !== undefined) {
    delete (nextDeletedVersions as Record<string, number>)[delta.eventId];
  }

  if (delta.type === 'event_created' || delta.type === 'event_updated') {
    return {
      ...state,
      hostEpoch,
      lastSeq,
      items: {
        ...state.items,
        [delta.eventId]: delta.item,
      },
      versions: {
        ...state.versions,
        [delta.eventId]: delta.inboxVersion,
      },
      deletedVersions: nextDeletedVersions,
    };
  }

  // read_state_changed
  const existingItem = state.items[delta.eventId];
  const nextItem: InboxListItemDto | undefined =
    delta.item !== undefined
      ? delta.item
      : existingItem !== undefined
        ? {
            ...existingItem,
            inboxUnread: delta.inboxUnread,
            inboxVersion: delta.inboxVersion,
          }
        : undefined;

  return {
    ...state,
    hostEpoch,
    lastSeq,
    items: nextItem !== undefined ? { ...state.items, [delta.eventId]: nextItem } : state.items,
    versions: {
      ...state.versions,
      [delta.eventId]: delta.inboxVersion,
    },
    deletedVersions: nextDeletedVersions,
  };
}

/**
 * Reconciles a `sync()` response into client state, replacing the snapshot
 * atomically when `resyncRequired` is true.
 */
export function reconcileInboxSync(
  state: InboxClientState,
  response: InboxSyncResponse,
): InboxClientState {
  if (response.resyncRequired) {
    const items: Record<string, InboxListItemDto> = {};
    const versions: Record<string, number> = {};
    for (const item of response.snapshot) {
      items[item.id] = item;
      versions[item.id] = item.inboxVersion;
    }
    return {
      hostEpoch: response.hostEpoch,
      lastSeq: response.currentSeq,
      items,
      versions,
      deletedVersions: {},
      stats: response.stats,
      needsResync: false,
    };
  }

  let next = state.hostEpoch === null ? { ...state, hostEpoch: response.hostEpoch } : state;
  for (const delta of response.deltas) {
    next = reconcileInboxUpdate(next, delta);
  }
  return {
    ...next,
    hostEpoch: response.hostEpoch,
    lastSeq: Math.max(next.lastSeq, response.currentSeq),
    stats: response.stats,
    needsResync: false,
  };
}

/**
 * In-memory real-time subscription hub tracking a per-host-boot `hostEpoch`,
 * monotonic `changeSeq`, bounded delta history for reconnect catch-up, and
 * full subscription cleanup on panel close or worker dispose.
 */
export class InboxRealtimeHub {
  readonly hostEpoch: string;
  private readonly accessGuard: InboxAccessGuard;
  private readonly maxHistorySize: number;
  private readonly clock: () => number;
  private readonly subscriptions = new Map<string, SubscriptionEntry>();
  private readonly statsObservers = new Set<InboxStatusObserver>();
  private readonly history: InboxDelta[] = [];
  private getStatsCallback: (() => InboxStats) | undefined;
  private getSnapshotCallback: (() => readonly InboxListItemDto[]) | undefined;
  private getEventVersionCallback: ((eventId: string) => number | undefined) | undefined;
  private changeSeq = 0;
  private historyEvicted = false;
  private disposed = false;

  constructor(options: InboxRealtimeHubOptions) {
    this.accessGuard = options.accessGuard;
    this.hostEpoch = options.hostEpoch && options.hostEpoch.length > 0 ? options.hostEpoch : randomUUID();
    const maxHistorySize = options.maxHistorySize ?? DEFAULT_REALTIME_HISTORY_SIZE;
    if (!Number.isInteger(maxHistorySize) || maxHistorySize < 1) {
      throw new RangeError('maxHistorySize must be a positive integer');
    }
    this.maxHistorySize = maxHistorySize;
    this.getStatsCallback = options.getStats;
    this.getSnapshotCallback = options.getSnapshot;
    this.getEventVersionCallback = options.getEventVersion;
    this.clock = options.clock ?? Date.now;
  }

  attachProviders(providers: {
    readonly getStats?: () => InboxStats;
    readonly getSnapshot?: () => readonly InboxListItemDto[];
    readonly getEventVersion?: (eventId: string) => number | undefined;
  }): void {
    if (providers.getStats) {
      this.getStatsCallback = providers.getStats;
    }
    if (providers.getSnapshot) {
      this.getSnapshotCallback = providers.getSnapshot;
    }
    if (providers.getEventVersion) {
      this.getEventVersionCallback = providers.getEventVersion;
    }
  }

  getChangeSeq(): number {
    return this.changeSeq;
  }

  getActiveSubscriptionCount(): number {
    return this.subscriptions.size;
  }

  getActiveStatsObserverCount(): number {
    return this.statsObservers.size;
  }

  getCurrentStats(): InboxStats | null {
    if (!this.getStatsCallback) {
      return null;
    }
    try {
      return this.getStatsCallback();
    } catch {
      return null;
    }
  }

  /**
   * Registers a host-internal observer for status bar badge updates. Receives
   * only sanitized counts/metadata (never titles, bodies, sources, or attachments).
   */
  observeStats(observer: InboxStatusObserver): { dispose(): void } {
    if (this.disposed) {
      return { dispose() {} };
    }
    if (typeof observer !== 'function') {
      throw new TypeError('observer must be a function');
    }
    this.statsObservers.add(observer);
    let removed = false;
    return {
      dispose: () => {
        if (removed) return;
        removed = true;
        this.statsObservers.delete(observer);
      },
    };
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  subscribe(context: InboxAccessContext, onEvent: InboxDeltaListener): InboxSubscriptionHandle {
    const principal = this.accessGuard.assertAuthorized(context, 'inbox.subscribe');
    if (this.disposed) {
      throw new Error('InboxRealtimeHub is disposed');
    }
    if (typeof onEvent !== 'function') {
      throw new TypeError('onEvent must be a function');
    }

    const subscriptionId = randomUUID();
    this.subscriptions.set(subscriptionId, {
      subscriptionId,
      deviceId: principal.deviceId,
      sessionId: principal.sessionId,
      onEvent,
    });

    let unsubscribed = false;
    return {
      subscriptionId,
      hostEpoch: this.hostEpoch,
      currentSeq: this.changeSeq,
      dispose: () => {
        if (unsubscribed) return;
        unsubscribed = true;
        this.subscriptions.delete(subscriptionId);
      },
    };
  }

  unsubscribe(subscriptionId: string, context?: InboxAccessContext): boolean {
    if (context !== undefined) {
      this.accessGuard.assertAuthorized(context, 'inbox.unsubscribe');
    }
    return this.subscriptions.delete(subscriptionId);
  }

  revokeDeviceSubscriptions(deviceId: string, sessionId?: string): number {
    let removed = 0;
    for (const [id, entry] of this.subscriptions) {
      if (entry.deviceId === deviceId && (sessionId === undefined || entry.sessionId === sessionId)) {
        this.subscriptions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  publishEventCreated(item: InboxListItemDto): InboxEventCreatedDelta | null {
    return this.emit({
      type: 'event_created',
      eventId: item.id,
      inboxVersion: item.inboxVersion,
      item,
    }) as InboxEventCreatedDelta | null;
  }

  publishEventUpdated(item: InboxListItemDto): InboxEventUpdatedDelta | null {
    return this.emit({
      type: 'event_updated',
      eventId: item.id,
      inboxVersion: item.inboxVersion,
      item,
    }) as InboxEventUpdatedDelta | null;
  }

  publishReadStateChanged(payload: {
    readonly eventId: string;
    readonly inboxVersion: number;
    readonly inboxUnread: boolean;
    readonly item?: InboxListItemDto;
  }): InboxReadStateChangedDelta | null {
    return this.emit({
      type: 'read_state_changed',
      eventId: payload.eventId,
      inboxVersion: payload.inboxVersion,
      inboxUnread: payload.inboxUnread,
      ...(payload.item !== undefined ? { item: payload.item } : {}),
    }) as InboxReadStateChangedDelta | null;
  }

  publishEventDeleted(eventId: string, inboxVersion: number): InboxEventDeletedDelta | null {
    return this.emit({
      type: 'event_deleted',
      eventId,
      inboxVersion,
    }) as InboxEventDeletedDelta | null;
  }

  publishStatsChanged(stats: InboxStats): InboxStatsChangedDelta | null {
    return this.emit({
      type: 'stats_changed',
      stats,
    }) as InboxStatsChangedDelta | null;
  }

  publishResyncRequired(
    reason: InboxResyncReason,
    stats?: InboxStats,
  ): InboxResyncRequiredDelta | null {
    return this.emit({
      type: 'resync_required',
      reason,
      ...(stats !== undefined ? { stats } : {}),
    }) as InboxResyncRequiredDelta | null;
  }

  sync(context: InboxAccessContext, request: InboxSyncRequest = {}): InboxSyncResponse {
    this.accessGuard.assertAuthorized(context, 'inbox.sync');
    const stats = this.getStatsCallback ? this.getStatsCallback() : emptyStats();

    const makeResync = (
      reason: Exclude<InboxResyncReason, 'history_overflow' | 'hub_reset'>,
    ): InboxSyncResponse => ({
      resyncRequired: true,
      reason,
      hostEpoch: this.hostEpoch,
      currentSeq: this.changeSeq,
      stats,
      snapshot: this.getSnapshotCallback ? this.getSnapshotCallback() : [],
    });

    if (!request.hostEpoch || request.hostEpoch !== this.hostEpoch) {
      return makeResync('epoch_changed');
    }

    const sinceSeq = request.sinceSeq;
    if (
      typeof sinceSeq !== 'number' ||
      !Number.isInteger(sinceSeq) ||
      sinceSeq < 0 ||
      sinceSeq > this.changeSeq
    ) {
      return makeResync('invalid_sequence');
    }

    const earliestRetainedSeq = this.history.length > 0 ? this.history[0]!.seq : this.changeSeq + 1;
    if (this.historyEvicted && sinceSeq < earliestRetainedSeq - 1) {
      return makeResync('sequence_expired');
    }

    const deltas = this.history.filter((delta) => delta.seq > sinceSeq);
    if (deltas.some((delta) => delta.type === 'resync_required')) {
      return makeResync('sequence_expired');
    }

    if (request.knownVersions && this.getEventVersionCallback) {
      const coveredEventIds = new Set<string>();
      for (const delta of deltas) {
        const id = deltaEventId(delta);
        if (id !== undefined) {
          coveredEventIds.add(id);
        }
      }

      const entries = Object.entries(request.knownVersions);
      if (entries.length > MAX_KNOWN_VERSION_CHECKS) {
        return makeResync('version_drift');
      }
      for (const [eventId, knownVersion] of entries) {
        if (coveredEventIds.has(eventId)) {
          continue;
        }
        const currentVersion = this.getEventVersionCallback(eventId);
        if (currentVersion === undefined || currentVersion !== knownVersion) {
          return makeResync('version_drift');
        }
      }
    }

    return {
      resyncRequired: false,
      hostEpoch: this.hostEpoch,
      currentSeq: this.changeSeq,
      deltas,
      stats,
    };
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.subscriptions.clear();
    this.statsObservers.clear();
    this.history.length = 0;
  }

  private emit(
    payload:
      | Omit<InboxEventCreatedDelta, 'hostEpoch' | 'seq' | 'timestamp'>
      | Omit<InboxEventUpdatedDelta, 'hostEpoch' | 'seq' | 'timestamp'>
      | Omit<InboxReadStateChangedDelta, 'hostEpoch' | 'seq' | 'timestamp'>
      | Omit<InboxEventDeletedDelta, 'hostEpoch' | 'seq' | 'timestamp'>
      | Omit<InboxStatsChangedDelta, 'hostEpoch' | 'seq' | 'timestamp'>
      | Omit<InboxResyncRequiredDelta, 'hostEpoch' | 'seq' | 'timestamp'>,
  ): InboxDelta | null {
    if (this.disposed) {
      return null;
    }
    const seq = ++this.changeSeq;
    const delta = Object.freeze({
      ...payload,
      hostEpoch: this.hostEpoch,
      seq,
      timestamp: new Date(this.clock()).toISOString(),
    }) as InboxDelta;

    this.history.push(delta);
    if (this.history.length > this.maxHistorySize) {
      this.history.splice(0, this.history.length - this.maxHistorySize);
      this.historyEvicted = true;
    }

    for (const entry of Array.from(this.subscriptions.values())) {
      try {
        void Promise.resolve(entry.onEvent(delta)).catch(() => {
          // Listener failures are isolated so healthy subscribers keep receiving updates.
        });
      } catch {
        // Synchronous listener errors are isolated.
      }
    }

    if (this.statsObservers.size > 0) {
      const summary = this.buildStatusSummary(delta);
      for (const observer of Array.from(this.statsObservers)) {
        try {
          observer(summary);
        } catch {
          // Status observer errors are isolated.
        }
      }
    }

    return delta;
  }

  private buildStatusSummary(delta: InboxDelta): InboxStatusEventSummary {
    const authoritativeStats =
      delta.type === 'stats_changed'
        ? delta.stats
        : delta.type === 'resync_required' && delta.stats !== undefined
          ? delta.stats
          : this.getCurrentStats() ?? undefined;

    const base = {
      type: delta.type,
      hostEpoch: delta.hostEpoch,
      seq: delta.seq,
      ...(authoritativeStats !== undefined ? { stats: authoritativeStats } : {}),
    };

    switch (delta.type) {
      case 'event_created':
      case 'event_updated':
        return Object.freeze({
          ...base,
          eventId: delta.eventId,
          inboxVersion: delta.inboxVersion,
          severity: delta.item.severity,
          inboxUnread: delta.item.inboxUnread,
        });
      case 'read_state_changed':
        return Object.freeze({
          ...base,
          eventId: delta.eventId,
          inboxVersion: delta.inboxVersion,
          inboxUnread: delta.inboxUnread,
          ...(delta.item !== undefined ? { severity: delta.item.severity } : {}),
        });
      case 'event_deleted':
        return Object.freeze({
          ...base,
          eventId: delta.eventId,
          inboxVersion: delta.inboxVersion,
        });
      case 'stats_changed':
      case 'resync_required':
        return Object.freeze(base);
    }
  }
}
