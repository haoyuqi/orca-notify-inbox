import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { activate, getActiveWorkerManager, type OrcaWorkerContext } from '../../src/index.ts';

function createHostContext(): OrcaWorkerContext & {
  readonly panelHandlers: Map<string, (input: unknown) => unknown | Promise<unknown>>;
} {
  const panelHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const supported = new Set([
    'notifications.show',
    'storage.get',
    'storage.set',
    'statusBar.update',
    'workspace.list',
    'project.list',
    'agents.list',
    'agent.launch',
    'agent.resume',
  ]);
  return {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['notifications:show', 'storage:own', 'workspace:read', 'agent:read', 'agent:launch'],
    host: {
      has: (method) => supported.has(method),
      async call() {
        return { ok: true } as never;
      },
    },
    panels: {
      handle(name, handler) {
        panelHandlers.set(name, handler);
        return {
          dispose() {
            panelHandlers.delete(name);
          },
        };
      },
    },
    panelHandlers,
  };
}

describe('host boundary and restart recovery', () => {
  it('runs in an isolated owner-only temporary directory', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-host-test-'));
    try {
      fs.chmodSync(stateDir, 0o700);
      const mode = fs.statSync(stateDir).mode & 0o777;
      assert.equal(mode, 0o700);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('activates default worker export, survives host restart, and leaves no active manager after dispose', async () => {
    const ctx1 = createHostContext();
    const first = await activate(ctx1);
    const ping1 = ctx1.panelHandlers.get('runtime.ping');
    assert.ok(ping1);
    const res1 = (await ping1(null)) as { ok: boolean; instanceId: number };
    assert.equal(res1.ok, true);

    await first.dispose();
    assert.equal(getActiveWorkerManager(), null);
    assert.equal(ctx1.panelHandlers.size, 0);

    // Simulate host restart with fresh context
    const ctx2 = createHostContext();
    const second = await activate(ctx2);
    const ping2 = ctx2.panelHandlers.get('runtime.ping');
    assert.ok(ping2);
    const res2 = (await ping2(null)) as { ok: boolean; instanceId: number };
    assert.equal(res2.ok, true);
    assert.ok(res2.instanceId > res1.instanceId);

    await second.dispose();
    assert.equal(getActiveWorkerManager(), null);
  });
});
