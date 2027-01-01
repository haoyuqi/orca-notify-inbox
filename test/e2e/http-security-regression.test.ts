import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  AttachmentStore,
  CallerAuthenticator,
  EventStore,
  IngressLimiter,
  MappingCompileError,
  MappingInputError,
  RateLimiter,
  SubmissionService,
  SubmitHttpServer,
  compileCallerMapping,
  executeCompiledMapping,
  hashSubmissionToken,
  loadConfig,
  sweepExpiredEvents,
  type CompiledCallerMapping,
  type DeliveryResult,
  type NotifyConfig,
  type StoredEvent,
} from '../../src/index.ts';

const tempDirs: string[] = [];
const openClosers: Array<() => Promise<void> | void> = [];

function createTempDir(prefix = 'oni-e2e-http-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function writeSecureJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(filePath), 0o700);
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function listFilesRecursive(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = fs.lstatSync(full);
    if (st.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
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

function makeSyntheticPng(width = 4, height = 4): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(Math.min(height, 8) * (1 + Math.min(width, 8) * 4), 0);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

interface PdfObjectSpec {
  readonly num: number;
  readonly body: string;
  readonly stream?: Buffer;
}

function buildPdf(objects: readonly PdfObjectSpec[], trailerExtra = ''): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\x80\x81\x82\x83\n', 'latin1')];
  let offset = chunks[0]!.length;
  const maxObjNum = objects.reduce((m, o) => Math.max(m, o.num), 0);
  const offsets = new Array<number>(maxObjNum + 1).fill(0);

  for (const obj of objects) {
    offsets[obj.num] = offset;
    const head = Buffer.from(`${obj.num} 0 obj\n${obj.body}`, 'latin1');
    chunks.push(head);
    offset += head.length;
    if (obj.stream) {
      const sStart = Buffer.from('\nstream\n', 'latin1');
      const sEnd = Buffer.from('\nendstream\nendobj\n', 'latin1');
      chunks.push(sStart, obj.stream, sEnd);
      offset += sStart.length + obj.stream.length + sEnd.length;
    } else {
      const end = Buffer.from('\nendobj\n', 'latin1');
      chunks.push(end);
      offset += end.length;
    }
  }

  const xrefOffset = offset;
  const xrefLines = [`xref\n0 ${maxObjNum + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= maxObjNum; i += 1) {
    const off = String(offsets[i] ?? 0).padStart(10, '0');
    xrefLines.push(`${off} ${offsets[i] ? '00000 n' : '65535 f'} \n`);
  }
  chunks.push(Buffer.from(xrefLines.join(''), 'latin1'));
  chunks.push(
    Buffer.from(
      `trailer\n<< /Size ${maxObjNum + 1} /Root 1 0 R${trailerExtra ? ` ${trailerExtra}` : ''} >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(chunks);
}

function makeSimplePdf(extraRootEntry = '', extraStream?: Buffer, extraDict = ''): Buffer {
  const contentStream = extraStream ?? Buffer.from('BT /F1 12 Tf 10 10 Td (Hello PDF) Tj ET', 'latin1');
  const streamDict = extraDict || `<< /Length ${contentStream.length} >>`;
  return buildPdf([
    { num: 1, body: `<< /Type /Catalog /Pages 2 0 R${extraRootEntry ? ` ${extraRootEntry}` : ''} >>` },
    { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
    { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>' },
    { num: 4, body: streamDict, stream: contentStream },
  ]);
}

interface HttpResponseResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawBody: string;
  readonly json: unknown;
}

async function httpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string | Buffer;
}): Promise<HttpResponseResult> {
  return await new Promise<HttpResponseResult>((resolve, reject) => {
    const bodyBuf =
      options.body === undefined
        ? undefined
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, 'utf8');
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (bodyBuf !== undefined && !('Content-Length' in headers) && !('Transfer-Encoding' in headers)) {
      headers['Content-Length'] = String(bodyBuf.byteLength);
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let json: unknown = null;
          try {
            json = rawBody.length > 0 ? JSON.parse(rawBody) : null;
          } catch {
            json = null;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            rawBody,
            json,
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf !== undefined) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

async function sendRawHttp(port: number, rawRequest: string): Promise<{ status: number; raw: string }> {
  return await new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (c: Buffer) => chunks.push(c));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const match = /^HTTP\/1\.\d (\d{3})/.exec(raw);
      resolve({ status: match ? Number(match[1]) : 0, raw });
    });
    socket.on('error', reject);
  });
}

