import type { Disposable } from '../worker/types.ts';
import type {
  AgentHandoffResult,
  ConfirmAndLaunchInput,
  HandoffPreview,
  HandoffRecoveryAction,
} from './agent-launcher.ts';

export interface HandoffDataClient {
  preview(eventId: string, locale?: string): Promise<HandoffPreview> | HandoffPreview;
  launch(input: ConfirmAndLaunchInput): Promise<AgentHandoffResult> | AgentHandoffResult;
  checkExisting(eventId: string): Promise<AgentHandoffResult> | AgentHandoffResult;
}

export interface HandoffControllerState {
  readonly open: boolean;
  readonly eventId: string | null;
  readonly locale: string | undefined;
  readonly loading: boolean;
  readonly submitting: boolean;
  readonly checking: boolean;
  readonly preview: HandoffPreview | null;
  readonly shareAttachments: boolean;
  readonly lastResult: AgentHandoffResult | null;
  readonly recoveryActions: readonly HandoffRecoveryAction[];
  readonly errorCode: string | null;
  readonly error: string | null;
}

export interface HandoffControllerOptions {
  readonly client: HandoffDataClient;
  readonly defaultLocale?: string;
  readonly onChange?: (state: HandoffControllerState) => void;
}

function sanitizeClientError(error: unknown): { readonly code: string; readonly message: string } {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const rawCode =
      typeof rec.code === 'string' && rec.code.length > 0
        ? rec.code
        : typeof rec.error === 'string' && rec.error.length > 0
          ? rec.error
          : '';
    const code = rawCode.toLowerCase();
    if (code === 'not_found') {
      return { code: 'not_found', message: 'This notification is no longer available.' };
    }
    if (code === 'revoked_device') {
      return { code: 'revoked_device', message: 'Access was revoked for this device.' };
    }
    if (code === 'unauthorized_device' || code === 'wrong_host' || code === 'unauthorized_panel') {
      return { code, message: 'This device is not authorized to launch an Agent.' };
    }
    if (code === 'http_token_forbidden') {
      return { code, message: 'This credential cannot access conversation handoff.' };
    }
  }
  return { code: 'handoff_error', message: 'Unable to complete Agent handoff right now.' };
}

function isTerminalSuccess(result: AgentHandoffResult): boolean {
  return (
    result.outcome === 'launched' ||
    result.outcome === 'reused_active' ||
    result.outcome === 'resumed_session'
  );
}

/**
 * Headless confirmation dialog controller managing user-confirmed Agent handoff,
 * default-off attachment path sharing, double-submit prevention, and recovery
 * actions for uncertain or lost sessions.
 */
export class HandoffController implements Disposable {
  private readonly client: HandoffDataClient;
  private readonly defaultLocale: string | undefined;
  private readonly listeners = new Set<(state: HandoffControllerState) => void>();

  private open = false;
  private eventId: string | null = null;
  private locale: string | undefined;
  private loading = false;
  private submitting = false;
  private checking = false;
  private preview: HandoffPreview | null = null;
  private shareAttachments = false;
  private lastResult: AgentHandoffResult | null = null;
  private recoveryActions: readonly HandoffRecoveryAction[] = [];
  private errorCode: string | null = null;
  private error: string | null = null;
  private requestToken = 0;
  private disposed = false;
  private snapshot: HandoffControllerState;

  constructor(options: HandoffControllerOptions) {
    this.client = options.client;
    this.defaultLocale = options.defaultLocale;
    this.locale = options.defaultLocale;
    if (options.onChange) {
      this.listeners.add(options.onChange);
    }
    this.snapshot = this.buildSnapshot();
  }

  getState(): HandoffControllerState {
    return this.snapshot;
  }

