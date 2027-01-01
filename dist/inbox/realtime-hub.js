import { randomUUID } from 'node:crypto';
export const DEFAULT_REALTIME_HISTORY_SIZE = 500;
const MAX_KNOWN_VERSION_CHECKS = 1_000;
function emptyStats() {
    return {
        totalCount: 0,
        unreadCount: 0,
        unreadBySeverity: { info: 0, warning: 0, error: 0, critical: 0 },
        criticalUnread: 0,
        hasCriticalUnread: false,
        sources: [],
    };
}
function deltaEventId(delta) {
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
export function shouldApplyEventVersion(current, incoming) {
    if (!current) {
        return true;
    }
    if (current.hostEpoch !== incoming.hostEpoch) {
        return false;
    }
    return incoming.inboxVersion > current.inboxVersion;
}
export function createEmptyInboxClientState(hostEpoch = null) {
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
export function reconcileInboxUpdate(state, delta) {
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
        const nextDeletedVersion = prevDeleted !== undefined ? Math.max(prevDeleted, delta.inboxVersion) : delta.inboxVersion;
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
    if (currentVersion !== undefined &&
        !shouldApplyEventVersion({ hostEpoch, inboxVersion: currentVersion }, { hostEpoch: delta.hostEpoch, inboxVersion: delta.inboxVersion })) {
        return { ...state, hostEpoch, lastSeq };
    }
    const nextDeletedVersions = deletedVersion !== undefined ? { ...state.deletedVersions } : state.deletedVersions;
    if (deletedVersion !== undefined) {
        delete nextDeletedVersions[delta.eventId];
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
    const nextItem = delta.item !== undefined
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
export function reconcileInboxSync(state, response) {
    if (response.resyncRequired) {
        const items = {};
        const versions = {};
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
    hostEpoch;
    accessGuard;
    maxHistorySize;
    clock;
    subscriptions = new Map();
    statsObservers = new Set();
    history = [];
    getStatsCallback;
    getSnapshotCallback;
    getEventVersionCallback;
    changeSeq = 0;
    historyEvicted = false;
    disposed = false;
    constructor(options) {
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
    attachProviders(providers) {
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
    getChangeSeq() {
        return this.changeSeq;
    }
    getActiveSubscriptionCount() {
        return this.subscriptions.size;
    }
    getActiveStatsObserverCount() {
        return this.statsObservers.size;
    }
    getCurrentStats() {
        if (!this.getStatsCallback) {
            return null;
        }
        try {
            return this.getStatsCallback();
        }
        catch {
            return null;
        }
    }
    /**
     * Registers a host-internal observer for status bar badge updates. Receives
     * only sanitized counts/metadata (never titles, bodies, sources, or attachments).
     */
    observeStats(observer) {
        if (this.disposed) {
            return { dispose() { } };
        }
        if (typeof observer !== 'function') {
            throw new TypeError('observer must be a function');
        }
        this.statsObservers.add(observer);
        let removed = false;
        return {
            dispose: () => {
                if (removed)
                    return;
                removed = true;
                this.statsObservers.delete(observer);
            },
        };
    }
    isDisposed() {
        return this.disposed;
    }
    subscribe(context, onEvent) {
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
                if (unsubscribed)
                    return;
                unsubscribed = true;
                this.subscriptions.delete(subscriptionId);
            },
        };
    }
    unsubscribe(subscriptionId, context) {
        if (context !== undefined) {
            this.accessGuard.assertAuthorized(context, 'inbox.unsubscribe');
        }
        return this.subscriptions.delete(subscriptionId);
    }
    revokeDeviceSubscriptions(deviceId, sessionId) {
        let removed = 0;
        for (const [id, entry] of this.subscriptions) {
            if (entry.deviceId === deviceId && (sessionId === undefined || entry.sessionId === sessionId)) {
                this.subscriptions.delete(id);
                removed += 1;
            }
        }
        return removed;
    }
    publishEventCreated(item) {
        return this.emit({
            type: 'event_created',
            eventId: item.id,
            inboxVersion: item.inboxVersion,
            item,
        });
    }
    publishEventUpdated(item) {
        return this.emit({
            type: 'event_updated',
            eventId: item.id,
            inboxVersion: item.inboxVersion,
            item,
        });
    }
    publishReadStateChanged(payload) {
        return this.emit({
            type: 'read_state_changed',
            eventId: payload.eventId,
            inboxVersion: payload.inboxVersion,
            inboxUnread: payload.inboxUnread,
            ...(payload.item !== undefined ? { item: payload.item } : {}),
        });
    }
    publishEventDeleted(eventId, inboxVersion) {
        return this.emit({
            type: 'event_deleted',
            eventId,
            inboxVersion,
        });
    }
    publishStatsChanged(stats) {
        return this.emit({
            type: 'stats_changed',
            stats,
        });
    }
    publishResyncRequired(reason, stats) {
        return this.emit({
            type: 'resync_required',
            reason,
            ...(stats !== undefined ? { stats } : {}),
        });
    }
    sync(context, request = {}) {
        this.accessGuard.assertAuthorized(context, 'inbox.sync');
        const stats = this.getStatsCallback ? this.getStatsCallback() : emptyStats();
        const makeResync = (reason) => ({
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
        if (typeof sinceSeq !== 'number' ||
            !Number.isInteger(sinceSeq) ||
            sinceSeq < 0 ||
            sinceSeq > this.changeSeq) {
            return makeResync('invalid_sequence');
        }
        const earliestRetainedSeq = this.history.length > 0 ? this.history[0].seq : this.changeSeq + 1;
        if (this.historyEvicted && sinceSeq < earliestRetainedSeq - 1) {
            return makeResync('sequence_expired');
        }
        const deltas = this.history.filter((delta) => delta.seq > sinceSeq);
        if (deltas.some((delta) => delta.type === 'resync_required')) {
            return makeResync('sequence_expired');
        }
        if (request.knownVersions && this.getEventVersionCallback) {
            const coveredEventIds = new Set();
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
    dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.subscriptions.clear();
        this.statsObservers.clear();
        this.history.length = 0;
    }
    emit(payload) {
        if (this.disposed) {
            return null;
        }
        const seq = ++this.changeSeq;
        const delta = Object.freeze({
            ...payload,
            hostEpoch: this.hostEpoch,
            seq,
            timestamp: new Date(this.clock()).toISOString(),
        });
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
            }
            catch {
                // Synchronous listener errors are isolated.
            }
        }
        if (this.statsObservers.size > 0) {
            const summary = this.buildStatusSummary(delta);
            for (const observer of Array.from(this.statsObservers)) {
                try {
                    observer(summary);
                }
                catch {
                    // Status observer errors are isolated.
                }
            }
        }
        return delta;
    }
    buildStatusSummary(delta) {
        const authoritativeStats = delta.type === 'stats_changed'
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