interface TestStack {
  readonly stateDir: string;
  readonly port: number;
  readonly server: SubmitHttpServer;
  readonly store: EventStore;
  readonly attachmentStore: AttachmentStore;
  readonly rateLimiter: RateLimiter;
  readonly ingressLimiter: IngressLimiter;
  readonly service: SubmissionService;
  readonly deliveredEvents: StoredEvent[];
  reloadConfig(): NotifyConfig;
  setDeliveryBehavior(fn: (event: StoredEvent) => Promise<DeliveryResult> | DeliveryResult): void;
  close(): Promise<void>;
}

async function startHttpStack(options: {
  readonly stateDir: string;
  readonly globalCapacity?: number;
  readonly callerCapacity?: number;
  readonly maxAuthFailuresPerMinute?: number;
}): Promise<TestStack> {
  let loaded = loadConfig(options.stateDir);
  let activeConfig = loaded.config;
  const compiledMappings = new Map<string, CompiledCallerMapping>();

  const compileAllMappings = (cfg: NotifyConfig) => {
    compiledMappings.clear();
    for (const [callerId, callerCfg] of Object.entries(cfg.callers)) {
      if (callerCfg.mapping) {
        compiledMappings.set(callerId, compileCallerMapping(callerCfg.mapping));
      }
    }
  };
  compileAllMappings(activeConfig);

  const authenticator = new CallerAuthenticator(activeConfig);
  const store = new EventStore(options.stateDir);
  const attachmentStore = new AttachmentStore(options.stateDir);
  const rateLimiter = new RateLimiter({
    globalCapacity: options.globalCapacity ?? 50,
    callerCapacity: options.callerCapacity ?? 50,
  });
  const ingressLimiter = new IngressLimiter({
    maxAuthFailuresPerMinute: options.maxAuthFailuresPerMinute ?? 20,
  });

  const deliveredEvents: StoredEvent[] = [];
  let deliverFn: (event: StoredEvent) => Promise<DeliveryResult> | DeliveryResult = (event) => {
    deliveredEvents.push(event);
    return { outcome: 'sent', hostAccepted: true, desktopDisplayed: true, mobileReceipt: 'unconfirmed' };
  };

  const service = new SubmissionService({
    eventStore: store,
    attachmentStore,
    rateLimiter,
    getConfig: () => activeConfig,
    deliver: (event) => deliverFn(event),
  });

  const server = new SubmitHttpServer({
    host: '127.0.0.1',
    port: 0,
    authenticator,
    limiter: ingressLimiter,
    onSubmit: async (caller, body) => {
      const mapping = compiledMappings.get(caller.callerId);
      if (mapping) {
        try {
          const mappedWire = executeCompiledMapping(mapping, body);
          return await service.submitNotification(caller, mappedWire);
        } catch (err) {
          if (err instanceof MappingInputError) {
            return { status: 400, body: { error: err.code, code: err.code } };
          }
          throw err;
        }
      }
      return await service.submitNotification(caller, body);
    },
    onGetStatus: (caller, eventId) => service.getNotificationStatus(caller, eventId),
  });

  const addr = await server.listen();

  const stack: TestStack = {
    stateDir: options.stateDir,
    port: addr.port,
    server,
    store,
    attachmentStore,
    rateLimiter,
    ingressLimiter,
    service,
    deliveredEvents,
    reloadConfig() {
      loaded = loadConfig(options.stateDir);
      activeConfig = loaded.config;
      compileAllMappings(activeConfig);
      server.setAuthenticator(new CallerAuthenticator(activeConfig));
      return activeConfig;
    },
    setDeliveryBehavior(fn) {
      deliverFn = fn;
    },
    async close() {
      await server.close();
      store.close();
    },
  };

  openClosers.push(() => stack.close());
  return stack;
}

