import { SEVERITY_VALUES } from "../config/types.js";
const DEFAULT_MAX_SNAPSHOT_ITEMS = 1_000;
const SNAPSHOT_PAGE_SIZE = 100;
const MAX_PREVIEW_CHARS = 160;
const SEVERITY_SET = new Set(SEVERITY_VALUES);
export class InboxServiceError extends Error {
    code;
    status;
    constructor(code, message) {
        super(message);
        this.name = 'InboxServiceError';
        this.code = code;
        this.status = code === 'not_found' ? 404 : 400;
    }
}
function isVisibleEvent(event) {
    return event.status === 'accepted' || event.status === 'opened';
}
function sanitizeConversationTarget(target) {
    if (!target) {
        return null;
    }
    const sanitized = {};
    if (target.project !== undefined)
        sanitized.project = target.project;
    if (target.provider !== undefined)
        sanitized.provider = target.provider;
    if (target.modeId !== undefined)
        sanitized.modeId = target.modeId;
    if (target.thinkingOptionId !== undefined)
        sanitized.thinkingOptionId = target.thinkingOptionId;
    return Object.keys(sanitized).length > 0 ? sanitized : null;
}
function toListItemDtoFromStore(item) {
    return {
        id: item.id,
        source: item.source,
        title: item.title,
        bodyPreview: item.sensitive ? '' : item.bodyPreview,
        severity: item.severity,
        createdAt: item.createdAt,
        acceptedAt: item.acceptedAt,
        openedAt: item.openedAt,
        inboxAt: item.inboxAt,
        status: item.status,
        inboxUnread: item.inboxUnread,
        inboxVersion: item.inboxVersion,
        sensitive: item.sensitive,
        silent: item.silent,
        tags: [...item.tags],
        clickBehavior: item.clickBehavior,
        conversationId: item.conversationId,
        attachmentCount: item.attachmentCount,
    };
}
/**
 * Converts a visible `StoredEvent` into the list-view DTO, redacting `bodyPreview`
 * for `sensitive: true` events.
 */
export function toInboxListItemDto(event) {
    if (event.status === 'failed') {
        throw new InboxServiceError('invalid_argument', 'Failed events cannot be represented in inbox list');
    }
    return {
        id: event.id,
        source: event.source,
        title: event.title,
        bodyPreview: event.sensitive ? '' : event.body.slice(0, MAX_PREVIEW_CHARS),
        severity: event.severity,
        createdAt: event.createdAt,
        acceptedAt: event.acceptedAt,
        openedAt: event.openedAt,
        inboxAt: event.inboxAt ?? event.acceptedAt ?? event.openedAt ?? event.createdAt,
        status: event.status,
        inboxUnread: event.inboxUnread,
        inboxVersion: event.inboxVersion,
        sensitive: event.sensitive,
        silent: event.silent,
        tags: [...event.tags],
        clickBehavior: event.clickBehavior,
        conversationId: event.conversationId,
        attachmentCount: event.attachments.length,
    };
}
/**
 * Converts a visible `StoredEvent` into the authorized detail DTO, stripping host
 * filesystem paths (`storedPath`, `cwd`).
 */
export function toInboxEventDetail(event) {
    if (event.status === 'failed') {
        throw new InboxServiceError('not_found', 'Event not found');
    }
    const attachments = event.attachments.map((att) => ({
        id: att.id,
        filename: att.filename,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        sha256: att.sha256,
        ...(att.width !== undefined ? { width: att.width } : {}),
        ...(att.height !== undefined ? { height: att.height } : {}),
        ...(att.pageCount !== undefined ? { pageCount: att.pageCount } : {}),
    }));
    return {
        id: event.id,
        source: event.source,
        title: event.title,
        body: event.body,
        severity: event.severity,
        createdAt: event.createdAt,
        acceptedAt: event.acceptedAt,
        openedAt: event.openedAt,
        inboxAt: event.inboxAt ?? event.acceptedAt ?? event.openedAt ?? event.createdAt,
        status: event.status,
        inboxUnread: event.inboxUnread,
        inboxVersion: event.inboxVersion,
        sensitive: event.sensitive,
        silent: event.silent,
        tags: [...event.tags],
        clickBehavior: event.clickBehavior,
        conversationId: event.conversationId,
        conversationTarget: sanitizeConversationTarget(event.conversationTarget),
        conversationPrompt: event.conversationPrompt,
        customPrompt: event.customPrompt,
        attachments,
    };
}
function validateCursor(cursor) {
    if (cursor === undefined || cursor === null) {
        return undefined;
    }
    if (typeof cursor !== 'object' ||
        typeof cursor.inboxAt !== 'string' ||
        cursor.inboxAt.length === 0 ||
        !Number.isFinite(Date.parse(cursor.inboxAt)) ||
        typeof cursor.id !== 'string' ||
        cursor.id.length === 0) {
        throw new InboxServiceError('invalid_cursor', 'Invalid pagination cursor');
    }
    return { inboxAt: cursor.inboxAt, id: cursor.id };
}
function validateSeverity(severity) {
    if (severity === undefined) {
        return undefined;
    }
    if (typeof severity !== 'string' || !SEVERITY_SET.has(severity)) {
        throw new InboxServiceError('invalid_argument', 'Invalid severity filter');
    }
    return severity;
}
function validateExpectedVersion(expectedVersion) {
    if (expectedVersion === undefined) {
        return undefined;
    }
    if (typeof expectedVersion !== 'number' ||
        !Number.isInteger(expectedVersion) ||
        expectedVersion < 0) {
        throw new InboxServiceError('invalid_argument', 'expectedVersion must be a non-negative integer');
    }
    return expectedVersion;
}
function validateEventId(eventId) {
    if (typeof eventId !== 'string' || eventId.length === 0) {
        throw new InboxServiceError('invalid_argument', 'eventId must be a non-empty string');
    }
    return eventId;
}
function validateAsOfInboxAt(value) {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string' || value.length === 0) {
        throw new InboxServiceError('invalid_argument', 'asOfInboxAt must be a valid ISO timestamp');
    }
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) {
        throw new InboxServiceError('invalid_argument', 'asOfInboxAt must be a valid ISO timestamp');
    }
    return parsed.toISOString();
}
/**
 * Authorized host-local inbox service providing keyset-paginated listing,
 * statistics, non-mutating detail reads, optimistic read-state updates, and
 * optional real-time delta broadcasting.
 */
