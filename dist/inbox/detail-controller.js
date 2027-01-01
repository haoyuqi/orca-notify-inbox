export const DEFAULT_SPLIT_BREAKPOINT_PX = 768;
const MAX_PREVIEW_CHARS = 160;
function clampScrollTop(value) {
    if (value === undefined || !Number.isFinite(value)) {
        return 0;
    }
    return Math.max(0, value);
}
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
function extractRawErrorCode(error) {
    if (error && typeof error === 'object') {
        const rec = error;
        if (typeof rec.code === 'string' && rec.code.length > 0) {
            return rec.code;
        }
        if (typeof rec.error === 'string' && rec.error.length > 0) {
            return rec.error;
        }
    }
    return '';
}
function extractRawErrorStatus(error) {
    if (error && typeof error === 'object') {
        const status = error.status;
        if (typeof status === 'number' && Number.isFinite(status)) {
            return status;
        }
    }
    return null;
}
function extractRawErrorMessage(error) {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === 'string') {
        return error;
    }
    return '';
}
/**
 * Classifies inbox errors into sanitized, user-facing categories without
 * exposing tokens, host paths, stack traces, or private event content.
 */
export function classifyInboxError(error) {
    const code = extractRawErrorCode(error).toLowerCase();
    const status = extractRawErrorStatus(error);
    const message = extractRawErrorMessage(error).toLowerCase();
    if (code === 'not_found' || status === 404 || message.includes('not_found')) {
        return {
            code: 'not_found',
            message: 'This notification has expired or is no longer available.',
        };
    }
    if (code === 'revoked_device' || message.includes('revoked_device')) {
        return {
            code: 'revoked_device',
            message: 'Access to this notification was revoked for this device.',
        };
    }
    if (code === 'unauthorized_device' || message.includes('unauthorized_device')) {
        return {
            code: 'unauthorized_device',
            message: 'This device is not authorized to view this notification.',
        };
    }
    if (code === 'wrong_host' || message.includes('wrong_host')) {
        return {
            code: 'wrong_host',
            message: 'This notification belongs to a different host.',
        };
    }
    if (code === 'unauthorized_panel' || message.includes('unauthorized_panel')) {
        return {
            code: 'unauthorized_panel',
            message: 'This panel is not authorized to view this notification.',
        };
    }
    if (code === 'http_token_forbidden' || message.includes('http_token_forbidden')) {
        return {
            code: 'http_token_forbidden',
            message: 'This credential cannot access notification details.',
        };
    }
    if (code === 'offline' ||
        code === 'enotfound' ||
        code === 'econnrefused' ||
        code === 'econnreset' ||
        code === 'etimedout' ||
        code === 'eai_again' ||
        message.includes('offline') ||
        message.includes('network') ||
        message.includes('failed to fetch') ||
        message.includes('enotfound') ||
        message.includes('econnrefused') ||
        message.includes('econnreset') ||
        message.includes('etimedout')) {
        return {
            code: 'offline',
            message: 'Offline — unable to load notification details right now.',
        };
    }
    return {
        code: 'unknown',
        message: 'Unable to load notification details.',
    };
}
function detailToListItem(detail) {
    return {
        id: detail.id,
        source: detail.source,
        title: detail.title,
        bodyPreview: detail.sensitive ? '' : detail.body.slice(0, MAX_PREVIEW_CHARS),
        severity: detail.severity,
        createdAt: detail.createdAt,
        acceptedAt: detail.acceptedAt,
        openedAt: detail.openedAt,
        inboxAt: detail.inboxAt,
        status: detail.status,
        inboxUnread: detail.inboxUnread,
        inboxVersion: detail.inboxVersion,
        sensitive: detail.sensitive,
        silent: detail.silent,
        tags: [...detail.tags],
        clickBehavior: detail.clickBehavior,
        conversationId: detail.conversationId,
        attachmentCount: detail.attachments.length,
    };
}
function compareItemsDesc(a, b) {
    if (a.inboxAt !== b.inboxAt) {
        return a.inboxAt > b.inboxAt ? -1 : 1;
    }
    if (a.id !== b.id) {
        return a.id > b.id ? -1 : 1;
    }
    return 0;
}
function computeMaxInboxAt(items) {
    let maxIso;
    let maxTime = -Infinity;
    for (const item of items) {
        const ms = Date.parse(item.inboxAt);
        if (!Number.isFinite(ms)) {
            continue;
        }
        if (maxIso === undefined || ms > maxTime || (ms === maxTime && item.inboxAt > maxIso)) {
            maxTime = ms;
            maxIso = new Date(ms).toISOString();
        }
    }
    return maxIso;
}
function filterSignatureOf(state) {
    return [state.filter, state.source ?? '', state.severity ?? '', state.search].join('\0');
}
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
/**
 * Headless controller coordinating detail loading, read-after-detail-load,
 * retained-row stability under `filter: 'unread'`, optimistic single/bulk read
 * mutations with snapshot boundaries, responsive split/narrow navigation with
 * scroll restoration, and offline/reconnect notification-click recovery.
 *
 * Security invariant: never launches an Agent on notification click or detail
 * open, even when `clickBehavior === 'conversation'`.
 */