afterEach(async () => {
  while (openClosers.length > 0) {
    const close = openClosers.pop()!;
    try {
      await close();
    } catch {
      // Already closed in test
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('HTTP black-box dual-caller isolation, rotation, revocation, and policy enforcement', () => {
  it('enforces dual-caller isolation, mapped webhook submission, concurrent idempotency, key rotation/revocation, and privilege escalation checks', async () => {
    const stateDir = createTempDir('oni-e2e-dual-');
    const tokenA1 = `pn_akey01.${'a'.repeat(32)}`;
    const tokenA2 = `pn_akey02.${'b'.repeat(32)}`;
    const tokenB1 = `pn_bkey01.${'c'.repeat(32)}`;

    writeSecureJson(path.join(stateDir, 'config.json'), {
      schemaVersion: 2,
      listen: { host: '127.0.0.1', port: 6766 },
      retentionDays: 30,
    });
    writeSecureJson(path.join(stateDir, 'callers/caller-a.json'), {
      schemaVersion: 2,
      enabled: true,
      keys: [
        { id: 'akey01', tokenHash: hashSubmissionToken(tokenA1) },
        { id: 'akey02', tokenHash: hashSubmissionToken(tokenA2) },
      ],
      policy: {
        allowedSources: ['ci', 'deploy'],
        maxSeverity: 'warning',
        allowSilentCritical: false,
        allowAttachments: true,
        allowedAttachmentTypes: ['image/png', 'application/pdf'],
      },
    });
    writeSecureJson(path.join(stateDir, 'callers/caller-b.json'), {
      schemaVersion: 2,
      enabled: true,
      keys: [{ id: 'bkey01', tokenHash: hashSubmissionToken(tokenB1) }],
      defaults: { source: 'webhook-b', severity: 'info' },
      mapping: {
        title: { template: 'Alert: {{alert.name}}', truncate: true, maxLength: 160 },
        body: { path: 'alert.detail', truncate: true, maxLength: 4096 },
        eventKey: { path: 'alert.id' },
        severity: {
          path: 'alert.level',
          valueMap: { warn: 'warning', err: 'error' },
          default: 'info',
        },
      },
      policy: {
        allowedSources: ['webhook-b'],
        maxSeverity: 'error',
      },
    });

    const stack = await startHttpStack({ stateDir });

    // 1. Standard submission from caller-a (201) + security headers
    const submitA = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: {
        Authorization: `Bearer ${tokenA1}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        title: 'Build completed',
        body: 'All unit checks succeeded.',
        source: 'ci',
        severity: 'warning',
        eventKey: 'evt-shared-01',
      }),
    });
    assert.equal(submitA.status, 201);
    assert.equal(submitA.headers['x-content-type-options'], 'nosniff');
    assert.equal(submitA.headers['cache-control'], 'no-store');
    const bodyA = submitA.json as { id: string; status: string; title?: unknown; body?: unknown };
    assert.equal(bodyA.status, 'accepted');
    assert.equal(bodyA.title, undefined);
    assert.equal(bodyA.body, undefined);

    // 2. Mapped webhook submission from caller-b (201)
    const submitB = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: {
        Authorization: `Bearer ${tokenB1}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        alert: {
          id: 'evt-shared-01',
          name: 'Disk usage',
          detail: 'Volume reached 85% utilization.',
          level: 'warn',
        },
      }),
    });
    assert.equal(submitB.status, 201);
    const bodyB = submitB.json as { id: string; status: string };
    assert.notEqual(bodyB.id, bodyA.id);

    // 3. Cross-caller GET /v1/notifications/<uuid> returns uniform 404
    const crossRead = await httpRequest({
      port: stack.port,
      method: 'GET',
      path: `/v1/notifications/${bodyA.id}`,
      headers: { Authorization: `Bearer ${tokenB1}` },
    });
    assert.equal(crossRead.status, 404);
    assert.deepEqual(crossRead.json, { error: 'not_found' });

    // Owner GET returns allowlisted status DTO only
    const ownerRead = await httpRequest({
      port: stack.port,
      method: 'GET',
      path: `/v1/notifications/${bodyA.id}`,
      headers: { Authorization: `Bearer ${tokenA1}` },
    });
    assert.equal(ownerRead.status, 200);
    const statusDto = ownerRead.json as Record<string, unknown>;
    assert.deepEqual(Object.keys(statusDto).sort(), [
      'acceptedAt',
      'id',
      'openedAt',
      'rateLimit',
      'status',
    ]);

    // 4. Concurrent replay with same eventKey executes host delivery only once
    let delayedDeliverCalls = 0;
    stack.setDeliveryBehavior(async (event) => {
      delayedDeliverCalls += 1;
      await new Promise((r) => setTimeout(r, 35));
      stack.deliveredEvents.push(event);
      return { outcome: 'sent', hostAccepted: true, desktopDisplayed: true, mobileReceipt: 'unconfirmed' };
    });

    const concurrentPayload = JSON.stringify({
      title: 'Concurrent deploy',
      body: 'Deploy job started.',
      source: 'deploy',
      severity: 'info',
      eventKey: 'evt-concurrent-1',
    });
    const [c1, c2, c3] = await Promise.all([
      httpRequest({
        port: stack.port,
        method: 'POST',
        path: '/v1/notifications',
        headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
        body: concurrentPayload,
      }),
      httpRequest({
        port: stack.port,
        method: 'POST',
        path: '/v1/notifications',
        headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
        body: concurrentPayload,
      }),
      httpRequest({
        port: stack.port,
        method: 'POST',
        path: '/v1/notifications',
        headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
        body: concurrentPayload,
      }),
    ]);
    assert.equal(delayedDeliverCalls, 1);
    assert.equal((c1.json as { id: string }).id, (c2.json as { id: string }).id);
    assert.equal((c2.json as { id: string }).id, (c3.json as { id: string }).id);

    // Subsequent replay returns 200 without another delivery
    const replayAfter = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
      body: concurrentPayload,
    });
    assert.equal(replayAfter.status, 200);
    assert.equal(delayedDeliverCalls, 1);

    // 5. Privilege escalation rejections
    // Forged callerId/ownerId -> 400 invalid_event
    const forgedIdentity = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callerId: 'caller-b',
        ownerId: 'forged-owner',
        title: 'Spoof attempt',
        body: 'Should be rejected.',
      }),
    });
    assert.equal(forgedIdentity.status, 400);

    // Disallowed source -> 403
    const badSource = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Bad source', body: 'Blocked', source: 'prod-admin' }),
    });
    assert.equal(badSource.status, 403);

    // Disallowed severity (> warning) -> 403
    const badSeverity = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Too severe', body: 'Blocked', source: 'ci', severity: 'error' }),
    });
    assert.equal(badSeverity.status, 403);

    // Silent + critical -> 403
    const silentCritical = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Silent critical',
        body: 'Blocked',
        source: 'ci',
        severity: 'critical',
        silent: true,
      }),
    });
    assert.equal(silentCritical.status, 403);

    // Mapping attempting prompt/conversation/attachments rejected at compile time
    for (const forbiddenField of ['prompt', 'conversation', 'attachments']) {
      assert.throws(
        () =>
          compileCallerMapping({
            title: 't',
            body: 'b',
            [forbiddenField]: 'x',
          }),
        MappingCompileError,
      );
    }

    // 6. Key rotation & immediate revocation
    // Revoke akey01 while keeping akey02 active
    writeSecureJson(path.join(stateDir, 'callers/caller-a.json'), {
      schemaVersion: 2,
      enabled: true,
      keys: [
        {
          id: 'akey01',
          tokenHash: hashSubmissionToken(tokenA1),
          revokedAt: '2026-01-01T00:00:00.000Z',
        },
        { id: 'akey02', tokenHash: hashSubmissionToken(tokenA2) },
      ],
      policy: {
        allowedSources: ['ci', 'deploy'],
        maxSeverity: 'warning',
      },
    });
    stack.reloadConfig();

    // Revoked key -> 401 on submit
    const revokedSubmit = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${tokenA1}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'After revoke', body: 'Should fail', source: 'ci' }),
    });
    assert.equal(revokedSubmit.status, 401);

    // Rotated key (akey02) works for new submissions, while old key's record is isolated (404)
    const rotatedSubmit = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${tokenA2}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Rotated key', body: 'Accepted', source: 'ci' }),
    });
    assert.equal(rotatedSubmit.status, 201);

    const oldRecordWithNewKey = await httpRequest({
      port: stack.port,
      method: 'GET',
      path: `/v1/notifications/${bodyA.id}`,
      headers: { Authorization: `Bearer ${tokenA2}` },
    });
    assert.equal(oldRecordWithNewKey.status, 404);
  });

  it('enforces live policy changes (allowAttachments, maxSeverity, key revocation) on retry of stored failed events', async () => {
    const stateDir = createTempDir('oni-e2e-live-policy-');
    const token = `pn_pkey01.${'p'.repeat(32)}`;
    const writeCaller = (overrides: {
      allowAttachments?: boolean;
      maxSeverity?: string;
      revokedAt?: string;
    }) => {
      writeSecureJson(path.join(stateDir, 'callers/policy-bot.json'), {
        schemaVersion: 2,
        enabled: true,
        keys: [
          {
            id: 'pkey01',
            tokenHash: hashSubmissionToken(token),
            ...(overrides.revokedAt ? { revokedAt: overrides.revokedAt } : {}),
          },
        ],
        policy: {
          maxSeverity: overrides.maxSeverity ?? 'error',
          allowAttachments: overrides.allowAttachments ?? true,
          allowedAttachmentTypes: ['image/png'],
        },
      });
    };

    writeSecureJson(path.join(stateDir, 'config.json'), {
      schemaVersion: 2,
      listen: { host: '127.0.0.1', port: 6766 },
      retentionDays: 30,
    });
    writeCaller({ allowAttachments: true, maxSeverity: 'error' });

    const stack = await startHttpStack({ stateDir });
    stack.setDeliveryBehavior(() => ({
      outcome: 'failed',
      reason: 'host_error',
      hostAccepted: false,
      desktopDisplayed: false,
      mobileReceipt: 'unconfirmed',
    }));

    const pngBase64 = makeSyntheticPng(2, 2).toString('base64');
    const payload = JSON.stringify({
      title: 'Failed with attachment',
      body: 'Retry will check live policy.',
      severity: 'error',
      eventKey: 'live-policy-evt-1',
      attachments: [{ filename: 'shot.png', mimeType: 'image/png', contentBase64: pngBase64 }],
    });

    // Initial attempt fails delivery (503) and stores 'failed' snapshot
    const initial = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload,
    });
    assert.equal(initial.status, 503);

    // Host delivery recovers, but live policy revokes allowAttachments -> 403 on retry
    stack.setDeliveryBehavior(() => ({
      outcome: 'sent',
      hostAccepted: true,
      desktopDisplayed: true,
      mobileReceipt: 'unconfirmed',
    }));
    writeCaller({ allowAttachments: false, maxSeverity: 'error' });
    stack.reloadConfig();

    const retryNoAtt = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload,
    });
    assert.equal(retryNoAtt.status, 403);

    // Restore allowAttachments, lower maxSeverity to warning -> still 403 on retry
    writeCaller({ allowAttachments: true, maxSeverity: 'warning' });
    stack.reloadConfig();

    const retryLowerSev = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload,
    });
    assert.equal(retryLowerSev.status, 403);

    // Revoke key -> 401 on retry
    writeCaller({
      allowAttachments: true,
      maxSeverity: 'error',
      revokedAt: '2026-01-01T00:00:00.000Z',
    });
    stack.reloadConfig();

    const retryRevoked = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload,
    });
    assert.equal(retryRevoked.status, 401);
  });
});

