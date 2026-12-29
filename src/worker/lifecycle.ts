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
}

export class WorkerLifecycleManager {
  private readonly orca: OrcaWorkerContext;
  private readonly options: WorkerLifecycleOptions;
  private readonly instanceId: number;
  private readonly listeners = new Set<ManagedListener>();
  private readonly timers = new Set<ReturnType<typeof setInterval>>();
  private readonly subscriptions = new Set<Disposable>();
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
      await this.updateStatusBar('Notify: unsupported', 'danger', this.diagnostic.message);
      return this.getStatus();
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

    for (const listener of this.listeners) {
      try {
        await listener.close();
      } catch (err) {
        subErrors.push(err);
      }
    }
    this.listeners.clear();

    await this.updateStatusBar('Notify: stopped', 'neutral', 'Orca Notify Inbox worker stopped');
    if (subErrors.length > 0) {
      this.log(`Worker #${this.instanceId} disposed with ${subErrors.length} cleanup warning(s).`);
    } else {
      this.log(`Worker #${this.instanceId} disposed cleanly.`);
    }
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
  }

  private async refreshStatusBar(): Promise<void> {
    if (this.disposed) {
      return;
    }
    if (this.phase === 'degraded') {
      await this.updateStatusBar('Notify: degraded', 'warning', this.diagnostic.message);
      return;
    }
    const count = this.listeners.size;
    const text = count > 0 ? 'Notify: listening' : 'Notify: ready';
    const tooltip =
      count > 0
        ? `Orca Notify Inbox active (${count} host listener)`
        : 'Orca Notify Inbox resident worker ready (no HTTP listener configured yet)';
    await this.updateStatusBar(text, 'success', tooltip);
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
