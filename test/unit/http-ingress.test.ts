import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';
import {
  ATTACHMENT_MAX_BODY_BYTES,
  CURRENT_SCHEMA_VERSION,
  CallerAuthenticator,
  IngressLimiter,
  MAPPING_MAX_BODY_BYTES,
  STANDARD_MAX_BODY_BYTES,
  SubmitHttpServer,
  SubmitServerError,
  createSubmitServer,
  hashSubmissionToken,
  type CallerConfig,
  type NotifyConfig,
} from '../../src/index.ts';

function makeToken(keyId: string, suffix: string): string {
  return `pn_${keyId}.${suffix.padEnd(32, '0')}`;
}

function makeCaller(keyId: string, token: string, overrides?: Partial<CallerConfig>): CallerConfig {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    enabled: true,
    keys: [{ id: keyId, tokenHash: hashSubmissionToken(token) }],
    ...overrides,
  };
}

function makeConfig(callers: Record<string, CallerConfig>): NotifyConfig {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    listen: { host: '127.0.0.1', port: 0, family: 4 },
    retentionDays: 30,
    callers,
  };
}

const TOKEN_STANDARD = makeToken('std_01', 'standard_secret_0001');
const TOKEN_MAPPING = makeToken('map_01', 'mapping_secret_0001');
const TOKEN_ATTACH = makeToken('att_01', 'attach_secret_0001');
const TOKEN_CALLER_2 = makeToken('c2_001', 'caller2_secret_0001');
const TOKEN_CALLER_3 = makeToken('c3_001', 'caller3_secret_0001');
const TOKEN_CALLER_4 = makeToken('c4_001', 'caller4_secret_0001');
const TOKEN_CALLER_5 = makeToken('c5_001', 'caller5_secret_0001');

function buildTestAuthenticator(): CallerAuthenticator {
  return new CallerAuthenticator(
    makeConfig({
      'svc-standard': makeCaller('std_01', TOKEN_STANDARD),
      'svc-mapping': makeCaller('map_01', TOKEN_MAPPING, {
        mapping: { titlePath: 'subject' },
      }),
      'svc-attach': makeCaller('att_01', TOKEN_ATTACH, {
        policy: { allowAttachments: true },
      }),
      'svc-2': makeCaller('c2_001', TOKEN_CALLER_2),
      'svc-3': makeCaller('c3_001', TOKEN_CALLER_3),
      'svc-4': makeCaller('c4_001', TOKEN_CALLER_4),
      'svc-5': makeCaller('c5_001', TOKEN_CALLER_5),
    }),
  );
}

interface RawHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function sendRawHttp(
  port: number,
  rawRequest: string,
  host = '127.0.0.1',
): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const chunks: Buffer[] = [];
    socket.on('connect', () => {
      socket.write(rawRequest);
    });
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const full = Buffer.concat(chunks).toString('utf8');
      const sepIndex = full.indexOf('\r\n\r\n');
      const head = sepIndex >= 0 ? full.slice(0, sepIndex) : full;
      const body = sepIndex >= 0 ? full.slice(sepIndex + 4) : '';
      const lines = head.split('\r\n');
      const statusLine = lines[0] ?? '';
      const statusMatch = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(statusLine);
      const status = statusMatch ? Number(statusMatch[1]) : 0;
      const headers: Record<string, string> = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(':');
        if (colon > 0) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      resolve({ status, headers, body });
    });
    socket.on('error', reject);
  });
}