describe('destructive HTTP inputs and ingress resource protection', () => {
  it('rejects malformed JSON, duplicate keys, __proto__, framing abuses, path traversal, wrong methods, oversized bodies, and brute-force auth', async () => {
    const stateDir = createTempDir('oni-e2e-ingress-');
    const token = `pn_ikey01.${'i'.repeat(32)}`;
    writeSecureJson(path.join(stateDir, 'config.json'), {
      schemaVersion: 2,
      listen: { host: '127.0.0.1', port: 6766 },
      retentionDays: 30,
    });
    writeSecureJson(path.join(stateDir, 'callers/ingress-bot.json'), {
      schemaVersion: 2,
      enabled: true,
      keys: [{ id: 'ikey01', tokenHash: hashSubmissionToken(token) }],
    });

    const stack = await startHttpStack({ stateDir, maxAuthFailuresPerMinute: 3 });

    // Invalid JSON -> 400
    const badJson = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{"title": "unterminated',
    });
    assert.equal(badJson.status, 400);

    // Duplicate JSON keys -> 400
    const dupKeys = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{"title":"a","title":"b","body":"ok"}',
    });
    assert.equal(dupKeys.status, 400);

    // __proto__ key -> 400
    const protoPayload = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{"__proto__":{"polluted":true},"title":"x","body":"y"}',
    });
    assert.equal(protoPayload.status, 400);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // Transfer-Encoding: chunked / missing Content-Length -> 411
    const chunked = await sendRawHttp(
      stack.port,
      [
        'POST /v1/notifications HTTP/1.1',
        'Host: 127.0.0.1',
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        'Transfer-Encoding: chunked',
        '',
        '1b',
        '{"title":"a","body":"body"}',
        '0',
        '',
        '',
      ].join('\r\n'),
    );
    assert.equal(chunked.status, 411);

    // Bad Content-Type -> 415
    const badMedia = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body: '{"title":"a","body":"b"}',
    });
    assert.equal(badMedia.status, 415);

    // Expect: 100-continue -> 417
    const expectHeader = await sendRawHttp(
      stack.port,
      [
        'POST /v1/notifications HTTP/1.1',
        'Host: 127.0.0.1',
        `Authorization: Bearer ${token}`,
        'Content-Type: application/json',
        'Expect: 100-continue',
        'Content-Length: 24',
        '',
        '',
      ].join('\r\n'),
    );
    assert.equal(expectHeader.status, 417);

    // Query string and path traversal -> 404
    const queryRoute = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications?foo=bar',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{"title":"a","body":"b"}',
    });
    assert.equal(queryRoute.status, 404);

    const traversalRoute = await httpRequest({
      port: stack.port,
      method: 'GET',
      path: '/v1/notifications/../../etc/passwd',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(traversalRoute.status, 404);

    // Unsupported method -> 405 with Allow header
    const wrongMethod = await httpRequest({
      port: stack.port,
      method: 'DELETE',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.allow, 'POST');

    // Oversized body (> 256 KiB for standard caller without attachments) -> 413
    const oversized = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Too big', body: 'x'.repeat(270 * 1024) }),
    });
    assert.equal(oversized.status, 413);

    // Pre-auth failure throttling -> 3 x 401 then 429
    for (let i = 0; i < 3; i += 1) {
      const unauth = await httpRequest({
        port: stack.port,
        method: 'POST',
        path: '/v1/notifications',
        headers: {
          Authorization: `Bearer pn_badkey.${'z'.repeat(32)}`,
          'Content-Type': 'application/json',
        },
        body: '{"title":"a","body":"b"}',
      });
      assert.equal(unauth.status, 401);
    }
    const throttled = await httpRequest({
      port: stack.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: {
        Authorization: `Bearer pn_badkey.${'z'.repeat(32)}`,
        'Content-Type': 'application/json',
      },
      body: '{"title":"a","body":"b"}',
    });
    assert.equal(throttled.status, 429);
    assert.ok(throttled.headers['retry-after']);
  });
});

