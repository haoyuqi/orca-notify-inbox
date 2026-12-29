export interface Disposable {
  dispose(): void | Promise<void>;
}

export interface OrcaHostApiVersion {
  readonly major: number;
  readonly minor: number;
}

export type StatusBarTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export interface StatusBarUpdateParams {
  id: string;
  text?: string;
  icon?: string;
  tone?: StatusBarTone;
  tooltip?: string;
  visible?: boolean;
}

export interface OrcaWorkerHost {
  has(method: string): boolean;
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export interface OrcaWorkerPanels {
  handle(
    name: string,
    handler: (input: unknown) => unknown | Promise<unknown>,
  ): Disposable;
}

export interface OrcaWorkerEvents {
  on(
    event: string,
    handler: (payload: unknown) => void | Promise<void>,
  ): Disposable;
}

export interface OrcaWorkerContext {
  readonly api?: OrcaHostApiVersion;
  readonly grantedCapabilities?: readonly string[];
  readonly host?: OrcaWorkerHost;
  readonly panels?: OrcaWorkerPanels;
  readonly events?: OrcaWorkerEvents;
  log?(message: string): void;
}

export type RuntimeSupportLevel = 'supported' | 'degraded' | 'unsupported';

export interface RuntimeDiagnostic {
  readonly level: RuntimeSupportLevel;
  readonly code:
    | 'ok'
    | 'unsupported_runtime'
    | 'unsupported_api_version'
    | 'missing_required_methods'
    | 'missing_required_capabilities'
    | 'degraded_capabilities';
  readonly message: string;
  readonly minOrcaVersion: string;
  readonly hostApiVersion: OrcaHostApiVersion | null;
  readonly missingMethods: readonly string[];
  readonly missingCapabilities: readonly string[];
  readonly optionalMissingMethods: readonly string[];
}

export interface ManagedListener {
  readonly label: string;
  readonly address: string | null;
  close(): void | Promise<void>;
}

export type LifecyclePhase = 'idle' | 'starting' | 'running' | 'degraded' | 'unsupported' | 'disposed';

export interface RuntimeStatusSnapshot {
  readonly phase: LifecyclePhase;
  readonly resident: boolean;
  readonly instanceId: number;
  readonly startedAt: string | null;
  readonly listeners: readonly { readonly label: string; readonly address: string | null }[];
  readonly activeTimers: number;
  readonly activeSubscriptions: number;
  readonly diagnostic: RuntimeDiagnostic;
}
