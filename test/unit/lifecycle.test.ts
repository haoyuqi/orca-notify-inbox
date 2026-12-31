import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  STATUS_BAR_ITEM_ID,
  activateWorker,
  diagnoseRuntime,
  getActiveWorkerManager,
  type ManagedListener,
  type OrcaWorkerContext,
} from '../../src/index.ts';

function createMockOrca(overrides: {
  api?: { major: number; minor: number };
  methods?: string[];
  capabilities?: string[];
} = {}) {
  const statusUpdates: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const panelHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let disposedHandlers = 0;

  const methods = new Set(
    overrides.methods ?? [
      'notifications.show',
      'storage.get',
      'storage.set',
      'statusBar.update',
      'workspace.list',
      'project.list',
      'agents.list',
      'agent.launch',
      'agent.resume',
    ],
  );

  const orca: OrcaWorkerContext = {
    api: overrides.api ?? { major: 1, minor: 10 },
    grantedCapabilities: overrides.capabilities ?? ['notifications:show', 'storage:own'],
    host: {
      has: (name) => methods.has(name),
      async call(method, params) {
        if (method === 'statusBar.update' && params) {
          statusUpdates.push(params);
          return { ok: true } as never;
        }
        return { ok: true } as never;
      },
    },
    panels: {
      handle(name, handler) {
        panelHandlers.set(name, handler);
        return {
          dispose() {
            panelHandlers.delete(name);
            disposedHandlers += 1;
          },
        };
      },
    },
    log(msg) {
      logs.push(msg);
    },
  };

  return {
    orca,
    statusUpdates,
    logs,
    panelHandlers,
    getDisposedHandlers: () => disposedHandlers,
  };
}

async function createLoopbackListener(): Promise<ManagedListener & { readonly port: number }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    label: 'http-ingress',
    address: `127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe('runtime diagnostics', () => {
  it('reports unsupported_runtime when Orca host API is missing', () => {
    const diag = diagnoseRuntime(undefined);
    assert.equal(diag.level, 'unsupported');
    assert.equal(diag.code, 'unsupported_runtime');
    assert.ok(diag.missingMethods.includes('notifications.show'));
  });

  it('reports unsupported_api_version when Host API is too old', () => {
    const { orca } = createMockOrca({ api: { major: 1, minor: 1 } });
    const diag = diagnoseRuntime(orca);
    assert.equal(diag.level, 'unsupported');
    assert.equal(diag.code, 'unsupported_api_version');
  });

  it('reports missing_required_methods and missing_required_capabilities clearly', () => {
    const m1 = createMockOrca({ methods: ['storage.get', 'storage.set'] });
    const d1 = diagnoseRuntime(m1.orca);
    assert.equal(d1.level, 'unsupported');
    assert.equal(d1.code, 'missing_required_methods');
    assert.ok(d1.missingMethods.includes('notifications.show'));

    const m2 = createMockOrca({ capabilities: ['storage:own'] });
    const d2 = diagnoseRuntime(m2.orca);
    assert.equal(d2.level, 'unsupported');
    assert.equal(d2.code, 'missing_required_capabilities');
    assert.ok(d2.missingCapabilities.includes('notifications:show'));
  });

  it('reports degraded mode when optional agent/workspace methods are unavailable', () => {
    const { orca } = createMockOrca({
      methods: ['notifications.show', 'storage.get', 'storage.set', 'statusBar.update'],
    });
    const diag = diagnoseRuntime(orca);
    assert.equal(diag.level, 'degraded');
    assert.equal(diag.code, 'degraded_capabilities');
    assert.ok(diag.optionalMissingMethods.includes('agent.launch'));
  });
});

describe('resident worker lifecycle', () => {
  it('starts without opening a panel, updates status bar, and exposes runtime.status', async () => {
    const mock = createMockOrca();
    const handle = await activateWorker(mock.orca, {
      heartbeatIntervalMs: 50,
      createListener: () => createLoopbackListener(),
    });
    try {
      const status = handle.manager.getStatus();
      assert.equal(status.phase, 'running');
      assert.equal(status.resident, true);
      assert.equal(status.listeners.length, 1);
      assert.equal(status.activeTimers, 1);
      assert.equal(status.activeSubscriptions, 3);

      const rpc = mock.panelHandlers.get('runtime.status');
      assert.ok(rpc);
      assert.ok(mock.panelHandlers.has('inbox.open'));
      const rpcStatus = (await rpc(null)) as typeof status;
      assert.equal(rpcStatus.phase, 'running');

      const lastStatusBar = mock.statusUpdates.at(-1);
      assert.equal(lastStatusBar?.id, STATUS_BAR_ITEM_ID);
      assert.equal(lastStatusBar?.tone, 'success');
      assert.equal(lastStatusBar?.text, 'Notify: listening');
    } finally {
      await handle.dispose();
    }
  });

  it('prevents duplicate listeners on repeated activation and releases ports/timers/subscriptions on dispose', async () => {
    const mock = createMockOrca();
    let activePort1 = 0;
    let activePort2 = 0;

    const handle1 = await activateWorker(mock.orca, {
      heartbeatIntervalMs: 100,
      createListener: async () => {
        const l = await createLoopbackListener();
        activePort1 = l.port;
        return l;
      },
    });

    // Re-activating without calling handle1.dispose() simulates hot-reload or repeated enable
    const handle2 = await activateWorker(mock.orca, {
      heartbeatIntervalMs: 100,
      createListener: async () => {
        const l = await createLoopbackListener();
        activePort2 = l.port;
        return l;
      },
    });

    assert.equal(handle1.manager.getStatus().phase, 'disposed');
    assert.equal(handle2.manager.getStatus().phase, 'running');
    assert.equal(getActiveWorkerManager(), handle2.manager);
    assert.notEqual(activePort1, activePort2);

    // Port 1 must already be closed
    await assert.rejects(() => fetch(`http://127.0.0.1:${activePort1}/`));

    // Port 2 must respond
    const res = await fetch(`http://127.0.0.1:${activePort2}/`);
    assert.equal(res.status, 200);

    // Dispose releases port 2, timers, and subscriptions cleanly (and is idempotent)
    await handle2.dispose();
    await handle2.dispose();
    assert.equal(getActiveWorkerManager(), null);
    assert.equal(handle2.manager.getStatus().activeTimers, 0);
    assert.equal(handle2.manager.getStatus().activeSubscriptions, 0);
    assert.equal(mock.panelHandlers.size, 0);
    assert.ok(mock.getDisposedHandlers() >= 4);
    await assert.rejects(() => fetch(`http://127.0.0.1:${activePort2}/`));
  });

  it('surfaces diagnostic status without starting listeners on unsupported runtime', async () => {
    const mock = createMockOrca({
      methods: ['storage.get', 'storage.set', 'statusBar.update'],
    });
    let listenerCreated = false;
    const handle = await activateWorker(mock.orca, {
      heartbeatIntervalMs: 100,
      createListener: () => {
        listenerCreated = true;
        return null;
      },
    });
    try {
      const status = handle.manager.getStatus();
      assert.equal(status.phase, 'unsupported');
      assert.equal(status.resident, false);
      assert.equal(status.diagnostic.code, 'missing_required_methods');
      assert.equal(listenerCreated, false);
      const lastBar = mock.statusUpdates.at(-1);
      assert.equal(lastBar?.tone, 'danger');
      assert.equal(lastBar?.text, 'Notify: unsupported');
    } finally {
      await handle.dispose();
    }
  });
});
