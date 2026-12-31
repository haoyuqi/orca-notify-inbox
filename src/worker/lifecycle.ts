import type { AttachmentPreviewService } from '../attachments/preview-service.ts';
import type { AgentLauncher } from '../conversation/agent-launcher.ts';
import type { InboxService } from '../inbox/inbox-service.ts';
import type { InboxRealtimeHub } from '../inbox/realtime-hub.ts';
import {
  INBOX_OPEN_COMMAND_ID,
  StatusBadgeTracker,
  formatInboxStatusBar,
} from '../inbox/status-badge.ts';
import {
  INBOX_PANEL_ID,
  type InboxAccessContext,
  type InboxDelta,
  type InboxMarkAllReadFilter,
  type InboxQuery,
  type InboxSubscriptionHandle,
  type InboxSyncRequest,
} from '../inbox/types.ts';
import { diagnoseRuntime } from './diagnostics.ts';
import type {
  Disposable,
  LifecyclePhase,
  ManagedListener,
  OrcaWorkerContext,
  RuntimeDiagnostic,
  RuntimeStatusSnapshot,
  StatusBarTone,
} from './types.ts';

export const STATUS_BAR_ITEM_ID = 'inbox-status';
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

export interface WorkerLifecycleOptions {
  readonly heartbeatIntervalMs?: number;
  readonly createListener?: () => ManagedListener | Promise<ManagedListener | null> | null;
  readonly inboxService?: InboxService;
  readonly attachmentPreviewService?: AttachmentPreviewService;
  readonly realtimeHub?: InboxRealtimeHub;
  readonly agentLauncher?: AgentLauncher;
  readonly onInboxEvent?: (delta: InboxDelta, subscriptionId: string) => void | Promise<void>;
}

function asPlainRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {};
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    return {};
  }
  return input as Record<string, unknown>;
}

function extractContext(record: Record<string, unknown>): InboxAccessContext {
  return record.context as InboxAccessContext;
}

export class WorkerLifecycleManager {
  private readonly orca: OrcaWorkerContext;
  private readonly options: WorkerLifecycleOptions;
  private readonly instanceId: number;
  private readonly listeners = new Set<ManagedListener>();
  private readonly timers = new Set<ReturnType<typeof setInterval>>();
  private readonly subscriptions = new Set<Disposable>();
  private readonly realtimeSubscriptions = new Map<string, InboxSubscriptionHandle>();
  private readonly statusBadgeTracker = new StatusBadgeTracker();
  private phase: LifecyclePhase = 'idle';
  private startedAt: string | null = null;
  private diagnostic: RuntimeDiagnostic;
  private disposed = false;

  constructor(orca: OrcaWorkerContext, instanceId: number, options: WorkerLifecycleOptions = {}) {
    this.orca = orca;
    this.instanceId = instanceId;
    this.options = options;
    this.diagnostic = diagnoseRuntime(orca);
  }