describe('attachment security and resource limits over HTTP', () => {
  it('rejects oversized base64, spoofed images, oversized dimensions, and malicious PDFs with zero quota consumed and zero orphan files', async () => {
    const stateDir = createTempDir('oni-e2e-att-');
    const token = `pn_attkey.${'f'.repeat(32)}`;
    writeSecureJson(path.join(stateDir, 'config.json'), {
      schemaVersion: 2,
      listen: { host: '127.0.0.1', port: 6766 },
      retentionDays: 30,
    });
    writeSecureJson(path.join(stateDir, 'callers/att-bot.json'), {
      schemaVersion: 2,
      enabled: true,
      keys: [{ id: 'attkey', tokenHash: hashSubmissionToken(token) }],
      policy: {
        allowAttachments: true,
        allowedAttachmentTypes: ['image/png', 'image/jpeg', 'application/pdf'],
      },
    });

    const stack = await startHttpStack({ stateDir, globalCapacity: 10, callerCapacity: 3 });
    const quotaBefore = stack.rateLimiter.peek('att-bot').remaining;

    const sendAtt = (filename: string, mimeType: string, contentBase64: string) =>
      httpRequest({
        port: stack.port,
        method: 'POST',
        path: '/v1/notifications',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: `Attachment test: ${filename}`,
          body: 'Testing attachment validation.',
          attachments: [{ filename, mimeType, contentBase64 }],
        }),
      });

    // 1. Oversized base64 (> 4 MiB decoded) -> 413
    const oversizedPayload = Buffer.alloc(4 * 1024 * 1024 + 64, 0x41).toString('base64');
    const resOversized = await sendAtt('huge.png', 'image/png', oversizedPayload);
    assert.equal(resOversized.status, 413);

    // 2. Spoofed PNG magic bytes (plain text labeled image/png) -> 400
    const resSpoofPng = await sendAtt(
      'fake.png',
      'image/png',
      Buffer.from('not-a-png-file').toString('base64'),
    );
    assert.equal(resSpoofPng.status, 400);

    // 3. Spoofed JPEG (PNG bytes labeled image/jpeg) -> 400
    const resSpoofJpeg = await sendAtt(
      'wrong.jpg',
      'image/jpeg',
      makeSyntheticPng(2, 2).toString('base64'),
    );
    assert.equal(resSpoofJpeg.status, 400);

    // 4. Oversized PNG dimensions (4097x4097) -> 400
    const resHugeDim = await sendAtt(
      'huge-dim.png',
      'image/png',
      makeSyntheticPng(4097, 4097).toString('base64'),
    );
    assert.equal(resHugeDim.status, 400);

    // 5. Malicious PDFs: /JavaScript, /OpenAction, /EmbeddedFile, /Encrypt, hex-escaped /J#53, zip/flate bomb
    const maliciousPdfs: Array<{ name: string; bytes: Buffer }> = [
      { name: 'js.pdf', bytes: makeSimplePdf('/Names << /JavaScript 5 0 R >>') },
      { name: 'openaction.pdf', bytes: makeSimplePdf('/OpenAction << /S /Launch >>') },
      { name: 'embedded.pdf', bytes: makeSimplePdf('/EmbeddedFile 5 0 R') },
      {
        name: 'encrypted.pdf',
        bytes: buildPdf(
          [
            { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
            { num: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
            { num: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>' },
          ],
          '/Encrypt 4 0 R',
        ),
      },
      { name: 'hex-escaped.pdf', bytes: makeSimplePdf('/OpenAction << /S /J#53 /JS (1) >>') },
      {
        name: 'flate-bomb.pdf',
        bytes: (() => {
          const bombStream = deflateSync(Buffer.alloc(9 * 1024 * 1024, 0x41));
          return makeSimplePdf(
            '',
            bombStream,
            `<< /Filter /FlateDecode /Length ${bombStream.length} >>`,
          );
        })(),
      },
    ];

    for (const sample of maliciousPdfs) {
      const res = await sendAtt(sample.name, 'application/pdf', sample.bytes.toString('base64'));
      assert.equal(res.status, 400, `Expected 400 for ${sample.name}, got ${res.status}`);
    }

    // Verify ZERO delivery quota consumed and ZERO orphan files left on disk
    assert.equal(stack.rateLimiter.peek('att-bot').remaining, quotaBefore);
    assert.deepEqual(listFilesRecursive(path.join(stateDir, 'attachments')), []);
  });
});

describe('restart persistence and retention sweep', () => {
  it('persists events across server/store restart, replays idempotently, and cleans up expired and orphan files', async () => {
    const stateDir = createTempDir('oni-e2e-restart-');
    const token = `pn_rkey01.${'r'.repeat(32)}`;
    writeSecureJson(path.join(stateDir, 'config.json'), {
      schemaVersion: 2,
      listen: { host: '127.0.0.1', port: 6766 },
      retentionDays: 7,
    });
    writeSecureJson(path.join(stateDir, 'callers/restart-bot.json'), {
      schemaVersion: 2,
      enabled: true,
      keys: [{ id: 'rkey01', tokenHash: hashSubmissionToken(token) }],
      policy: {
        allowAttachments: true,
        allowedAttachmentTypes: ['image/png'],
      },
    });

    const stack1 = await startHttpStack({ stateDir });
    const pngBase64 = makeSyntheticPng(3, 3).toString('base64');
    const submit1 = await httpRequest({
      port: stack1.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Persisted build report',
        body: 'Saved before restart.',
        eventKey: 'restart-evt-1',
        attachments: [{ filename: 'report.png', mimeType: 'image/png', contentBase64: pngBase64 }],
      }),
    });
    assert.equal(submit1.status, 201);
    const eventId = (submit1.json as { id: string }).id;
    assert.equal(listFilesRecursive(path.join(stateDir, 'attachments')).length, 1);

    await stack1.close();

    // Reopen fresh server + EventStore on same stateDir
    const stack2 = await startHttpStack({ stateDir });
    const statusAfterRestart = await httpRequest({
      port: stack2.port,
      method: 'GET',
      path: `/v1/notifications/${eventId}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(statusAfterRestart.status, 200);
    assert.equal((statusAfterRestart.json as { status: string }).status, 'accepted');

    // Replay with same eventKey returns 200 without re-delivering
    const replayAfterRestart = await httpRequest({
      port: stack2.port,
      method: 'POST',
      path: '/v1/notifications',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Persisted build report',
        body: 'Saved before restart.',
        eventKey: 'restart-evt-1',
      }),
    });
    assert.equal(replayAfterRestart.status, 200);
    assert.equal((replayAfterRestart.json as { id: string }).id, eventId);
    assert.equal(stack2.deliveredEvents.length, 0);

    // Plant an orphan attachment file inside stateDir/attachments and run retention sweep past 7 days
    const orphanDir = path.join(stateDir, 'attachments', '99999999-9999-4999-8999-999999999999');
    fs.mkdirSync(orphanDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(orphanDir, 'orphan.png'), Buffer.from('orphan'), { mode: 0o600 });

    const futureMs = Date.now() + 10 * 24 * 60 * 60 * 1000;
    const sweep = sweepExpiredEvents(stack2.store, {
      retentionDays: 7,
      now: futureMs,
    });
    assert.ok(sweep.deletedVisibleCount >= 1);
    assert.ok(sweep.deletedAttachmentFiles >= 2);
    assert.equal(stack2.store.getById(eventId), undefined);
    assert.deepEqual(listFilesRecursive(path.join(stateDir, 'attachments')), []);
  });
});