function requestViaHttp(
  options: http.RequestOptions,
  body?: Buffer | string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

function createBaseTestServer(
  overrides: Partial<Parameters<typeof createSubmitServer>[0]> = {},
): SubmitHttpServer {
  return createSubmitServer({
    host: '127.0.0.1',
    port: 0,
    authenticator: buildTestAuthenticator(),
    onSubmit: async (caller, body, meta) => ({
      status: 202,
      body: {
        accepted: true,
        callerId: caller.callerId,
        body,
        method: meta.method,
      },
    }),
    onGetStatus: async (caller, eventId, meta) => ({
      status: 200,
      body: {
        eventId,
        callerId: caller.callerId,
        status: 'unread',
        method: meta.method,
      },
    }),
    ...overrides,
  });
}

describe('IngressLimiter', () => {
  it('enforces global connection cap (64) and per-IP connection cap (16) with normalized IPv4-mapped IPv6', () => {
    const limiter = new IngressLimiter();
    const releases: Array<() => void> = [];

    for (let i = 0; i < 16; i += 1) {
      const addr = i % 2 === 0 ? '::ffff:127.0.0.1' : '127.0.0.1';
      const rel = limiter.admitConnection(addr);
      assert.ok(rel, `expected slot ${i} to be admitted`);
      releases.push(rel);
    }

    assert.equal(limiter.admitConnection('127.0.0.1'), undefined);
    assert.equal(limiter.admitConnection('::ffff:127.0.0.1'), undefined);

    // Release one slot twice (idempotent) and verify only one slot reopened
    releases[0]!();
    releases[0]!();
    const reopened = limiter.admitConnection('127.0.0.1');
    assert.ok(reopened);
    assert.equal(limiter.admitConnection('127.0.0.1'), undefined);
    reopened();

    for (const rel of releases.slice(1)) {
      rel();
    }

    // Fill global cap (64) across distinct IPs (16 per IP * 4 IPs)
    const globalReleases: Array<() => void> = [];
    for (let ipIdx = 1; ipIdx <= 4; ipIdx += 1) {
      for (let slot = 0; slot < 16; slot += 1) {
        const rel = limiter.admitConnection(`10.0.0.${ipIdx}`);
        assert.ok(rel);
        globalReleases.push(rel);
      }
    }
    assert.equal(limiter.getSnapshot().activeGlobalConnections, 64);
    assert.equal(limiter.admitConnection('10.0.0.5'), undefined);

    globalReleases[0]!();
    const oneMore = limiter.admitConnection('10.0.0.5');
    assert.ok(oneMore);
    oneMore();
    for (const rel of globalReleases.slice(1)) {
      rel();
    }
    assert.equal(limiter.getSnapshot().activeGlobalConnections, 0);
  });

  it('enforces 20 pre-auth failures/min/IP with bounded LRU (1024 IPs) and 5-minute TTL', () => {
    let nowMs = 1_000_000;
    const limiter = new IngressLimiter({ clock: () => nowMs });

    for (let i = 0; i < 19; i += 1) {
      limiter.recordAuthFailure('192.168.1.10');
      assert.equal(limiter.isAuthThrottled('192.168.1.10').throttled, false);
    }

    limiter.recordAuthFailure('::ffff:192.168.1.10');
    const throttled = limiter.isAuthThrottled('192.168.1.10');
    assert.equal(throttled.throttled, true);
    assert.ok((throttled.retryAfterSeconds ?? 0) >= 1 && (throttled.retryAfterSeconds ?? 0) <= 60);

    // Advances past 1-minute sliding window -> unthrottled
    nowMs += 60_001;
    assert.equal(limiter.isAuthThrottled('192.168.1.10').throttled, false);

    // Bounded LRU of 1024 IPs evicts the oldest entry
    for (let i = 1; i <= 1_024; i += 1) {
      const octet3 = Math.floor(i / 256);
      const octet4 = i % 256;
      limiter.recordAuthFailure(`10.10.${octet3}.${octet4}`);
    }
    assert.equal(limiter.getSnapshot().trackedAuthFailureIps, 1_024);

    // 5-minute TTL evicts expired entries
    nowMs += 5 * 60_000 + 1;
    assert.equal(limiter.isAuthThrottled('10.10.0.1').throttled, false);
    assert.equal(limiter.getSnapshot().trackedAuthFailureIps, 0);
  });

  it('enforces concurrent body-read caps (8 global, 2 per caller) with idempotent release', () => {
    const limiter = new IngressLimiter();

    const c1a = limiter.admitBodyRead('caller-1');
    const c1b = limiter.admitBodyRead('caller-1');
    assert.ok(c1a);
    assert.ok(c1b);
    assert.equal(limiter.admitBodyRead('caller-1'), undefined);

    const others: Array<() => void> = [];
    for (const cid of ['caller-2', 'caller-3', 'caller-4']) {
      const r1 = limiter.admitBodyRead(cid);
      const r2 = limiter.admitBodyRead(cid);
      assert.ok(r1);
      assert.ok(r2);
      others.push(r1, r2);
    }

    assert.equal(limiter.getSnapshot().activeGlobalBodyReads, 8);
    assert.equal(limiter.admitBodyRead('caller-5'), undefined);

    c1a();
    c1a(); // idempotent
    const c5 = limiter.admitBodyRead('caller-5');
    assert.ok(c5);
    c5();
    c1b();
    for (const rel of others) {
      rel();
    }
    assert.equal(limiter.getSnapshot().activeGlobalBodyReads, 0);
  });
});

describe('SubmitHttpServer bind validation', () => {
  it('rejects public IPs, wildcards, hostnames, link-local, multicast, and invalid ports before listen()', () => {
    const invalidHosts = [
      '8.8.8.8',
      '0.0.0.0',
      '::',
      'localhost',
      '169.254.1.1',
      'fe80::1',
      '224.0.0.1',
      'ff02::1',
    ];

    for (const host of invalidHosts) {
      assert.throws(
        () => createBaseTestServer({ host }),
        (err: unknown) => err instanceof SubmitServerError && err.code === 'INVALID_LISTEN_HOST',
        `expected host ${host} to be rejected`,
      );
    }

    for (const port of [-1, 65_536, 1.5]) {
      assert.throws(
        () => createBaseTestServer({ port }),
        (err: unknown) => err instanceof SubmitServerError && err.code === 'INVALID_LISTEN_PORT',
      );
    }
  });
});

describe('SubmitHttpServer routing, framing, auth, and limits', () => {
  it('handles valid POST /v1/notifications and GET /v1/notifications/<uuid> with security headers', async (t) => {
    const server = createBaseTestServer();
    const addr = await server.listen();
    t.after(() => server.close());

    const postRes = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({ title: 'Build passed', message: 'All checks ok' }),
    });
    assert.equal(postRes.status, 202);
    assert.equal(postRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(postRes.headers.get('cache-control'), 'no-store');
    const postJson = (await postRes.json()) as Record<string, unknown>;
    assert.equal(postJson.accepted, true);
    assert.equal(postJson.callerId, 'svc-standard');

    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const getRes = await fetch(`http://${addr.host}:${addr.port}/v1/notifications/${uuid.toUpperCase()}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
      },
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(getRes.headers.get('cache-control'), 'no-store');
    const getJson = (await getRes.json()) as Record<string, unknown>;
    assert.equal(getJson.eventId, uuid);
    assert.equal(getJson.callerId, 'svc-standard');
  });

  it('returns 404 for unknown routes, query strings, traversal, and invalid UUIDs, and 405 with Allow for wrong methods', async (t) => {
    const server = createBaseTestServer();
    const addr = await server.listen();
    t.after(() => server.close());
    const base = `http://${addr.host}:${addr.port}`;

    for (const badPath of [
      '/unknown',
      '/v1/notifications?foo=bar',
      '/v1/notifications/550e8400-e29b-41d4-a716-446655440000?x=1',
      '/v1/notifications/not-a-uuid',
      '/v1/notifications/550e8400-e29b-41d4-a716-446655440000/extra',
      '/v1/notifications/../notifications',
    ]) {
      const res = await requestViaHttp({
        host: addr.host,
        port: addr.port,
        path: badPath,
        method: 'GET',
      });
      assert.equal(res.status, 404, `expected 404 for ${badPath}`);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
      assert.equal(res.headers['cache-control'], 'no-store');
    }

    const putSubmit = await fetch(`${base}/v1/notifications`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${TOKEN_STANDARD}` },
    });
    assert.equal(putSubmit.status, 405);
    assert.equal(putSubmit.headers.get('allow'), 'POST');

    const getSubmit = await fetch(`${base}/v1/notifications`, { method: 'GET' });
    assert.equal(getSubmit.status, 405);
    assert.equal(getSubmit.headers.get('allow'), 'POST');

    const delStatus = await fetch(`${base}/v1/notifications/550e8400-e29b-41d4-a716-446655440000`, {
      method: 'DELETE',
    });
    assert.equal(delStatus.status, 405);
    assert.equal(delStatus.headers.get('allow'), 'GET');
  });

  it('rejects Expect: 100-continue (417), wrong Content-Type (415), missing/ambiguous length (411), duplicate framing/auth headers, and bad strict JSON (400)', async (t) => {
    const server = createBaseTestServer();
    const addr = await server.listen();
    t.after(() => server.close());

    // 417 Expect: 100-continue
    const expectRes = await requestViaHttp(
      {
        host: addr.host,
        port: addr.port,
        path: '/v1/notifications',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN_STANDARD}`,
          'Content-Type': 'application/json',
          'Content-Length': 2,
          Expect: '100-continue',
        },
      },
      '{}',
    );
    assert.equal(expectRes.status, 417);
    assert.equal(expectRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(expectRes.headers['cache-control'], 'no-store');
    assert.equal(expectRes.headers.connection, 'close');

    // 415 wrong Content-Type
    const wrongTypeRes = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
        'Content-Type': 'text/plain',
      },
      body: '{}',
    });
    assert.equal(wrongTypeRes.status, 415);
    assert.equal(wrongTypeRes.headers.get('connection'), 'close');

    // 411 missing Content-Length (Transfer-Encoding: chunked)
    const chunkedRes = await requestViaHttp(
      {
        host: addr.host,
        port: addr.port,
        path: '/v1/notifications',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN_STANDARD}`,
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
        },
      },
      '{}',
    );
    assert.equal(chunkedRes.status, 411);
    assert.equal(chunkedRes.headers.connection, 'close');

    // 411 missing Content-Length (neither Content-Length nor Transfer-Encoding)
    const missingLengthRes = await sendRawHttp(
      addr.port,
      `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN_STANDARD}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(missingLengthRes.status, 411);
    assert.equal(missingLengthRes.headers.connection, 'close');

    // 400 ambiguous Transfer-Encoding + Content-Length (rejected cleanly at HTTP parser / framing layer)
    const ambiguousRes = await sendRawHttp(
      addr.port,
      `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN_STANDARD}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\n\r\n`,
    );
    assert.equal(ambiguousRes.status, 400);
    assert.equal(ambiguousRes.headers.connection, 'close');
    assert.equal(ambiguousRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(ambiguousRes.headers['cache-control'], 'no-store');

    // 400 duplicate framing headers
    const dupContentType = await sendRawHttp(
      addr.port,
      `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN_STANDARD}\r\nContent-Type: application/json\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
    );
    assert.equal(dupContentType.status, 400);
    assert.equal(dupContentType.headers.connection, 'close');

    const dupContentLength = await sendRawHttp(
      addr.port,
      `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN_STANDARD}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
    );
    assert.equal(dupContentLength.status, 400);

    // 401 missing, invalid, and duplicate Authorization headers
    const missingAuth = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(missingAuth.status, 401);
    assert.equal(missingAuth.headers.get('connection'), 'close');

    const dupAuth = await sendRawHttp(
      addr.port,
      `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN_STANDARD}\r\nAuthorization: Bearer ${TOKEN_STANDARD}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
    );
    assert.equal(dupAuth.status, 401);
    assert.equal(dupAuth.headers.connection, 'close');

    // 400 strict JSON errors (duplicate key, __proto__, invalid JSON)
    for (const badBody of ['{"a":1,"a":2}', '{"__proto__":{"x":1}}', '{bad json']) {
      const badJsonRes = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TOKEN_STANDARD}`,
          'Content-Type': 'application/json',
        },
        body: badBody,
      });
      assert.equal(badJsonRes.status, 400);
      assert.equal(badJsonRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(badJsonRes.headers.get('cache-control'), 'no-store');
      assert.equal(badJsonRes.headers.get('connection'), 'close');
    }
  });

  it('enforces tiered maxBodyBytes (256 KiB standard, 512 KiB mapping, 12 MiB attachments) with 413', async (t) => {
    const server = createBaseTestServer();
    const addr = await server.listen();
    t.after(() => server.close());

    const makeSizedJson = (targetBytes: number): string => {
      const prefix = '{"pad":"';
      const suffix = '"}';
      const padLen = targetBytes - prefix.length - suffix.length;
      return `${prefix}${'a'.repeat(padLen)}${suffix}`;
    };

    // Standard: 256 KiB passes, +1 byte -> 413
    const stdOk = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
        'Content-Type': 'application/json',
      },
      body: makeSizedJson(STANDARD_MAX_BODY_BYTES),
    });
    assert.equal(stdOk.status, 202);

    const stdOver = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
        'Content-Type': 'application/json',
      },
      body: makeSizedJson(STANDARD_MAX_BODY_BYTES + 1),
    });
    assert.equal(stdOver.status, 413);
    assert.equal(stdOver.headers.get('connection'), 'close');

    // Mapping: 300 KiB passes, 512 KiB + 1 -> 413
    const mapOk = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_MAPPING}`,
        'Content-Type': 'application/json',
      },
      body: makeSizedJson(300 * 1024),
    });
    assert.equal(mapOk.status, 202);

    const mapOver = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_MAPPING}`,
        'Content-Type': 'application/json',
      },
      body: makeSizedJson(MAPPING_MAX_BODY_BYTES + 1),
    });
    assert.equal(mapOver.status, 413);

    // Attachment: 600 KiB passes, Content-Length > 12 MiB -> 413
    const attOk = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_ATTACH}`,
        'Content-Type': 'application/json',
      },
      body: makeSizedJson(600 * 1024),
    });
    assert.equal(attOk.status, 202);

    const attOver = await sendRawHttp(
      addr.port,
      `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN_ATTACH}\r\nContent-Type: application/json\r\nContent-Length: ${ATTACHMENT_MAX_BODY_BYTES + 1}\r\nConnection: close\r\n\r\n`,
    );
    assert.equal(attOver.status, 413);
    assert.equal(attOver.headers.connection, 'close');
  });

  it('throttles after 20 pre-auth failures/min/IP with 429', async (t) => {
    const server = createBaseTestServer();
    const addr = await server.listen();
    t.after(() => server.close());

    for (let i = 0; i < 20; i += 1) {
      const res = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer pn_unknown.0123456789abcdef0123456789abcdef',
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(res.status, 401);
    }

    const throttledRes = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(throttledRes.status, 429);
    assert.equal(throttledRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(throttledRes.headers.get('cache-control'), 'no-store');
    assert.equal(throttledRes.headers.get('connection'), 'close');
    const body = (await throttledRes.json()) as { error: string };
    assert.equal(body.error, 'ingress_rate_limited');
  });

  it('enforces concurrent body-read caps (2 per caller, 8 global) and releases slots on completion or abort', async (t) => {
    const server = createBaseTestServer();
    const addr = await server.listen();
    t.after(() => server.close());

    const openPausedBodyPost = (token: string): Promise<{ socket: net.Socket; finish: () => Promise<number> }> =>
      new Promise((resolve, reject) => {
        const socket = net.connect({ host: addr.host, port: addr.port });
        const payload = '{"ok":true}';
        socket.on('connect', () => {
          socket.write(
            `POST /v1/notifications HTTP/1.1\r\n` +
              `Host: 127.0.0.1\r\n` +
              `Authorization: Bearer ${token}\r\n` +
              `Content-Type: application/json\r\n` +
              `Content-Length: ${payload.length}\r\n` +
              `Connection: close\r\n\r\n` +
              payload.slice(0, 4),
          );
          setTimeout(() => {
            resolve({
              socket,
              finish: () =>
                new Promise<number>((resStatus) => {
                  const chunks: Buffer[] = [];
                  socket.on('data', (c) => chunks.push(c));
                  socket.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    const m = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(text);
                    resStatus(m ? Number(m[1]) : 0);
                  });
                  socket.end(payload.slice(4));
                }),
            });
          }, 25);
        });
        socket.on('error', reject);
      });

    // 2 per caller cap
    const s1 = await openPausedBodyPost(TOKEN_STANDARD);
    const s2 = await openPausedBodyPost(TOKEN_STANDARD);

    const thirdSameCaller = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
        'Content-Type': 'application/json',
      },
      body: '{"ok":true}',
    });
    assert.equal(thirdSameCaller.status, 429);
    assert.equal(((await thirdSameCaller.json()) as { error: string }).error, 'ingress_rate_limited');

    // Fill remaining 6 global slots across 3 other callers (2 each)
    const others = await Promise.all([
      openPausedBodyPost(TOKEN_CALLER_2),
      openPausedBodyPost(TOKEN_CALLER_2),
      openPausedBodyPost(TOKEN_CALLER_3),
      openPausedBodyPost(TOKEN_CALLER_3),
      openPausedBodyPost(TOKEN_CALLER_4),
      openPausedBodyPost(TOKEN_CALLER_4),
    ]);

    // 9th concurrent body read from a 5th caller hits global cap 8 -> 429
    const ninthGlobal = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_CALLER_5}`,
        'Content-Type': 'application/json',
      },
      body: '{"ok":true}',
    });
    assert.equal(ninthGlobal.status, 429);

    // Finish one and abort others -> verify all slots release cleanly
    assert.equal(await s1.finish(), 202);
    s2.socket.destroy();
    for (const o of others) {
      o.socket.destroy();
    }

    // Wait briefly for socket close events to propagate
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(server.limiter.getSnapshot().activeGlobalBodyReads, 0);

    const afterRelease = await fetch(`http://${addr.host}:${addr.port}/v1/notifications`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TOKEN_STANDARD}`,
        'Content-Type': 'application/json',
      },
      body: '{"ok":true}',
    });
    assert.equal(afterRelease.status, 202);
  });

  it('enforces per-IP connection cap (16) on live sockets and releases on close', async (t) => {
    const server = createBaseTestServer();
    const addr = await server.listen();
    t.after(() => server.close());

    const sockets: net.Socket[] = [];
    for (let i = 0; i < 16; i += 1) {
      const sock = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect({ host: addr.host, port: addr.port }, () => resolve(s));
        s.on('error', reject);
      });
      sockets.push(sock);
    }

    // 17th connection is destroyed immediately by the server
    await new Promise<void>((resolve) => {
      const extra = net.connect({ host: addr.host, port: addr.port });
      extra.on('close', () => resolve());
      extra.on('error', () => resolve());
    });

    for (const s of sockets) {
      s.destroy();
    }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(server.limiter.getSnapshot().activeGlobalConnections, 0);
  });

  it('times out slow body reads (408) and supports bounded graceful close() with idle keep-alive sockets', async (t) => {
    const server = createBaseTestServer({
      bodyReadTimeoutMs: 60,
      closeTimeoutMs: 200,
    });
    const addr = await server.listen();
    t.after(() => server.close());

    const slowRes = await new Promise<RawHttpResponse>((resolve, reject) => {
      const sock = net.connect({ host: addr.host, port: addr.port }, () => {
        sock.write(
          `POST /v1/notifications HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN_STANDARD}\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{"partial":`,
        );
      });
      const chunks: Buffer[] = [];
      sock.on('data', (c) => chunks.push(c));
      sock.on('close', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const m = /^HTTP\/\d+\.\d+\s+(\d+)/.exec(raw);
        resolve({ status: m ? Number(m[1]) : 0, headers: {}, body: raw });
      });
      sock.on('error', reject);
    });
    assert.equal(slowRes.status, 408);
    assert.equal(server.limiter.getSnapshot().activeGlobalBodyReads, 0);

    // Open an idle keep-alive connection and verify close() resolves promptly
    const agent = new http.Agent({ keepAlive: true });
    const keepAliveRes = await requestViaHttp({
      host: addr.host,
      port: addr.port,
      path: '/v1/notifications/550e8400-e29b-41d4-a716-446655440000',
      method: 'GET',
      agent,
      headers: { Authorization: `Bearer ${TOKEN_STANDARD}` },
    });
    assert.equal(keepAliveRes.status, 200);

    await server.close();
    agent.destroy();
  });
});