  async start(): Promise<RuntimeStatusSnapshot> {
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
      this.addSubscription(
        this.options.realtimeHub.observeStats((summary) => {
          if (this.disposed) {
            return;
          }
          this.statusBadgeTracker.applySummary(summary);
          if (this.phase === 'running' || this.phase === 'degraded') {
            void this.refreshStatusBar();
          }
        }),
      );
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

  addSubscription(disposable: Disposable): void {
    if (this.disposed) {
      void disposable.dispose();
      return;
    }
    this.subscriptions.add(disposable);
  }

  getStatus(): RuntimeStatusSnapshot {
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

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.phase = 'disposed';

    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers.clear();

    const subErrors: unknown[] = [];
    for (const sub of this.subscriptions) {
      try {
        await sub.dispose();
      } catch (err) {
        subErrors.push(err);
      }
    }
    this.subscriptions.clear();
    this.realtimeSubscriptions.clear();

    if (this.options.attachmentPreviewService) {
      try {
        this.options.attachmentPreviewService.dispose();
      } catch (err) {
        subErrors.push(err);
      }
    }

    if (this.options.realtimeHub) {
      try {
        this.options.realtimeHub.dispose();
      } catch (err) {
        subErrors.push(err);
      }
    }

    for (const listener of this.listeners) {
      try {
        await listener.close();
      } catch (err) {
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
    } else {
      this.log(`Worker #${this.instanceId} disposed cleanly.`);
    }
  }

  /**
   * Opens the inbox panel without marking any notification as read.
   */
  async openInbox(): Promise<{ readonly ok: true; readonly panelId: string; readonly opened: boolean }> {
    if (this.disposed) {
      throw new Error('WorkerLifecycleManager is disposed');
    }
    if (this.orca.host && this.orca.host.has('panel.open')) {
      try {
        await this.orca.host.call('panel.open', { id: INBOX_PANEL_ID });
        return { ok: true, panelId: INBOX_PANEL_ID, opened: true };
      } catch {
        return { ok: true, panelId: INBOX_PANEL_ID, opened: false };
      }
    }
    return { ok: true, panelId: INBOX_PANEL_ID, opened: false };
  }

  private registerPanelHandlers(): void {
    if (!this.orca.panels || typeof this.orca.panels.handle !== 'function') {
      return;
    }
    this.addSubscription(
      this.orca.panels.handle('runtime.status', () => this.getStatus()),
    );
    this.addSubscription(
      this.orca.panels.handle('runtime.ping', () => ({
        ok: true,
        phase: this.phase,
        instanceId: this.instanceId,
      })),
    );
    this.addSubscription(
      this.orca.panels.handle(INBOX_OPEN_COMMAND_ID, () => this.openInbox()),
    );

    const inboxService = this.options.inboxService;
    if (inboxService) {
      this.addSubscription(
        this.orca.panels.handle('inbox.list', (input) => {
          const record = asPlainRecord(input);
          const query = (record.query !== undefined ? asPlainRecord(record.query) : record) as InboxQuery;
          return inboxService.list(extractContext(record), query);
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.stats', (input) => {
          const record = asPlainRecord(input);
          return inboxService.getStats(extractContext(record));
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.detail', (input) => {
          const record = asPlainRecord(input);
          return inboxService.getDetail(extractContext(record), record.eventId as string);
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.markRead', (input) => {
          const record = asPlainRecord(input);
          return inboxService.markRead(
            extractContext(record),
            record.eventId as string,
            record.expectedVersion as number | undefined,
          );
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.markUnread', (input) => {
          const record = asPlainRecord(input);
          return inboxService.markUnread(
            extractContext(record),
            record.eventId as string,
            record.expectedVersion as number | undefined,
          );
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.markAllRead', (input) => {
          const record = asPlainRecord(input);
          const filter =
            record.filter !== undefined ? (asPlainRecord(record.filter) as InboxMarkAllReadFilter) : {};
          return inboxService.markAllRead(extractContext(record), filter);
        }),
      );
    }

    const attachmentPreviewService = this.options.attachmentPreviewService;
    if (attachmentPreviewService) {
      this.addSubscription(
        this.orca.panels.handle('inbox.attachment.image', (input) => {
          const record = asPlainRecord(input);
          return attachmentPreviewService.getImagePreview(
            extractContext(record),
            record.eventId as string,
            record.attachmentId as string,
          );
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.attachment.pdfPage', (input) => {
          const record = asPlainRecord(input);
          const options = record.options !== undefined ? asPlainRecord(record.options) : {};
          return attachmentPreviewService.getPdfPagePreview(
            extractContext(record),
            record.eventId as string,
            record.attachmentId as string,
            record.pageNumber as number,
            {
              ...(typeof options.requestKey === 'string' ? { requestKey: options.requestKey } : {}),
              ...(typeof options.maxWidth === 'number' ? { maxWidth: options.maxWidth } : {}),
              ...(typeof options.maxHeight === 'number' ? { maxHeight: options.maxHeight } : {}),
              ...(typeof options.timeoutMs === 'number' ? { timeoutMs: options.timeoutMs } : {}),
            },
          );
        }),
      );
    }

    const realtimeHub = this.options.realtimeHub;
    if (realtimeHub) {
      this.addSubscription(
        this.orca.panels.handle('inbox.subscribe', (input) => {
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
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.unsubscribe', (input) => {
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
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.sync', (input) => {
          const record = asPlainRecord(input);
          const request: InboxSyncRequest = {
            ...(typeof record.hostEpoch === 'string' ? { hostEpoch: record.hostEpoch } : {}),
            ...(typeof record.sinceSeq === 'number' ? { sinceSeq: record.sinceSeq } : {}),
            ...(typeof record.knownVersions === 'object' &&
            record.knownVersions !== null &&
            !Array.isArray(record.knownVersions)
              ? { knownVersions: record.knownVersions as Readonly<Record<string, number>> }
              : {}),
          };
          return realtimeHub.sync(extractContext(record), request);
        }),
      );
    }

    const agentLauncher = this.options.agentLauncher;
    if (agentLauncher) {
      this.addSubscription(
        this.orca.panels.handle('inbox.conversation.preview', (input) => {
          const record = asPlainRecord(input);
          const locale = typeof record.locale === 'string' ? record.locale : undefined;
          return agentLauncher.previewHandoff(
            extractContext(record),
            record.eventId as string,
            locale !== undefined ? { locale } : {},
          );
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.conversation.launch', (input) => {
          const record = asPlainRecord(input);
          return agentLauncher.confirmAndLaunch(extractContext(record), {
            eventId: record.eventId as string,
            confirmed: record.confirmed === true,
            shareAttachments: record.shareAttachments === true,
            ...(typeof record.locale === 'string' ? { locale: record.locale } : {}),
            replaceLostSession: record.replaceLostSession === true,
            acknowledgeUncertainRetry: record.acknowledgeUncertainRetry === true,
          });
        }),
      );
      this.addSubscription(
        this.orca.panels.handle('inbox.conversation.check', (input) => {
          const record = asPlainRecord(input);
          return agentLauncher.reconcileUncertainLaunch(
            extractContext(record),
            record.eventId as string,
          );
        }),
      );
    }
  }

  private async refreshStatusBar(): Promise<void> {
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

  private async updateStatusBar(text: string, tone: StatusBarTone, tooltip: string): Promise<void> {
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
    } catch {
      // Status bar updates are best-effort on headless/teardown paths.
    }
  }

  private log(message: string): void {
    this.orca.log?.(`[notify-inbox] ${message}`);
  }
}
