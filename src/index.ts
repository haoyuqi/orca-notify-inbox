export const PLUGIN_METADATA = Object.freeze({
  id: 'notify-inbox',
  name: 'Orca Notify Inbox',
  version: '0.1.0',
});

export function getPluginMetadata(): Readonly<{
  id: string;
  name: string;
  version: string;
}> {
  return PLUGIN_METADATA;
}

export {
  MIN_ORCA_VERSION,
  OPTIONAL_WORKER_METHODS,
  REQUIRED_CAPABILITIES,
  REQUIRED_WORKER_METHODS,
  diagnoseRuntime,
} from './worker/diagnostics.ts';
export {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  STATUS_BAR_ITEM_ID,
  WorkerLifecycleManager,
  type WorkerLifecycleOptions,
} from './worker/lifecycle.ts';
export { activateWorker, default as activate, getActiveWorkerManager } from './worker/main.ts';
export type {
  Disposable,
  LifecyclePhase,
  ManagedListener,
  OrcaHostApiVersion,
  OrcaWorkerContext,
  RuntimeDiagnostic,
  RuntimeStatusSnapshot,
  StatusBarTone,
} from './worker/types.ts';