export class InboxDetailController {
    client;
    listController;
    splitBreakpointPx;
    switchHost;
    listeners = new Set();
    listSubscription = null;
    activeHostId;
    online;
    viewportMode;
    activeView = 'list';
    selectedEventId = null;
    detail = null;
    loading = false;
    mutating = false;
    markingAllRead = false;
    errorCode = null;
    error = null;
    notice = null;
    pendingTarget = null;
    retainedRow = null;
    savedScrollTop = 0;
    restoreScrollTop = null;
    lastConflict = false;
    currentFilter;
    lastFilterSignature;
    lastListLoading;
    requestToken = 0;
    disposed = false;
    snapshot;
    constructor(options) {
        this.client = options.client;
        this.activeHostId = options.activeHostId;
        this.listController = options.listController;
        this.splitBreakpointPx = options.splitBreakpointPx ?? DEFAULT_SPLIT_BREAKPOINT_PX;
        this.switchHost = options.switchHost;
        this.online = options.initialOnline ?? true;
        if (options.initialViewportMode) {
            this.viewportMode = options.initialViewportMode;
        }
        else if (options.initialViewportWidth !== undefined) {
            this.viewportMode =
                options.initialViewportWidth >= this.splitBreakpointPx ? 'split' : 'narrow';
        }
        else {
            this.viewportMode = 'split';
        }
        if (this.listController) {
            const listState = this.listController.getState();
            this.currentFilter = listState.filter;
            this.lastFilterSignature = filterSignatureOf(listState);
            this.lastListLoading = listState.loading;
            this.listSubscription = this.listController.subscribe((nextListState) => {
                this.observeListState(nextListState);
            });
        }
        else {
            this.currentFilter = options.defaultFilter ?? 'unread';
            this.lastFilterSignature = '';
            this.lastListLoading = false;
        }
        if (options.onChange) {
            this.listeners.add(options.onChange);
        }
        this.snapshot = this.buildSnapshot();
    }
    getState() {
        return this.snapshot;
    }
    subscribe(listener) {
        this.listeners.add(listener);
        let unsubscribed = false;
        return {
            dispose: () => {
                if (unsubscribed)
                    return;
                unsubscribed = true;
                this.listeners.delete(listener);
            },
        };
    }
    dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.requestToken += 1;
        this.listSubscription?.dispose();
        this.listeners.clear();
    }
    /**
     * Returns list rows with the currently retained row (read while viewing under
     * `filter: 'unread'`) kept visible and deduplicated until filter change or
     * explicit refresh.
     */
    getDisplayItems(listItems) {
        if (!this.retainedRow) {
            return listItems;
        }
        const retained = this.retainedRow;
        let found = false;
        const merged = listItems.map((item) => {
            if (item.id !== retained.id) {
                return item;
            }
            found = true;
            return retained.inboxVersion >= item.inboxVersion ? retained : item;
        });
        if (!found) {
            merged.push(retained);
            merged.sort(compareItemsDesc);
        }
        return merged;
    }
    setViewportWidth(width) {
        const nextMode = width >= this.splitBreakpointPx ? 'split' : 'narrow';
        if (this.viewportMode === nextMode) {
            return this.snapshot;
        }
        this.viewportMode = nextMode;
        this.emitChange();
        return this.snapshot;
    }
    setActiveHostId(hostId) {
        if (this.activeHostId === hostId) {
            return this.snapshot;
        }
        this.activeHostId = hostId;
        this.emitChange();
        return this.snapshot;
    }
    setOnline(online) {
        if (this.online === online) {
            return this.snapshot;
        }
        this.online = online;
        if (!online) {
            if (this.pendingTarget) {
                this.errorCode = 'offline';
                this.notice = 'Offline — this notification will open when reconnected.';
            }
        }
        else if (this.errorCode === 'offline' && !this.pendingTarget) {
            this.errorCode = null;
            this.error = null;
            this.notice = null;
        }
        this.emitChange();
        return this.snapshot;
    }
    onFilterChanged(filter) {
        if (filter !== undefined) {
            this.currentFilter = filter;
        }
        if (this.retainedRow !== null) {
            this.retainedRow = null;
            this.emitChange();
        }
        return this.snapshot;
    }
    onExplicitRefresh() {
        if (this.retainedRow !== null) {
            this.retainedRow = null;
            this.emitChange();
        }
        return this.snapshot;
    }
    clearRetainedRow() {
        if (this.retainedRow !== null) {
            this.retainedRow = null;
            this.emitChange();
        }
        return this.snapshot;
    }
    acknowledgeScrollRestore() {
        if (this.restoreScrollTop !== null) {
            this.restoreScrollTop = null;
            this.emitChange();
        }
        return this.snapshot;
    }
    backToList() {
        this.requestToken += 1;
        this.loading = false;
        this.activeView = 'list';
        if (this.viewportMode === 'narrow') {
            this.restoreScrollTop = this.savedScrollTop;
        }
        this.emitChange();
        return this.snapshot;
    }
    /**
     * Loads full detail for `eventId` and marks it read ONLY after `getDetail`
     * succeeds. Never launches an Agent regardless of `clickBehavior`.
     */
    async openEvent(eventId, options = {}) {
        if (!isNonEmptyString(eventId)) {
            this.errorCode = 'unknown';
            this.error = 'Invalid notification identifier.';
            this.emitChange();
            return this.snapshot;
        }
        const token = ++this.requestToken;
        const switchedEvent = this.selectedEventId !== eventId;
        if (this.viewportMode === 'narrow' && this.activeView !== 'detail') {
            this.savedScrollTop = clampScrollTop(options.scrollTop);
            this.restoreScrollTop = null;
        }
        if (switchedEvent) {
            this.retainedRow = null;
            this.detail = null;
        }
        this.activeView = 'detail';
        this.selectedEventId = eventId;
        this.loading = true;
        this.errorCode = null;
        this.error = null;
        this.notice = null;
        this.lastConflict = false;
        this.emitChange();
        let loadedDetail;
        try {
            loadedDetail = await this.client.getDetail(eventId);
        }
        catch (err) {
            if (token !== this.requestToken || this.disposed) {
                return this.snapshot;
            }
            const classified = classifyInboxError(err);
            this.loading = false;
            this.detail = null;
            this.errorCode = classified.code;
            this.error = classified.message;
            this.emitChange();
            return this.snapshot;
        }
        if (token !== this.requestToken || this.disposed) {
            return this.snapshot;
        }
        this.detail = loadedDetail;
        this.loading = false;
        this.errorCode = null;
        this.error = null;
        if (loadedDetail.inboxUnread) {
            try {
                const result = await this.client.markRead(loadedDetail.id, loadedDetail.inboxVersion);
                if (token !== this.requestToken || this.disposed) {
                    return this.snapshot;
                }
                this.applyMutationResult(result, { retainIfUnreadFilter: true });
            }
            catch (err) {
                if (token !== this.requestToken || this.disposed) {
                    return this.snapshot;
                }
                const classified = classifyInboxError(err);
                this.errorCode = classified.code;
                this.error = classified.message;
            }
        }
        this.emitChange();
        return this.snapshot;
    }
    /**
     * Handles a notification click target `{ hostId, eventId }`. Verifies host
     * affinity, defers target opening when offline without marking anything read,
     * and NEVER automatically launches an Agent.
     */
    async handleNotificationClick(target, options = {}) {
        if (!target || !isNonEmptyString(target.hostId) || !isNonEmptyString(target.eventId)) {
            this.errorCode = 'unknown';
            this.error = 'Invalid notification target.';
            this.emitChange();
            return this.snapshot;
        }
        if (target.hostId !== this.activeHostId) {
            let switched = false;
            if (this.switchHost) {
                try {
                    switched = await this.switchHost(target.hostId);
                }
                catch {
                    switched = false;
                }
            }
            if (!switched) {
                this.pendingTarget = null;
                this.notice = null;
                this.errorCode = 'wrong_host';
                this.error = 'This notification belongs to a different host.';
                this.emitChange();
                return this.snapshot;
            }
            this.activeHostId = target.hostId;
        }
        if (!this.online) {
            if (this.viewportMode === 'narrow' && this.activeView !== 'detail') {
                this.savedScrollTop = clampScrollTop(options.scrollTop);
                this.restoreScrollTop = null;
            }
            this.activeView = 'detail';
            this.selectedEventId = target.eventId;
            this.detail = null;
            this.loading = false;
            this.pendingTarget = { hostId: target.hostId, eventId: target.eventId };
            this.errorCode = 'offline';
            this.error = null;
            this.notice = 'Offline — this notification will open when reconnected.';
            this.emitChange();
            return this.snapshot;
        }
        this.pendingTarget = null;
        this.notice = null;
        return this.openEvent(target.eventId, options);
    }
    /**
     * Reconnect handler resolving ONLY the stored pending notification click
     * target (ignoring unrelated events), marking it read only after its detail
     * loads successfully.
     */
    async handleReconnect() {
        this.online = true;
        const target = this.pendingTarget;
        if (!target) {
            if (this.errorCode === 'offline') {
                this.errorCode = null;
                this.error = null;
                this.notice = null;
                this.emitChange();
            }
            return this.snapshot;
        }
        if (target.hostId !== this.activeHostId) {
            this.pendingTarget = null;
            this.notice = null;
            this.errorCode = 'wrong_host';
            this.error = 'This notification belongs to a different host.';
            this.emitChange();
            return this.snapshot;
        }
        const nextState = await this.openEvent(target.eventId);
        if (nextState.errorCode === 'offline') {
            // Remain retryable on subsequent reconnect attempts.
            this.pendingTarget = target;
            this.error = null;
            this.notice = 'Offline — this notification will open when reconnected.';
            this.emitChange();
            return this.snapshot;
        }
        this.pendingTarget = null;
        this.notice = null;
        this.emitChange();
        return this.snapshot;
    }
    async markRead(eventId, expectedVersion) {
        return this.runSingleReadMutation(true, eventId, expectedVersion);
    }
    async markUnread(eventId, expectedVersion) {
        return this.runSingleReadMutation(false, eventId, expectedVersion);
    }
    async toggleReadState(eventId) {
        const targetId = eventId ?? this.detail?.id ?? this.selectedEventId;
        if (!targetId) {
            return null;
        }
        const isUnread = this.detail?.id === targetId
            ? this.detail.inboxUnread
            : this.retainedRow?.id === targetId
                ? this.retainedRow.inboxUnread
                : this.listController?.getState().items.find((item) => item.id === targetId)?.inboxUnread;
        if (isUnread === false) {
            return this.markUnread(targetId);
        }
        return this.markRead(targetId);
    }
    /**
     * Bulk mark-all-read bounded by an explicit inclusive `asOfInboxAt` snapshot
     * cutoff so events arriving after the action begins are never marked read.
     */
    async markAllRead(filter = {}) {
        const listState = this.listController?.getState();
        const effectiveSource = filter.source !== undefined ? filter.source : (listState?.source ?? undefined);
        const effectiveSeverity = filter.severity !== undefined ? filter.severity : (listState?.severity ?? undefined);
        const effectiveSearch = filter.search !== undefined ? filter.search : (listState?.search || undefined);
        let asOfInboxAt = filter.asOfInboxAt;
        if (asOfInboxAt === undefined) {
            const candidates = [];
            if (listState) {
                candidates.push(...listState.items);
            }
            if (this.retainedRow) {
                candidates.push(this.retainedRow);
            }
            if (this.detail) {
                candidates.push(this.detail);
            }
            asOfInboxAt = computeMaxInboxAt(candidates);
        }
        if (asOfInboxAt === undefined) {
            return {
                updatedCount: 0,
                updatedIds: [],
                hostEpoch: listState?.hostEpoch ?? '',
                changeSeq: null,
                stats: listState?.stats ?? emptyStats(),
            };
        }
        const parsedCutoff = new Date(asOfInboxAt);
        if (!Number.isFinite(parsedCutoff.getTime())) {
            this.errorCode = 'unknown';
            this.error = 'Invalid snapshot boundary for mark all read.';
            this.emitChange();
            throw new RangeError('asOfInboxAt must be a valid ISO timestamp');
        }
        this.markingAllRead = true;
        this.errorCode = null;
        this.error = null;
        this.emitChange();
        try {
            const result = await this.client.markAllRead({
                ...(effectiveSource !== undefined && effectiveSource.length > 0
                    ? { source: effectiveSource }
                    : {}),
                ...(effectiveSeverity !== undefined ? { severity: effectiveSeverity } : {}),
                ...(effectiveSearch !== undefined && effectiveSearch.length > 0
                    ? { search: effectiveSearch }
                    : {}),
                asOfInboxAt: parsedCutoff.toISOString(),
            });
            const updatedSet = new Set(result.updatedIds);
            if (this.detail && updatedSet.has(this.detail.id) && this.detail.inboxUnread) {
                this.detail = {
                    ...this.detail,
                    inboxUnread: false,
                    inboxVersion: this.detail.inboxVersion + 1,
                };
            }
            if (this.retainedRow && updatedSet.has(this.retainedRow.id) && this.retainedRow.inboxUnread) {
                this.retainedRow = {
                    ...this.retainedRow,
                    inboxUnread: false,
                    inboxVersion: this.retainedRow.inboxVersion + 1,
                };
            }
            if (this.listController && result.hostEpoch.length > 0) {
                this.listController.applyDelta({
                    type: 'stats_changed',
                    hostEpoch: result.hostEpoch,
                    seq: result.changeSeq ?? this.listController.getState().lastSeq,
                    timestamp: new Date().toISOString(),
                    stats: result.stats,
                });
            }
            this.markingAllRead = false;
            this.emitChange();
            return result;
        }
        catch (err) {
            const classified = classifyInboxError(err);
            this.markingAllRead = false;
            this.errorCode = classified.code;
            this.error = classified.message;
            this.emitChange();
            throw err;
        }
    }
    /**
     * Applies an incoming real-time delta to the currently loaded detail and
     * retained row without resurrecting deleted events or regressing versions.
     */
    applyDelta(delta) {
        let changed = false;
        if (delta.type === 'event_deleted') {
            if (this.retainedRow?.id === delta.eventId) {
                this.retainedRow = null;
                changed = true;
            }
            if (this.detail?.id === delta.eventId) {
                this.detail = null;
                this.errorCode = 'not_found';
                this.error = 'This notification has expired or is no longer available.';
                changed = true;
            }
            if (changed) {
                this.emitChange();
            }
            return this.snapshot;
        }
        if (delta.type === 'read_state_changed') {
            if (this.detail?.id === delta.eventId && delta.inboxVersion > this.detail.inboxVersion) {
                this.detail = {
                    ...this.detail,
                    inboxUnread: delta.inboxUnread,
                    inboxVersion: delta.inboxVersion,
                };
                changed = true;
            }
            if (this.retainedRow?.id === delta.eventId &&
                delta.inboxVersion > this.retainedRow.inboxVersion) {
                this.retainedRow = {
                    ...this.retainedRow,
                    inboxUnread: delta.inboxUnread,
                    inboxVersion: delta.inboxVersion,
                };
                changed = true;
            }
            if (changed) {
                this.emitChange();
            }
        }
        return this.snapshot;
    }
    async runSingleReadMutation(markAsRead, eventId, expectedVersion) {
        const targetId = eventId ?? this.detail?.id ?? this.selectedEventId;
        if (!targetId) {
            return null;
        }
        const resolvedExpected = expectedVersion !== undefined ? expectedVersion : this.resolveKnownVersion(targetId);
        this.mutating = true;
        this.errorCode = null;
        this.error = null;
        this.lastConflict = false;
        this.emitChange();
        try {
            const result = markAsRead
                ? await this.client.markRead(targetId, resolvedExpected)
                : await this.client.markUnread(targetId, resolvedExpected);
            this.applyMutationResult(result, {
                retainIfUnreadFilter: markAsRead && targetId === this.selectedEventId,
            });
            this.mutating = false;
            this.emitChange();
            return result;
        }
        catch (err) {
            const classified = classifyInboxError(err);
            this.mutating = false;
            this.errorCode = classified.code;
            this.error = classified.message;
            this.emitChange();
            return null;
        }
    }
    applyMutationResult(result, options) {
        const event = result.event;
        this.lastConflict = result.conflict;
        if (this.detail?.id === event.id || this.selectedEventId === event.id) {
            this.detail = event;
        }
        const itemDto = detailToListItem(event);
        if (options.retainIfUnreadFilter && this.isUnreadFilterActive() && !event.inboxUnread) {
            this.retainedRow = itemDto;
        }
        else if (this.retainedRow?.id === event.id) {
            this.retainedRow = itemDto;
        }
        if (this.listController && result.hostEpoch.length > 0) {
            const listState = this.listController.getState();
            const seq = result.changeSeq ?? listState.lastSeq;
            this.listController.applyDelta({
                type: 'read_state_changed',
                hostEpoch: result.hostEpoch,
                seq,
                timestamp: new Date().toISOString(),
                eventId: event.id,
                inboxVersion: event.inboxVersion,
                inboxUnread: event.inboxUnread,
                item: itemDto,
            });
            this.listController.applyDelta({
                type: 'stats_changed',
                hostEpoch: result.hostEpoch,
                seq,
                timestamp: new Date().toISOString(),
                stats: result.stats,
            });
        }
    }
    observeListState(nextListState) {
        const nextSignature = filterSignatureOf(nextListState);
        const filterChanged = nextSignature !== this.lastFilterSignature;
        const explicitRefreshStarted = !this.lastListLoading && nextListState.loading;
        this.currentFilter = nextListState.filter;
        this.lastFilterSignature = nextSignature;
        this.lastListLoading = nextListState.loading;
        if ((filterChanged || explicitRefreshStarted) && this.retainedRow !== null) {
            this.retainedRow = null;
            this.emitChange();
        }
    }
    resolveKnownVersion(eventId) {
        if (this.detail?.id === eventId) {
            return this.detail.inboxVersion;
        }
        if (this.retainedRow?.id === eventId) {
            return this.retainedRow.inboxVersion;
        }
        const listItem = this.listController?.getState().items.find((item) => item.id === eventId);
        return listItem?.inboxVersion;
    }
    isUnreadFilterActive() {
        return this.listController ? this.listController.getState().filter === 'unread' : this.currentFilter === 'unread';
    }
    buildSnapshot() {
        return Object.freeze({
            activeHostId: this.activeHostId,
            online: this.online,
            viewportMode: this.viewportMode,
            activeView: this.activeView,
            selectedEventId: this.selectedEventId,
            detail: this.detail,
            loading: this.loading,
            mutating: this.mutating,
            markingAllRead: this.markingAllRead,
            errorCode: this.errorCode,
            error: this.error,
            notice: this.notice,
            pendingTarget: this.pendingTarget ? { ...this.pendingTarget } : null,
            retainedRowId: this.retainedRow?.id ?? null,
            retainedRow: this.retainedRow,
            savedScrollTop: this.savedScrollTop,
            restoreScrollTop: this.restoreScrollTop,
            lastConflict: this.lastConflict,
        });
    }
    emitChange() {
        this.snapshot = this.buildSnapshot();
        for (const listener of Array.from(this.listeners)) {
            try {
                listener(this.snapshot);
            }
            catch {
                // UI listener errors must not corrupt controller state.
            }
        }
    }
}