export class InboxService {
    eventStore;
    accessGuard;
    realtimeHub;
    maxSnapshotItems;
    constructor(options) {
        this.eventStore = options.eventStore;
        this.accessGuard = options.accessGuard;
        this.realtimeHub = options.realtimeHub;
        this.maxSnapshotItems = options.maxSnapshotItems ?? DEFAULT_MAX_SNAPSHOT_ITEMS;
        if (this.realtimeHub) {
            this.realtimeHub.attachProviders({
                getStats: () => this.eventStore.getInboxStats(),
                getSnapshot: () => this.collectSnapshot(),
                getEventVersion: (eventId) => {
                    const event = this.eventStore.getById(eventId);
                    return event && isVisibleEvent(event) ? event.inboxVersion : undefined;
                },
            });
        }
    }
    list(context, query = {}) {
        this.accessGuard.assertAuthorized(context, 'inbox.list');
        const filter = query.filter ?? 'all';
        if (filter !== 'all' && filter !== 'unread') {
            throw new InboxServiceError('invalid_argument', 'filter must be "all" or "unread"');
        }
        const severity = validateSeverity(query.severity);
        const cursor = validateCursor(query.cursor);
        if (query.limit !== undefined && (!Number.isFinite(query.limit) || query.limit < 1)) {
            throw new InboxServiceError('invalid_argument', 'limit must be a positive number');
        }
        const result = this.eventStore.listVisibleInbox({
            filter,
            ...(query.source !== undefined && query.source.length > 0 ? { source: query.source } : {}),
            ...(severity !== undefined ? { severity } : {}),
            ...(query.search !== undefined && query.search.length > 0 ? { query: query.search } : {}),
            ...(query.limit !== undefined ? { limit: query.limit } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
        });
        return {
            items: result.items.map(toListItemDtoFromStore),
            nextCursor: result.nextCursor,
            hostEpoch: this.realtimeHub?.hostEpoch ?? '',
            currentSeq: this.realtimeHub?.getChangeSeq() ?? 0,
        };
    }
    getStats(context) {
        this.accessGuard.assertAuthorized(context, 'inbox.stats');
        return this.eventStore.getInboxStats();
    }
    getDetail(context, eventId) {
        this.accessGuard.assertAuthorized(context, 'inbox.detail');
        const id = validateEventId(eventId);
        const event = this.eventStore.getById(id);
        if (!event || !isVisibleEvent(event)) {
            throw new InboxServiceError('not_found', 'Event not found');
        }
        return toInboxEventDetail(event);
    }
    markRead(context, eventId, expectedVersion) {
        this.accessGuard.assertAuthorized(context, 'inbox.mark_read');
        return this.setReadState(eventId, false, expectedVersion);
    }
    markUnread(context, eventId, expectedVersion) {
        this.accessGuard.assertAuthorized(context, 'inbox.mark_unread');
        return this.setReadState(eventId, true, expectedVersion);
    }
    markAllRead(context, filter = {}) {
        this.accessGuard.assertAuthorized(context, 'inbox.mark_all_read');
        const severity = validateSeverity(filter.severity);
        const asOfInboxAt = validateAsOfInboxAt(filter.asOfInboxAt);
        const updatedEvents = this.eventStore.markAllInboxRead({
            ...(filter.source !== undefined && filter.source.length > 0 ? { source: filter.source } : {}),
            ...(severity !== undefined ? { severity } : {}),
            ...(filter.search !== undefined && filter.search.length > 0 ? { query: filter.search } : {}),
            ...(asOfInboxAt !== undefined ? { asOfInboxAt } : {}),
        });
        const stats = this.eventStore.getInboxStats();
        let changeSeq = null;
        if (this.realtimeHub && updatedEvents.length > 0) {
            for (const updated of updatedEvents) {
                const delta = this.realtimeHub.publishReadStateChanged({
                    eventId: updated.id,
                    inboxVersion: updated.inboxVersion,
                    inboxUnread: updated.inboxUnread,
                    item: toInboxListItemDto(updated),
                });
                if (delta) {
                    changeSeq = delta.seq;
                }
            }
            const statsDelta = this.realtimeHub.publishStatsChanged(stats);
            if (statsDelta) {
                changeSeq = statsDelta.seq;
            }
        }
        return {
            updatedCount: updatedEvents.length,
            updatedIds: updatedEvents.map((event) => event.id),
            hostEpoch: this.realtimeHub?.hostEpoch ?? '',
            changeSeq,
            stats,
        };
    }
    /**
     * Emits real-time deltas for a newly visible (accepted/opened) event.
     */
    notifyEventCreated(event) {
        if (!this.realtimeHub || !isVisibleEvent(event)) {
            return;
        }
        this.realtimeHub.publishEventCreated(toInboxListItemDto(event));
        this.realtimeHub.publishStatsChanged(this.eventStore.getInboxStats());
    }
    /**
     * Emits real-time deltas for a mutated visible event.
     */
    notifyEventUpdated(event) {
        if (!this.realtimeHub || !isVisibleEvent(event)) {
            return;
        }
        this.realtimeHub.publishEventUpdated(toInboxListItemDto(event));
        this.realtimeHub.publishStatsChanged(this.eventStore.getInboxStats());
    }
    /**
     * Emits real-time deltas for a deleted/purged event.
     */
    notifyEventDeleted(eventId, inboxVersion = 0) {
        if (!this.realtimeHub) {
            return;
        }
        this.realtimeHub.publishEventDeleted(eventId, inboxVersion);
        this.realtimeHub.publishStatsChanged(this.eventStore.getInboxStats());
    }
    setReadState(eventId, targetUnread, expectedVersion) {
        const id = validateEventId(eventId);
        const validatedExpected = validateExpectedVersion(expectedVersion);
        const existing = this.eventStore.getById(id);
        if (!existing || !isVisibleEvent(existing)) {
            throw new InboxServiceError('not_found', 'Event not found');
        }
        if (validatedExpected !== undefined && existing.inboxVersion !== validatedExpected) {
            return {
                updated: false,
                conflict: true,
                event: toInboxEventDetail(existing),
                hostEpoch: this.realtimeHub?.hostEpoch ?? '',
                changeSeq: null,
                stats: this.eventStore.getInboxStats(),
            };
        }
        if (existing.inboxUnread === targetUnread) {
            return {
                updated: false,
                conflict: false,
                event: toInboxEventDetail(existing),
                hostEpoch: this.realtimeHub?.hostEpoch ?? '',
                changeSeq: null,
                stats: this.eventStore.getInboxStats(),
            };
        }
        const updated = this.eventStore.setInboxUnread(id, targetUnread, validatedExpected);
        if (!updated) {
            const current = this.eventStore.getById(id);
            if (!current || !isVisibleEvent(current)) {
                throw new InboxServiceError('not_found', 'Event not found');
            }
            return {
                updated: false,
                conflict: true,
                event: toInboxEventDetail(current),
                hostEpoch: this.realtimeHub?.hostEpoch ?? '',
                changeSeq: null,
                stats: this.eventStore.getInboxStats(),
            };
        }
        const stats = this.eventStore.getInboxStats();
        let changeSeq = null;
        if (this.realtimeHub) {
            const delta = this.realtimeHub.publishReadStateChanged({
                eventId: updated.id,
                inboxVersion: updated.inboxVersion,
                inboxUnread: updated.inboxUnread,
                item: toInboxListItemDto(updated),
            });
            if (delta) {
                changeSeq = delta.seq;
            }
            const statsDelta = this.realtimeHub.publishStatsChanged(stats);
            if (statsDelta) {
                changeSeq = statsDelta.seq;
            }
        }
        return {
            updated: true,
            conflict: false,
            event: toInboxEventDetail(updated),
            hostEpoch: this.realtimeHub?.hostEpoch ?? '',
            changeSeq,
            stats,
        };
    }
    collectSnapshot() {
        const items = [];
        let cursor;
        while (items.length < this.maxSnapshotItems) {
            const remaining = this.maxSnapshotItems - items.length;
            const page = this.eventStore.listVisibleInbox({
                filter: 'all',
                limit: Math.min(SNAPSHOT_PAGE_SIZE, remaining),
                ...(cursor !== undefined ? { cursor } : {}),
            });
            for (const item of page.items) {
                items.push(toListItemDtoFromStore(item));
            }
            if (!page.nextCursor || page.items.length === 0) {
                break;
            }
            cursor = page.nextCursor;
        }
        return items;
    }
}
