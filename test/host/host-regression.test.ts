import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  AttachmentPreviewController,
  AttachmentPreviewService,
  AttachmentStore,
  CallerAuthenticator,
  EventStore,
  InboxAccessGuard,
  InboxRealtimeHub,
  InboxService,
  RateLimiter,
  SubmissionService,
  SubmitHttpServer,
  activateWorker,
  createOrcaDeliveryAdapter,
  deriveCallerOwnerId,
  diagnoseRuntime,
  getActiveWorkerManager,
  hashSubmissionToken,
  resolveCallerPolicy,
  type AuthenticatedCaller,
  type InboxAccessContext,
  type InboxDelta,
  type ManagedListener,
  type NotifyConfig,
  type OrcaWorkerContext,
} from '../../src/index.ts';

const tempDirs: string[] = [];

function createTempDir(prefix = 'oni-host-reg-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (let i = 0; i < body.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ body[i]!) & 0xff]! ^ (crc >>> 8);
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function makeSyntheticPng(width = 2, height = 2): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4), 0);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

interface StatusBarCall {
  readonly id: string;
  readonly text: string;
  readonly tone: string;
  readonly tooltip: string;
}

function createMockHostContext(options: {
  readonly api?: { major: number; minor: number };
  readonly methods?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly onCall?: (method: string, params: unknown) => unknown | Promise<unknown>;
} = {}): OrcaWorkerContext & {
  readonly panelHandlers: Map<string, (input: unknown) => unknown | Promise<unknown>>;
  readonly statusBarCalls: StatusBarCall[];
  readonly logs: string[];
} {
  const panelHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const statusBarCalls: StatusBarCall[] = [];
  const logs: string[] = [];
  const methods = new Set(
    options.methods ?? [
      'notifications.show',
      'storage.get',
      'storage.set',
      'statusBar.update',
      'workspace.list',
      'project.list',
      'agents.list',
      'agent.launch',
      'agent.resume',
      'panel.open',
    ],
  );
  return {
    api: options.api ?? { major: 1, minor: 10 },
    grantedCapabilities: options.capabilities ?? [
      'notifications:show',
      'storage:own',
      'workspace:read',
      'agent:read',
      'agent:launch',
    ],
    host: {
      has: (method) => methods.has(method),
      async call<T = unknown>(method: string, params?: unknown): Promise<T> {
        if (method === 'statusBar.update') {
          statusBarCalls.push(params as StatusBarCall);
        }
        if (options.onCall) {
          return (await options.onCall(method, params)) as T;
        }
        return { ok: true, delivered: true } as T;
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
    log(message) {
      logs.push(message);
    },
    panelHandlers,
    statusBarCalls,
    logs,
  };
}

function makeCaller(callerId = 'host-bot'): AuthenticatedCaller {
  const keyId = 'hkey01';
  const token = `pn_${keyId}.${'h'.repeat(32)}`;
  const tokenHash = hashSubmissionToken(token);
  return {
    callerId,
    keyId,
    ownerId: deriveCallerOwnerId(callerId, { id: keyId, tokenHash }),
    policy: resolveCallerPolicy(callerId, {
      allowAttachments: true,
      allowedAttachmentTypes: ['image/png'],
    }),
    maxBodyBytes: 12 * 1024 * 1024,
  };
}

afterEach(async () => {
  const active = getActiveWorkerManager();
  if (active) {
    await active.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('host lifecycle, install, disable, re-enable, and restart', () => {
  it('completes clean activate -> idle -> disable -> re-enable -> restart with zero duplicate workers or listeners', async () => {
    let openListeners = 0;
    let totalListenersCreated = 0;

    const createManagedListener = (): ManagedListener => {
      openListeners += 1;
      totalListenersCreated += 1;
      let closed = false;
      const id = totalListenersCreated;
      return {
        label: `http-submit-${id}`,
        address: '127.0.0.1:0',
        async close() {
          if (!closed) {
            closed = true;
            openListeners -= 1;
          }
        },
      };
    };

    // 1. Clean install / activate
    const ctx1 = createMockHostContext();
    const handle1 = await activateWorker(ctx1, {
      heartbeatIntervalMs: 0,
      createListener: createManagedListener,
    });
    const status1 = handle1.manager.getStatus();
    assert.equal(status1.phase, 'running');
    assert.equal(status1.resident, true);
    assert.equal(status1.listeners.length, 1);
    assert.equal(openListeners, 1);
    assert.ok(ctx1.panelHandlers.has('runtime.status'));
    assert.ok(ctx1.panelHandlers.has('inbox.open'));

    // 2. Idle check via runtime.ping
    const ping1 = await ctx1.panelHandlers.get('runtime.ping')!(null) as {
      ok: boolean;
      phase: string;
      instanceId: number;
    };
    assert.equal(ping1.ok, true);
    assert.equal(ping1.phase, 'running');

    // 3. Disable (idempotent dispose)
    await handle1.dispose();
    await handle1.dispose();
    assert.equal(getActiveWorkerManager(), null);
    assert.equal(openListeners, 0);
    assert.equal(ctx1.panelHandlers.size, 0);

    // 4. Re-enable without disposing prior before hot-reload
    const ctx2 = createMockHostContext();
    const handle2 = await activateWorker(ctx2, {
      heartbeatIntervalMs: 0,
      createListener: createManagedListener,
    });
    assert.equal(openListeners, 1);
    assert.ok(handle2.manager.getStatus().instanceId > status1.instanceId);

    // 5. Simulate restart / hot-reload while previous instance is still active
    const ctx3 = createMockHostContext();
    const handle3 = await activateWorker(ctx3, {
      heartbeatIntervalMs: 0,
      createListener: createManagedListener,
    });
    assert.equal(openListeners, 1);
    assert.equal(ctx2.panelHandlers.size, 0);
    assert.equal(handle2.manager.getStatus().phase, 'disposed');
    assert.equal(handle3.manager.getStatus().phase, 'running');
    assert.equal(getActiveWorkerManager(), handle3.manager);

    await handle3.dispose();
    assert.equal(openListeners, 0);
    assert.equal(ctx3.panelHandlers.size, 0);
    assert.equal(getActiveWorkerManager(), null);
  });
});

describe('unsupported and degraded host runtimes', () => {
  it('fails closed on standalone orcad runtime without starting listeners and keeps status bar sanitized', async () => {
    let listenerStarted = false;
    const orcadCtx = createMockHostContext({
      api: { major: 1, minor: 10 },
      methods: ['storage.get', 'storage.set', 'statusBar.update'],
      capabilities: ['storage:own'],
    });

    const diag = diagnoseRuntime(orcadCtx);
    assert.equal(diag.level, 'unsupported');
    assert.equal(diag.code, 'missing_required_methods');
    assert.ok(diag.missingMethods.includes('notifications.show'));

    const handle = await activateWorker(orcadCtx, {
      heartbeatIntervalMs: 0,
      createListener: () => {
        listenerStarted = true;
        return { label: 'should-not-start', address: '127.0.0.1:0', close: () => undefined };
      },
    });

    const status = handle.manager.getStatus();
    assert.equal(status.phase, 'unsupported');
    assert.equal(status.resident, false);
    assert.equal(status.listeners.length, 0);
    assert.equal(listenerStarted, false);

    // Status bar text must be sanitized and short
    const lastBar = orcadCtx.statusBarCalls.at(-1);
    assert.ok(lastBar);
    assert.equal(lastBar.tone, 'danger');
    assert.equal(lastBar.text, 'Notify: unsupported');
    assert.ok(!lastBar.tooltip.includes('/srv/'));
    assert.ok(!lastBar.tooltip.includes('pn_'));

    await handle.dispose();
  });

  it('fails closed on unsupported Host API version and missing capabilities', async () => {
    const oldApiCtx = createMockHostContext({ api: { major: 1, minor: 1 } });
    assert.equal(diagnoseRuntime(oldApiCtx).code, 'unsupported_api_version');

    const missingCapCtx = createMockHostContext({
      capabilities: ['storage:own'],
    });
    assert.equal(diagnoseRuntime(missingCapCtx).code, 'missing_required_capabilities');

    const handle = await activateWorker(missingCapCtx, {
      heartbeatIntervalMs: 0,
      createListener: () => {
        throw new Error('Listener must not start on unsupported capability check');
      },
    });
    assert.equal(handle.manager.getStatus().phase, 'unsupported');
    await handle.dispose();
  });

  it('surfaces degraded diagnostics when optional Agent methods are missing while staying resident', async () => {
    const degradedCtx = createMockHostContext({
      methods: ['notifications.show', 'storage.get', 'storage.set', 'statusBar.update'],
      capabilities: ['notifications:show', 'storage:own'],
    });

    const handle = await activateWorker(degradedCtx, {
      heartbeatIntervalMs: 0,
    });
    const status = handle.manager.getStatus();
    assert.equal(status.phase, 'degraded');
    assert.equal(status.resident, true);
    assert.equal(status.diagnostic.code, 'degraded_capabilities');
    assert.ok(status.diagnostic.optionalMissingMethods.includes('agent.launch'));

    const lastBar = degradedCtx.statusBarCalls.at(-1);
    assert.ok(lastBar);
    assert.equal(lastBar.tone, 'warning');
    assert.match(lastBar.text, /^Notify:/);

    await handle.dispose();
  });
});

describe('host failure recovery (EADDRINUSE and notifications.show failures)', () => {
  it('propagates EADDRINUSE cleanly when port is occupied and succeeds once released', async () => {
    const blocker = net.createServer();
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', () => {
        const addr = blocker.address();
        assert.ok(addr && typeof addr !== 'string');
        resolve(addr.port);
      });
    });

    const token = `pn_portkey.${'p'.repeat(32)}`;
    const config: NotifyConfig = {
      schemaVersion: 2,
      listen: { host: '127.0.0.1', port: occupiedPort, family: 4 },
      retentionDays: 30,
      callers: {
        'port-bot': {
          schemaVersion: 2,
          enabled: true,
          keys: [{ id: 'portkey', tokenHash: hashSubmissionToken(token) }],
        },
      },
    };
    const auth = new CallerAuthenticator(config);
    const server1 = new SubmitHttpServer({
      host: '127.0.0.1',
      port: occupiedPort,
      authenticator: auth,
      onSubmit: () => ({ status: 201, body: { ok: true } }),
      onGetStatus: () => ({ status: 404, body: { error: 'not_found' } }),
    });

    await assert.rejects(
      () => server1.listen(),
      (err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
    );
    assert.equal(server1.getAddress(), undefined);

    await new Promise<void>((resolve) => blocker.close(() => resolve()));

    const server2 = new SubmitHttpServer({
      host: '127.0.0.1',
      port: occupiedPort,
      authenticator: auth,
      onSubmit: () => ({ status: 201, body: { ok: true } }),
      onGetStatus: () => ({ status: 404, body: { error: 'not_found' } }),
    });
    const addr = await server2.listen();
    assert.equal(addr.port, occupiedPort);
    await server2.close();
  });

  it('recovers cleanly across notifications.show timeout, rate_limited, and failed outcomes', async () => {
    const stateDir = createTempDir('oni-host-delivery-');
    const store = new EventStore(stateDir);
    try {
      let mode: 'timeout' | 'rate_limited' | 'failed' | 'ok' = 'timeout';
      const outcomes: string[] = [];

      const ctx = createMockHostContext({
        async onCall(method) {
          if (method !== 'notifications.show') {
            return { ok: true };
          }
          if (mode === 'timeout') {
            return await new Promise(() => {
              // Intentionally hang until adapter timeout wins.
            });
          }
          if (mode === 'rate_limited') {
            const err = Object.assign(new Error('Too many pushes'), {
              code: 'rate_limited',
              status: 429,
              retryAfterSeconds: 7,
            });
            throw err;
          }
          if (mode === 'failed') {
            throw new Error('Internal host IPC transport failure');
          }
          return { delivered: false };
        },
      });

      const deliver = createOrcaDeliveryAdapter(ctx, {
        timeoutMs: 40,
        onDeliveryOutcome: (_id, outcome) => {
          outcomes.push(outcome.outcome);
        },
      });

      const service = new SubmissionService({
        eventStore: store,
        rateLimiter: new RateLimiter({
          globalCapacity: 20,
          callerCapacity: 20,
        }),
        deliver,
      });

      const caller = makeCaller('recovery-bot');

      // 1. Timeout -> 503 delivery_failed, explicit-key event remains retryable
      const resTimeout = await service.submitNotification(caller, {
        title: 'Retryable event',
        body: 'Initial attempt times out',
        eventKey: 'host-rec-1',
      });
      assert.equal(resTimeout.status, 503);
      assert.equal((resTimeout.body as { error: string }).error, 'delivery_failed');

      // 2. Host rate_limited -> 429 rate_limited with Retry-After, one-shot cleaned up
      mode = 'rate_limited';
      const resRateLimited = await service.submitNotification(caller, {
        title: 'One-shot rate limited',
        body: 'Should not linger in failed store',
      });
      assert.equal(resRateLimited.status, 429);
      assert.equal(resRateLimited.headers?.['Retry-After'], '7');
      assert.equal(store.getFailedBacklogCounts(caller.ownerId).oneShotCaller, 0);

      // 3. Host transport failure -> 503 delivery_failed
      mode = 'failed';
      const resFailed = await service.submitNotification(caller, {
        title: 'Retryable event',
        body: 'Second attempt fails',
        eventKey: 'host-rec-1',
      });
      assert.equal(resFailed.status, 503);

      // 4. Host recovers (headless { delivered: false } still counts as hostAccepted=true)
      mode = 'ok';
      const resRecovered = await service.submitNotification(caller, {
        title: 'Retryable event',
        body: 'Third attempt succeeds',
        eventKey: 'host-rec-1',
      });
      assert.equal(resRecovered.status, 200);
      assert.equal((resRecovered.body as { status: string }).status, 'accepted');
      assert.deepEqual(outcomes, ['failed', 'rate_limited', 'failed', 'sent']);
    } finally {
      store.close();
    }
  });
});

describe('host-switch and device revocation invalidation', () => {
  it('invalidates active realtime subscriptions and attachment preview caches on revocation and host switch', async () => {
    const stateDir = createTempDir('oni-host-revoke-');
    const store = new EventStore(stateDir);
    const attachmentStore = new AttachmentStore(stateDir);
    const guard = new InboxAccessGuard({
      hostId: 'host-primary',
      pairedDeviceIds: ['device-mac', 'device-phone'],
    });
    const hub = new InboxRealtimeHub({
      accessGuard: guard,
      getStats: () => store.getInboxStats(),
    });
    const inboxService = new InboxService({
      eventStore: store,
      accessGuard: guard,
      realtimeHub: hub,
    });
    const previewService = new AttachmentPreviewService({
      eventStore: store,
      attachmentStore,
      accessGuard: guard,
    });

    const macCtx: InboxAccessContext = {
      authKind: 'orca_device',
      hostId: 'host-primary',
      deviceId: 'device-mac',
      sessionId: 'sess-mac',
      pluginId: 'notify-inbox',
      panelId: 'inbox',
    };
    const phoneCtx: InboxAccessContext = {
      authKind: 'orca_device',
      hostId: 'host-primary',
      deviceId: 'device-phone',
      sessionId: 'sess-phone',
      pluginId: 'notify-inbox',
      panelId: 'inbox',
    };

    try {
      const pngBytes = makeSyntheticPng(4, 4);
      const eventId = '11111111-1111-4111-8111-111111111111';
      const attMeta = attachmentStore.writeEventAttachments(eventId, [
        {
          id: '22222222-2222-4222-8222-222222222222',
          displayFilename: 'chart.png',
          mimeType: 'image/png',
          bytes: pngBytes,
          sizeBytes: pngBytes.byteLength,
          width: 4,
          height: 4,
          sha256: createHash('sha256').update(pngBytes).digest('hex'),
        },
      ]);
      const created = store.createEvent({
        id: eventId,
        ownerId: 'owner-host-test',
        idempotencyKey: 'key-att-1',
        source: 'ci',
        severity: 'info',
        title: 'Build chart ready',
        body: 'See attached chart.',
        attachments: attMeta,
        createdAt: '2026-06-01T12:00:00.000Z',
      });
      store.markAccepted(created.event.id, '2026-06-01T12:00:01.000Z');

      const macDeltas: InboxDelta[] = [];
      const phoneDeltas: InboxDelta[] = [];
      const subMac = hub.subscribe(macCtx, (d) => {
        macDeltas.push(d);
      });
      const subPhone = hub.subscribe(phoneCtx, (d) => {
        phoneDeltas.push(d);
      });

      const previewController = new AttachmentPreviewController({
        activeHostId: 'host-primary',
        client: {
          getImagePreview: (eid, aid) => previewService.getImagePreview(phoneCtx, eid, aid),
          getPdfPagePreview: (eid, aid, page) =>
            previewService.getPdfPagePreview(phoneCtx, eid, aid, page),
        },
      });
      const detail = inboxService.getDetail(phoneCtx, eventId);
      previewController.openEvent(eventId, detail.attachments);
      await previewController.loadImage(detail.attachments[0]!.id);
      assert.equal(previewController.getState().cacheStats.entryCount, 1);

      // Revoke phone device: server revokes subscription and rejects further preview/read calls
      guard.revokeDevice('device-phone');
      const revokedCount = hub.revokeDeviceSubscriptions('device-phone');
      assert.equal(revokedCount, 1);

      // Emit a read-state change from Mac: only Mac receives it, revoked phone does not
      inboxService.markRead(macCtx, eventId);
      assert.ok(macDeltas.length > 0);
      assert.equal(phoneDeltas.length, 0);

      // Revoked phone attempting a fresh preview gets 403 revoked_device and clears cache
      previewController.handleAccessRevoked();
      assert.equal(previewController.getState().cacheStats.entryCount, 0);
      assert.throws(
        () => previewService.getImagePreview(phoneCtx, eventId, detail.attachments[0]!.id),
        (err: { code?: string; status?: number }) =>
          err.code === 'revoked_device' && err.status === 403,
      );

      // Host switch on Mac preview controller also wipes cached previews immediately
      const macPreviewController = new AttachmentPreviewController({
        activeHostId: 'host-primary',
        client: {
          getImagePreview: (eid, aid) => previewService.getImagePreview(macCtx, eid, aid),
          getPdfPagePreview: (eid, aid, page) =>
            previewService.getPdfPagePreview(macCtx, eid, aid, page),
        },
      });
      macPreviewController.openEvent(eventId, detail.attachments);
      await macPreviewController.loadImage(detail.attachments[0]!.id);
      assert.equal(macPreviewController.getState().cacheStats.entryCount, 1);

      macPreviewController.setActiveHost('host-secondary');
      assert.equal(macPreviewController.getState().activeHostId, 'host-secondary');
      assert.equal(macPreviewController.getState().cacheStats.entryCount, 0);

      subMac.dispose();
      subPhone.dispose();
      previewController.dispose();
      macPreviewController.dispose();
    } finally {
      previewService.dispose();
      hub.dispose();
      store.close();
    }
  });
});
