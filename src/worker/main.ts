import { WorkerLifecycleManager, type WorkerLifecycleOptions } from './lifecycle.ts';
import type { Disposable, OrcaWorkerContext } from './types.ts';

let nextInstanceId = 1;
let activeManager: WorkerLifecycleManager | null = null;
let activationQueue: Promise<void> = Promise.resolve();

export function getActiveWorkerManager(): WorkerLifecycleManager | null {
  return activeManager;
}

export async function activateWorker(
  orca: OrcaWorkerContext,
  options: WorkerLifecycleOptions = {},
): Promise<Disposable & { readonly manager: WorkerLifecycleManager }> {
  let created!: WorkerLifecycleManager;

  const run = activationQueue.then(async () => {
    if (activeManager) {
      await activeManager.dispose();
      activeManager = null;
    }
    const manager = new WorkerLifecycleManager(orca, nextInstanceId++, options);
    activeManager = manager;
    await manager.start();
    created = manager;
  });

  activationQueue = run.catch(() => undefined);
  await run;

  return {
    manager: created,
    async dispose() {
      const cleanup = activationQueue.then(async () => {
        if (activeManager === created) {
          activeManager = null;
        }
        await created.dispose();
      });
      activationQueue = cleanup.catch(() => undefined);
      await cleanup;
    },
  };
}

export default async function activate(orca: OrcaWorkerContext): Promise<Disposable> {
  const handle = await activateWorker(orca);
  return {
    dispose: () => handle.dispose(),
  };
}