  subscribe(listener: (state: HandoffControllerState) => void): Disposable {
    this.listeners.add(listener);
    let removed = false;
    return {
      dispose: () => {
        if (removed) return;
        removed = true;
        this.listeners.delete(listener);
      },
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.requestToken += 1;
    this.listeners.clear();
  }

  /**
   * Opens the confirmation dialog by loading preview metadata only.
   * Defaults `shareAttachments` to `false` and NEVER calls `launch`.
   */
  async openConfirmation(eventId: string, locale?: string): Promise<HandoffControllerState> {
    if (this.disposed) {
      return this.snapshot;
    }
    const token = ++this.requestToken;
    this.open = true;
    this.eventId = eventId;
    this.locale = locale ?? this.defaultLocale;
    this.loading = true;
    this.submitting = false;
    this.checking = false;
    this.preview = null;
    this.shareAttachments = false;
    this.lastResult = null;
    this.recoveryActions = [];
    this.errorCode = null;
    this.error = null;
    this.emitChange();

    try {
      const preview = await this.client.preview(eventId, this.locale);
      if (token !== this.requestToken || this.disposed) {
        return this.snapshot;
      }
      this.preview = preview;
      this.shareAttachments = preview.shareAttachmentsDefault;
      this.loading = false;
      this.emitChange();
      return this.snapshot;
    } catch (err) {
      if (token !== this.requestToken || this.disposed) {
        return this.snapshot;
      }
      const sanitized = sanitizeClientError(err);
      this.loading = false;
      this.preview = null;
      this.errorCode = sanitized.code;
      this.error = sanitized.message;
      this.emitChange();
      return this.snapshot;
    }
  }

  /**
   * Explicit opt-in toggle controlling whether validated host-local attachment
   * paths and MIME types are included in the Agent prompt.
   */
  setShareAttachments(enabled: boolean): HandoffControllerState {
    if (!this.open || this.submitting) {
      return this.snapshot;
    }
    const next = enabled === true;
    if (this.shareAttachments === next) {
      return this.snapshot;
    }
    this.shareAttachments = next;
    this.emitChange();
    return this.snapshot;
  }

  /**
   * Closes the confirmation dialog cleanly without launching any Agent.
   */
  cancelConfirmation(): HandoffControllerState {
    this.requestToken += 1;
    this.open = false;
    this.eventId = null;
    this.loading = false;
    this.submitting = false;
    this.checking = false;
    this.preview = null;
    this.shareAttachments = false;
    this.recoveryActions = [];
    this.errorCode = null;
    this.error = null;
    this.emitChange();
    return this.snapshot;
  }

  /**
   * Submits an explicitly confirmed launch, preventing duplicate submissions
   * while a request is in flight.
   */
  async confirmLaunch(): Promise<HandoffControllerState> {
    if (this.disposed || !this.open || !this.eventId || this.submitting || this.loading) {
      return this.snapshot;
    }
    if (this.preview && !this.preview.canInvestigate) {
      this.errorCode = this.preview.unavailableReason ?? 'authorization_denied';
      this.error = 'Agent handoff is not available for this notification.';
      this.emitChange();
      return this.snapshot;
    }
    return this.executeLaunch({
      eventId: this.eventId,
      confirmed: true,
      shareAttachments: this.shareAttachments,
      ...(this.locale !== undefined ? { locale: this.locale } : {}),
    });
  }

  /**
   * Queries host state for an uncertain launch without spawning a new Agent.
   */
  async checkExistingAfterUncertain(): Promise<HandoffControllerState> {
    if (this.disposed || !this.eventId || this.checking || this.submitting) {
      return this.snapshot;
    }
    const token = ++this.requestToken;
    const eventId = this.eventId;
    this.checking = true;
    this.errorCode = null;
    this.error = null;
    this.emitChange();

    try {
      const result = await this.client.checkExisting(eventId);
      if (token !== this.requestToken || this.disposed) {
        return this.snapshot;
      }
      this.checking = false;
      this.applyResult(result);
      this.emitChange();
      return this.snapshot;
    } catch (err) {
      if (token !== this.requestToken || this.disposed) {
        return this.snapshot;
      }
      const sanitized = sanitizeClientError(err);
      this.checking = false;
      this.errorCode = sanitized.code;
      this.error = sanitized.message;
      this.emitChange();
      return this.snapshot;
    }
  }

  /**
   * Explicitly starts a replacement session after a previously persisted
   * conversation was reported missing/lost by the host.
   */
  async confirmStartReplacementAfterLoss(): Promise<HandoffControllerState> {
    if (
      this.disposed ||
      !this.open ||
      !this.eventId ||
      this.submitting ||
      this.checking ||
      !this.recoveryActions.includes('start_new_after_confirm')
    ) {
      return this.snapshot;
    }
    return this.executeLaunch({
      eventId: this.eventId,
      confirmed: true,
      shareAttachments: this.shareAttachments,
      ...(this.locale !== undefined ? { locale: this.locale } : {}),
      replaceLostSession: true,
    });
  }

  /**
   * Explicitly retries launch after an uncertain outcome has been checked.
   */
  async retryAfterUncertainCheck(): Promise<HandoffControllerState> {
    if (
      this.disposed ||
      !this.open ||
      !this.eventId ||
      this.submitting ||
      this.checking ||
      !this.recoveryActions.includes('retry_after_check')
    ) {
      return this.snapshot;
    }
    return this.executeLaunch({
      eventId: this.eventId,
      confirmed: true,
      shareAttachments: this.shareAttachments,
      ...(this.locale !== undefined ? { locale: this.locale } : {}),
      acknowledgeUncertainRetry: true,
    });
  }

  private async executeLaunch(input: ConfirmAndLaunchInput): Promise<HandoffControllerState> {
    const token = ++this.requestToken;
    this.submitting = true;
    this.errorCode = null;
    this.error = null;
    this.emitChange();

    try {
      const result = await this.client.launch(input);
      if (token !== this.requestToken || this.disposed) {
        return this.snapshot;
      }
      this.submitting = false;
      this.applyResult(result);
      this.emitChange();
      return this.snapshot;
    } catch (err) {
      if (token !== this.requestToken || this.disposed) {
        return this.snapshot;
      }
      const sanitized = sanitizeClientError(err);
      this.submitting = false;
      this.errorCode = sanitized.code;
      this.error = sanitized.message;
      this.emitChange();
      return this.snapshot;
    }
  }

  private applyResult(result: AgentHandoffResult): void {
    this.lastResult = result;
    if (isTerminalSuccess(result)) {
      this.open = false;
      this.eventId = null;
      this.preview = null;
      this.shareAttachments = false;
      this.recoveryActions = [];
      this.errorCode = null;
      this.error = null;
      return;
    }

    if ('recoveryActions' in result) {
      this.recoveryActions = [...result.recoveryActions];
    } else {
      this.recoveryActions = [];
    }

    if (result.outcome === 'authorization_denied') {
      this.errorCode = result.code;
      this.error = result.message;
    } else if (result.outcome === 'failed' || result.outcome === 'confirmation_required') {
      this.errorCode = result.outcome;
      this.error = result.message;
    } else if (
      result.outcome === 'uncertain' ||
      result.outcome === 'session_lost' ||
      result.outcome === 'resume_unavailable'
    ) {
      this.errorCode = result.outcome;
      this.error = result.message;
    } else {
      this.errorCode = null;
      this.error = null;
    }
  }

  private buildSnapshot(): HandoffControllerState {
    return Object.freeze({
      open: this.open,
      eventId: this.eventId,
      locale: this.locale,
      loading: this.loading,
      submitting: this.submitting,
      checking: this.checking,
      preview: this.preview,
      shareAttachments: this.shareAttachments,
      lastResult: this.lastResult,
      recoveryActions: Object.freeze([...this.recoveryActions]),
      errorCode: this.errorCode,
      error: this.error,
    });
  }

  private emitChange(): void {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(this.snapshot);
      } catch {
        // Isolate subscriber errors from controller state transitions.
      }
    }
  }
}
