import { INBOX_OPEN_COMMAND_ID, StatusBadgeTracker, formatInboxStatusBar, } from "../inbox/status-badge.js";
import { INBOX_PANEL_ID, } from "../inbox/types.js";
import { diagnoseRuntime } from "./diagnostics.js";
export const STATUS_BAR_ITEM_ID = 'inbox-status';
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
function asPlainRecord(input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return {};
    }
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) {
        return {};
    }
    return input;
}
function extractContext(record) {
    return record.context;
}
export class WorkerLifecycleManager {
    orca;
    options;
    instanceId;
    listeners = new Set();
    timers = new Set();
    subscriptions = new Set();
    realtimeSubscriptions = new Map();
    statusBadgeTracker = new StatusBadgeTracker();
    phase = 'idle';
    startedAt = null;
    diagnostic;
    disposed = false;
    constructor(orca, instanceId, options = {}) {
        this.orca = orca;
        this.instanceId = instanceId;
        this.options = options;
        this.diagnostic = diagnoseRuntime(orca);
    }
    async start() {
        if (this.disposed) {
            throw new Error('Cannot start a disposed WorkerLifecycleManager');
        }
        if (this.phase === 'running' || this.phase === 'degraded' || this.phase === 'unsupported') {
            return this.getStatus();
        }
        this.phase = 'starting';
        this.diagnostic = diagnoseRuntime(this.orca);
        this.registerPanelHandlers();
        if (this.diagnostic.level === 'unsupported') {
            this.phase = 'unsupported';
            this.log(`Runtime unsupported (${this.diagnostic.code}): ${this.diagnostic.message}`);
            const presentation = formatInboxStatusBar({
                phase: this.phase,
                listenerCount: this.listeners.size,
                diagnosticMessage: this.diagnostic.message,
            });
            await this.updateStatusBar(presentation.text, presentation.tone, presentation.tooltip);
            return this.getStatus();
        }
        if (this.options.realtimeHub) {
            const initialStats = this.options.realtimeHub.getCurrentStats();
            if (initialStats) {
                this.statusBadgeTracker.setStats(initialStats);
            }
            this.addSubscription(this.options.realtimeHub.observeStats((summary) => {
                if (this.disposed) {
                    return;
                }
                this.statusBadgeTracker.applySummary(summary);
                if (this.phase === 'running' || this.phase === 'degraded') {
                    void this.refreshStatusBar();
                }
            }));
        }
        if (this.options.createListener) {
            const listener = await this.options.createListener();
            if (this.disposed) {
                if (listener) {
                    await listener.close();
                }
                return this.getStatus();
            }
            if (listener) {
                this.listeners.add(listener);
            }
        }
        const intervalMs = this.options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
        if (intervalMs > 0) {
            const timer = setInterval(() => {
                if (!this.disposed) {
                    void this.refreshStatusBar();
                }
            }, intervalMs);
            timer.unref?.();
            this.timers.add(timer);
        }
        this.startedAt = new Date().toISOString();
        this.phase = this.diagnostic.level === 'degraded' ? 'degraded' : 'running';
        await this.refreshStatusBar();
        this.log(`Resident worker #${this.instanceId} active (${this.phase}).`);
        return this.getStatus();
    }
    addSubscription(disposable) {
        if (this.disposed) {
            void disposable.dispose();
            return;
        }
        this.subscriptions.add(disposable);
    }
    getStatus() {
        return {
            phase: this.phase,
            resident: this.phase === 'running' || this.phase === 'degraded',
            instanceId: this.instanceId,
            startedAt: this.startedAt,
            listeners: Array.from(this.listeners, (l) => ({
                label: l.label,
                address: l.address,
            })),
            activeTimers: this.timers.size,
            activeSubscriptions: this.subscriptions.size,
            diagnostic: this.diagnostic,
        };
    }
    async dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.phase = 'disposed';
        for (const timer of this.timers) {
            clearInterval(timer);
        }
        this.timers.clear();
        const subErrors = [];
        for (const sub of this.subscriptions) {
            try {
                await sub.dispose();
            }
            catch (err) {
                subErrors.push(err);
            }
        }
        this.subscriptions.clear();
        this.realtimeSubscriptions.clear();
        if (this.options.attachmentPreviewService) {
            try {
                this.options.attachmentPreviewService.dispose();
            }
            catch (err) {
                subErrors.push(err);
            }
        }
        if (this.options.realtimeHub) {
            try {
                this.options.realtimeHub.dispose();
            }
            catch (err) {
                subErrors.push(err);
            }
        }
        for (const listener of this.listeners) {
            try {
                await listener.close();
            }
            catch (err) {
                subErrors.push(err);
            }
        }
        this.listeners.clear();
        const presentation = formatInboxStatusBar({
            phase: 'disposed',
            listenerCount: 0,
        });
        await this.updateStatusBar(presentation.text, presentation.tone, presentation.tooltip);
        if (subErrors.length > 0) {
            this.log(`Worker #${this.instanceId} disposed with ${subErrors.length} cleanup warning(s).`);
        }
        else {
            this.log(`Worker #${this.instanceId} disposed cleanly.`);
        }
    }
    /**
     * Opens the inbox panel without marking any notification as read.
     */
    async openInbox() {
        if (this.disposed) {
            throw new Error('WorkerLifecycleManager is disposed');
        }
        if (this.orca.host && this.orca.host.has('panel.open')) {
            try {
                await this.orca.host.call('panel.open', { id: INBOX_PANEL_ID });
                return { ok: true, panelId: INBOX_PANEL_ID, opened: true };
            }
            catch {
                return { ok: true, panelId: INBOX_PANEL_ID, opened: false };
            }
        }
        return { ok: true, panelId: INBOX_PANEL_ID, opened: false };
    }
    registerPanelHandlers() {
        if (!this.orca.panels || typeof this.orca.panels.handle !== 'function') {
            return;
        }
        this.addSubscription(this.orca.panels.handle('runtime.status', () => this.getStatus()));
        this.addSubscription(this.orca.panels.handle('runtime.ping', () => ({
            ok: true,
            phase: this.phase,
            instanceId: this.instanceId,
        })));
        this.addSubscription(this.orca.panels.handle(INBOX_OPEN_COMMAND_ID, () => this.openInbox()));
        const inboxService = this.options.inboxService;
        if (inboxService) {
            this.addSubscription(this.orca.panels.handle('inbox.list', (input) => {
                const record = asPlainRecord(input);
                const query = (record.query !== undefined ? asPlainRecord(record.query) : record);
                return inboxService.list(extractContext(record), query);
            }));
            this.addSubscription(this.orca.panels.handle('inbox.stats', (input) => {
                const record = asPlainRecord(input);
                return inboxService.getStats(extractContext(record));
            }));
            this.addSubscription(this.orca.panels.handle('inbox.detail', (input) => {
                const record = asPlainRecord(input);
                return inboxService.getDetail(extractContext(record), record.eventId);
            }));
            this.addSubscription(this.orca.panels.handle('inbox.markRead', (input) => {
                const record = asPlainRecord(input);
                return inboxService.markRead(extractContext(record), record.eventId, record.expectedVersion);
            }));
            this.addSubscription(this.orca.panels.handle('inbox.markUnread', (input) => {
                const record = asPlainRecord(input);
                return inboxService.markUnread(extractContext(record), record.eventId, record.expectedVersion);
            }));
            this.addSubscription(this.orca.panels.handle('inbox.markAllRead', (input) => {
                const record = asPlainRecord(input);
                const filter = record.filter !== undefined ? asPlainRecord(record.filter) : {};
                return inboxService.markAllRead(extractContext(record), filter);
            }));
        }
        const attachmentPreviewService = this.options.attachmentPreviewService;
        if (attachmentPreviewService) {
            this.addSubscription(this.orca.panels.handle('inbox.attachment.image', (input) => {
                const record = asPlainRecord(input);
                return attachmentPreviewService.getImagePreview(extractContext(record), record.eventId, record.attachmentId);
            }));
            this.addSubscription(this.orca.panels.handle('inbox.attachment.pdfPage', (input) => {
                const record = asPlainRecord(input);
                const options = record.options !== undefined ? asPlainRecord(record.options) : {};
                return attachmentPreviewService.getPdfPagePreview(extractContext(record), record.eventId, record.attachmentId, record.pageNumber, {
                    ...(typeof options.requestKey === 'string' ? { requestKey: options.requestKey } : {}),
                    ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
                    ...(typeof options.maxHeight === 'number' ? { maxHeight: options.maxHeight } : {}),
                    ...(typeof options.timeoutMs === 'number' ? { timeoutMs: options.timeoutMs } : {}),
                });
            }));
        }
        const realtimeHub = this.options.realtimeHub;
        if (realtimeHub) {
            this.addSubscription(this.orca.panels.handle('inbox.subscribe', (input) => {
                if (this.disposed) {
                    throw new Error('WorkerLifecycleManager is disposed');
                }
                const record = asPlainRecord(input);
                let subscriptionId = '';
                const handle = realtimeHub.subscribe(extractContext(record), (delta) => {
                    if (this.options.onInboxEvent) {
                        return this.options.onInboxEvent(delta, subscriptionId);
                    }
                });
                subscriptionId = handle.subscriptionId;
                this.realtimeSubscriptions.set(subscriptionId, handle);
                this.addSubscription(handle);
                return {
                    subscriptionId: handle.subscriptionId,
                    hostEpoch: handle.hostEpoch,
                    currentSeq: handle.currentSeq,
                };
            }));
            this.addSubscription(this.orca.panels.handle('inbox.unsubscribe', (input) => {
                const record = asPlainRecord(input);
                const subscriptionId = typeof record.subscriptionId === 'string' ? record.subscriptionId : '';
                const unsubscribed = realtimeHub.unsubscribe(subscriptionId, extractContext(record));
                const handle = this.realtimeSubscriptions.get(subscriptionId);
                if (handle) {
                    this.realtimeSubscriptions.delete(subscriptionId);
                    this.subscriptions.delete(handle);
                    handle.dispose();
                }
                return { ok: true, unsubscribed };
            }));
            this.addSubscription(this.orca.panels.handle('inbox.sync', (input) => {
                const record = asPlainRecord(input);
                const request = {
                    ...(typeof record.hostEpoch === 'string' ? { hostEpoch: record.hostEpoch } : {}),
                    ...(typeof record.sinceSeq === 'number' ? { sinceSeq: record.sinceSeq } : {}),
                    ...(typeof record.knownVersions === 'object' &&
                        record.knownVersions !== null &&
                        !Array.isArray(record.knownVersions)
                        ? { knownVersions: record.knownVersions }
                        : {}),
                };
                return realtimeHub.sync(extractContext(record), request);
            }));
        }
        const agentLauncher = this.options.agentLauncher;
        if (agentLauncher) {
            this.addSubscription(this.orca.panels.handle('inbox.conversation.preview', (input) => {
                const record = asPlainRecord(input);
                const locale = typeof record.locale === 'string' ? record.locale : undefined;
                return agentLauncher.previewHandoff(extractContext(record), record.eventId, locale !== undefined ? { locale } : {});
            }));
            this.addSubscription(this.orca.panels.handle('inbox.conversation.launch', (input) => {
                const record = asPlainRecord(input);
                return agentLauncher.confirmAndLaunch(extractContext(record), {
                    eventId: record.eventId,
                    confirmed: record.confirmed === true,
                    shareAttachments: record.shareAttachments === true,
                    ...(typeof record.locale === 'string' ? { locale: record.locale } : {}),
                    replaceLostSession: record.replaceLostSession === true,
                    acknowledgeUncertainRetry: record.acknowledgeUncertainRetry === true,
                });
            }));
            this.addSubscription(this.orca.panels.handle('inbox.conversation.check', (input) => {
                const record = asPlainRecord(input);
                return agentLauncher.reconcileUncertainLaunch(extractContext(record), record.eventId);
            }));
        }
    }
    async refreshStatusBar() {
        if (this.disposed) {
            return;
        }
        const presentation = formatInboxStatusBar({
            phase: this.phase,
            listenerCount: this.listeners.size,
            diagnosticMessage: this.diagnostic.message,
            stats: this.statusBadgeTracker.getStats(),
        });
        await this.updateStatusBar(presentation.text, presentation.tone, presentation.tooltip);
    }
    async updateStatusBar(text, tone, tooltip) {
        if (!this.orca.host || !this.orca.host.has('statusBar.update')) {
            return;
        }
        try {
            await this.orca.host.call('statusBar.update', {
                id: STATUS_BAR_ITEM_ID,
                text: text.slice(0, 64),
                tone,
                tooltip: tooltip.slice(0, 256),
            });
        }
        catch {
            // Status bar updates are best-effort on headless/teardown paths.
        }
    }
    log(message) {
        this.orca.log?.(`[notify-inbox] ${message}`);
    }
}
