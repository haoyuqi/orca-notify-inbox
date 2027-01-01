import { WorkerLifecycleManager } from "./lifecycle.js";
let nextInstanceId = 1;
let activeManager = null;
let activationQueue = Promise.resolve();
export function getActiveWorkerManager() {
    return activeManager;
}
export async function activateWorker(orca, options = {}) {
    let created;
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
export default async function activate(orca) {
    const handle = await activateWorker(orca);
    return {
        dispose: () => handle.dispose(),
    };
}
