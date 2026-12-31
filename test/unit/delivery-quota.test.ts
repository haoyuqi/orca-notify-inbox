import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  CURRENT_SCHEMA_VERSION,
  CallerAuthenticator,
  EventStore,
  ONE_SHOT_FAILED_RETENTION_MS,
  RateLimiter,
  SubmissionService,
  createSubmitServer,
  deriveCallerOwnerId,
  hashSubmissionToken,
  resolveCallerPolicy,
  type AuthenticatedCaller,
  type CallerConfig,
  type CallerPolicy,
  type NotifyConfig,
  type RateLimitSnapshot,
  type StoredEvent,
} from '../../src/index.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BASE_NOW_MS = Date.parse('2026-12-30T12:00:00.000Z');
const TEMP_DIRS: string[] = [];

function makeStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-delivery-test-'));
  fs.chmodSync(dir, 0o700);
  TEMP_DIRS.push(dir);
  return dir;
}

function makeToken(keyId: string, suffix: string): string {
  return `pn_${keyId}.${suffix.padEnd(32, '0')}`;
}

function makeCaller(options: {
  callerId?: string;
  keyId?: string;
  token?: string;
  policy?: CallerPolicy;
} = {}): AuthenticatedCaller {
  const callerId = options.callerId ?? 'deploy-bot';
  const keyId = options.keyId ?? `k_${callerId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const token = options.token ?? makeToken(keyId, `secret_${callerId}`);
  const tokenHash = hashSubmissionToken(token);
  return {
    callerId,
    keyId,
    ownerId: deriveCallerOwnerId(callerId, { id: keyId, tokenHash }),
    policy: resolveCallerPolicy(callerId, options.policy),
    maxBodyBytes: 256 * 1024,
  };
}

function makeConfigFromCallers(
  entries: Array<{
    callerId: string;
    keyId: string;
    token: string;
    enabled?: boolean;
    revokedAt?: string;
    policy?: CallerPolicy;
  }>,
): NotifyConfig {
  const callers: Record<string, CallerConfig> = {};
  for (const entry of entries) {
    callers[entry.callerId] = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      enabled: entry.enabled ?? true,
      keys: [
        {
          id: entry.keyId,
          tokenHash: hashSubmissionToken(entry.token),
          ...(entry.revokedAt !== undefined ? { revokedAt: entry.revokedAt } : {}),
        },
      ],
      ...(entry.policy !== undefined ? { policy: entry.policy } : {}),
    };
  }
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    listen: { host: '127.0.0.1', port: 0, family: 4 },
    retentionDays: 30,
    conversation: {
      cwd: '/workspace/default-app',
      provider: 'openai/gpt-5',
      modeId: 'agent',
      thinkingOptionId: 'medium',
    },
    conversationOverrides: {
      projects: { ops: '/workspace/ops' },
    },
    callers,
  };
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('RateLimiter dual token buckets', () => {
  it('enforces per-caller capacity 3 (12s refill) and global capacity 10 (6s refill)', () => {
    const limiter = new RateLimiter({ clock: () => BASE_NOW_MS });

    const initial = limiter.peek('caller-a', BASE_NOW_MS);
    assert.deepEqual(Object.keys(initial).sort(), ['limit', 'remaining', 'resetAt', 'scope']);
    assert.equal(initial.scope, 'plugin');
    assert.equal(initial.limit, 3);
    assert.equal(initial.remaining, 3);
    assert.equal(initial.resetAt, new Date(BASE_NOW_MS).toISOString());

    // Consume 3 tokens for caller-a at BASE_NOW_MS
    for (let expectedRem = 2; expectedRem >= 0; expectedRem -= 1) {
      const res = limiter.consume('caller-a', BASE_NOW_MS);
      assert.equal(res.allowed, true);
      assert.equal(res.rateLimit.scope, 'plugin');
      assert.equal(res.rateLimit.remaining, expectedRem);
    }

    // 4th attempt for caller-a at +11,999 ms is still denied (12s caller refill not yet due)
    const beforeRefill = limiter.consume('caller-a', BASE_NOW_MS + 11_999);
    assert.equal(beforeRefill.allowed, false);
    if (!beforeRefill.allowed) {
      assert.equal(beforeRefill.retryAfterSeconds, 1);
      assert.equal(beforeRefill.rateLimit.scope, 'plugin');
      assert.equal(beforeRefill.rateLimit.remaining, 0);
      assert.equal(beforeRefill.rateLimit.retryAfterSeconds, 1);
    }

    // At +12,000 ms caller-a gains 1 token, and global still has 7 tokens (10 - 3)
    const atRefill = limiter.consume('caller-a', BASE_NOW_MS + 12_000);
    assert.equal(atRefill.allowed, true);
    assert.equal(atRefill.rateLimit.remaining, 0);
  });

  it('checks both buckets atomically without consuming the other bucket on denial', () => {
    const limiter = new RateLimiter({ clock: () => BASE_NOW_MS });

    // Exhaust global bucket (10 tokens) using 4 distinct callers: 3 + 3 + 3 + 1 = 10
    for (const cid of ['c1', 'c2', 'c3']) {
      for (let i = 0; i < 3; i += 1) {
        assert.equal(limiter.consume(cid, BASE_NOW_MS).allowed, true);
      }
    }
    const tenth = limiter.consume('c4', BASE_NOW_MS);
    assert.equal(tenth.allowed, true);
    // c4 has 2 caller tokens left, global has 0 -> smaller balance is 0 under scope: 'plugin'
    assert.equal(tenth.rateLimit.scope, 'plugin');
    assert.equal(tenth.rateLimit.remaining, 0);

    // c4 next attempt is denied because global is 0; c4's 2 caller tokens must NOT be consumed
    const denied = limiter.consume('c4', BASE_NOW_MS);
    assert.equal(denied.allowed, false);
    if (!denied.allowed) {
      assert.equal(denied.retryAfterSeconds, 6);
      assert.equal(denied.rateLimit.scope, 'plugin');
      assert.equal(denied.rateLimit.remaining, 0);
      assert.equal(denied.rateLimit.retryAfterSeconds, 6);
    }

    // At +5,999 ms global is still 0
    assert.equal(limiter.consume('c4', BASE_NOW_MS + 5_999).allowed, false);

    // At +6,000 ms global refills 1 token; c4 STILL has 2 caller tokens so 2nd consume at +12,000
    // (or immediate 1st consume at +6,000) works without c4 having lost tokens during denial
    const peekAt6s = limiter.peek('c4', BASE_NOW_MS + 6_000);
    assert.equal(peekAt6s.scope, 'plugin');
    assert.equal(peekAt6s.remaining, 1); // min(global=1, c4=2)

    const c4FirstAfter6s = limiter.consume('c4', BASE_NOW_MS + 6_000);
    assert.equal(c4FirstAfter6s.allowed, true);
    assert.equal(c4FirstAfter6s.rateLimit.remaining, 0);

    // Also verify caller-exhausted denial does NOT drain global bucket:
    // At +6,000 ms global=0, c1=0. Advance +60,000 ms so global=10, c1=3.
    const t2 = BASE_NOW_MS + 66_000;
    for (let i = 0; i < 3; i += 1) {
      assert.equal(limiter.consume('c1', t2).allowed, true);
    }
    // Now global=7, c1=0. Repeated denied calls by c1 must not drain global below 7.
    for (let i = 0; i < 10; i += 1) {
      const res = limiter.consume('c1', t2);
      assert.equal(res.allowed, false);
    }
    // c2 still sees 3 remaining (global=7 >= 3) and can consume 3, then c3 can consume 3, c4 can consume 1 (= 7 total)
    for (let i = 0; i < 3; i += 1) {
      assert.equal(limiter.consume('c2', t2).allowed, true);
      assert.equal(limiter.consume('c3', t2).allowed, true);
    }
    assert.equal(limiter.consume('c4', t2).allowed, true);
    assert.equal(limiter.consume('c4', t2).allowed, false);
  });

  it('does not bank refill time while bucket is full and computes joint retryAfterSeconds', () => {
    const limiter = new RateLimiter({ clock: () => BASE_NOW_MS });
    // Advance 100s while full before first consume
    const tStart = BASE_NOW_MS + 100_000;
    assert.equal(limiter.consume('caller-x', tStart).allowed, true);
    assert.equal(limiter.consume('caller-x', tStart).allowed, true);
    assert.equal(limiter.consume('caller-x', tStart).allowed, true);

    // Must wait full 12,000ms from tStart, not modulo-aligned from BASE_NOW_MS
    assert.equal(limiter.consume('caller-x', tStart + 11_999).allowed, false);
    assert.equal(limiter.consume('caller-x', tStart + 12_000).allowed, true);
  });
});

function makeValidPngBase64(): string {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    let crc = 0xffffffff;
    for (let i = 0; i < typeAndData.length; i += 1) {
      crc = table[(crc ^ typeAndData[i]!) & 0xff]! ^ (crc >>> 8);
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, typeAndData, crcBuf]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

describe('SubmissionService idempotency, concurrency, retry, backlog caps, and status query', () => {
  it('shares a single in-flight delivery promise for concurrent same-key submissions and generates new UUIDs for one-shot events', async () => {
    const store = new EventStore(makeStateDir());
    try {
      const callerA = makeCaller({ callerId: 'ci-a' });
      const callerB = makeCaller({ callerId: 'ci-b' });
      const deliveredIds: string[] = [];
      let releaseDelivery!: () => void;
      const deliveryGate = new Promise<void>((resolve) => {
        releaseDelivery = resolve;
      });

      const service = new SubmissionService({
        eventStore: store,
        deliver: async (event: StoredEvent) => {
          deliveredIds.push(event.id);
          await deliveryGate;
        },
        clock: () => BASE_NOW_MS,
      });

      // Concurrent same-(ownerId, eventKey) submissions
      const p1 = service.submitNotification(callerA, {
        title: 'Deploy started',
        body: 'Building release',
        eventKey: 'deploy-42',
      });
      const p2 = service.submitNotification(callerA, {
        title: 'Deploy started (duplicate)',
        body: 'Different body ignored during in-flight',
        eventKey: 'deploy-42',
      });

      // Same eventKey from a DIFFERENT caller does not collide with callerA
      const pOtherCaller = service.submitNotification(callerB, {
        title: 'Deploy started',
        body: 'Caller B own event',
        eventKey: 'deploy-42',
      });

      // Allow microtasks to enter deliver()
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(deliveredIds.length, 2); // 1 for callerA, 1 for callerB
      assert.notEqual(deliveredIds[0], deliveredIds[1]);
      assert.equal(service.getInFlightEventIds().size, 2);

      releaseDelivery();
      const [r1, r2, rOther] = await Promise.all([p1, p2, pOtherCaller]);

      assert.equal(service.getInFlightEventIds().size, 0);
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.equal(rOther.status, 201);

      const b1 = r1.body as { id: string; status: string; acceptedAt: string | null; openedAt: string | null; rateLimit: RateLimitSnapshot };
      const b2 = r2.body as { id: string };
      const bOther = rOther.body as { id: string };
      assert.match(b1.id, UUID_RE);
      assert.equal(b1.id, b2.id);
      assert.notEqual(b1.id, bOther.id);
      assert.equal(b1.status, 'accepted');
      // Only 1 token consumed for callerA's two concurrent submissions (remaining: 2)
      assert.equal(b1.rateLimit.remaining, 2);

      // Omitted eventKey always creates a fresh event with a new UUID
      const oneShot1 = await service.submitNotification(callerA, {
        title: 'One-shot 1',
        body: 'Body 1',
      });
      const oneShot2 = await service.submitNotification(callerA, {
        title: 'One-shot 2',
        body: 'Body 2',
      });
      assert.equal(oneShot1.status, 201);
      assert.equal(oneShot2.status, 201);
      assert.notEqual(
        (oneShot1.body as { id: string }).id,
        (oneShot2.body as { id: string }).id,
      );
      assert.equal(deliveredIds.length, 4);
    } finally {
      store.close();
    }
  });

  it('replays accepted and opened events with 200 without re-delivering or consuming quota', async () => {
    const store = new EventStore(makeStateDir());
    try {
      const caller = makeCaller({ callerId: 'ci-replay' });
      let deliverCalls = 0;

      const service = new SubmissionService({
        eventStore: store,
        deliver: async () => {
          deliverCalls += 1;
        },
        clock: () => BASE_NOW_MS,
      });

      const first = await service.submitNotification(
        caller,
        { title: 'Build OK', body: 'Green', eventKey: 'build-1' },
        BASE_NOW_MS,
      );
      assert.equal(first.status, 201);
      const id = (first.body as { id: string }).id;
      assert.equal(deliverCalls, 1);

      // Replay while accepted: must not deliver or consume quota (remaining stays 2)
      for (let i = 0; i < 5; i += 1) {
        const replay = await service.submitNotification(
          caller,
          { title: 'Build OK', body: 'Green', eventKey: 'build-1' },
          BASE_NOW_MS + 100,
        );
        assert.equal(replay.status, 200);
        const body = replay.body as {
          id: string;
          status: string;
          acceptedAt: string | null;
          openedAt: string | null;
          rateLimit: RateLimitSnapshot;
        };
        assert.equal(body.id, id);
        assert.equal(body.status, 'accepted');
        assert.equal(body.acceptedAt, new Date(BASE_NOW_MS).toISOString());
        assert.equal(body.openedAt, null);
        assert.equal(body.rateLimit.remaining, 2);
      }
      assert.equal(deliverCalls, 1);

      // Mark opened in store and replay again
      const openedAtIso = new Date(BASE_NOW_MS + 5_000).toISOString();
      store.markOpened(id, openedAtIso);

      const replayOpened = await service.submitNotification(
        caller,
        { title: 'Changed', body: 'Ignored', eventKey: 'build-1' },
        BASE_NOW_MS + 6_000,
      );
      assert.equal(replayOpened.status, 200);
      const openedBody = replayOpened.body as {
        id: string;
        status: string;
        acceptedAt: string | null;
        openedAt: string | null;
        rateLimit: RateLimitSnapshot;
      };
      assert.equal(openedBody.id, id);
      assert.equal(openedBody.status, 'opened');
      assert.equal(openedBody.openedAt, openedAtIso);
      assert.equal(openedBody.rateLimit.remaining, 2);
      assert.equal(deliverCalls, 1);
    } finally {
      store.close();
    }
  });

  it('retries failed events using original stored snapshot and re-checks current policy', async () => {
    const store = new EventStore(makeStateDir());
    try {
      let policy: CallerPolicy = {
        allowedSources: ['deploy-bot', 'release-pipe'],
        maxSeverity: 'critical',
        allowSilentCritical: true,
        allowAttachments: true,
        allowedAttachmentTypes: ['image/png'],
      };
      let currentCaller = makeCaller({ callerId: 'deploy-bot', policy });
      let shouldFailDelivery = true;
      const deliveredEvents: StoredEvent[] = [];

      const service = new SubmissionService({
        eventStore: store,
        deliver: async (event) => {
          deliveredEvents.push(event);
          if (shouldFailDelivery) {
            throw new Error('push transport down');
          }
        },
        clock: () => BASE_NOW_MS,
      });

      // 1. Initial submission fails delivery -> persisted as 'failed'
      const first = await service.submitNotification(
        currentCaller,
        {
          title: 'Original Critical Title',
          body: 'Original Critical Body',
          source: 'release-pipe',
          severity: 'critical',
          silent: false,
          eventKey: 'incident-99',
          attachments: [
            {
              filename: 'graph.png',
              mimeType: 'image/png',
              contentBase64: makeValidPngBase64(),
            },
          ],
        },
        BASE_NOW_MS,
      );
      assert.equal(first.status, 503);
      assert.deepEqual(first.body, {
        error: 'delivery_failed',
        code: 'delivery_failed',
        rateLimit: {
          scope: 'plugin',
          limit: 3,
          remaining: 2,
          resetAt: new Date(BASE_NOW_MS + 12_000).toISOString(),
        },
      });
      const storedOriginal = store.getByOwnerAndKey(currentCaller.ownerId, 'incident-99')!;
      assert.equal(storedOriginal.status, 'failed');
      assert.equal(storedOriginal.title, 'Original Critical Title');

      // 2. Tighten maxSeverity to 'warning' -> retry with downgraded payload ('info') MUST still
      // fail 403 because re-authorization checks the stored original 'critical' snapshot!
      policy = { ...policy, maxSeverity: 'warning' };
      currentCaller = { ...currentCaller, policy: resolveCallerPolicy('deploy-bot', policy) };

      const blockedRetry = await service.submitNotification(
        currentCaller,
        {
          title: 'Modified Title Should Be Ignored',
          body: 'Modified Body Should Be Ignored',
          source: 'deploy-bot',
          severity: 'info',
          eventKey: 'incident-99',
        },
        BASE_NOW_MS + 1_000,
      );
      assert.equal(blockedRetry.status, 403);
      assert.equal((blockedRetry.body as { code: string }).code, 'forbidden_severity');
      // Failed 403 re-auth must NOT consume quota (remaining stays 2) or call deliver
      assert.equal(service.rateLimiter.peek(currentCaller.callerId, BASE_NOW_MS + 1_000).remaining, 2);
      assert.equal(deliveredEvents.length, 1);

      // Also verify source tightening and attachment tightening are enforced on stored snapshot
      policy = { ...policy, maxSeverity: 'critical', allowedSources: ['deploy-bot'] };
      currentCaller = { ...currentCaller, policy: resolveCallerPolicy('deploy-bot', policy) };
      const blockedSource = await service.submitNotification(
        currentCaller,
        { title: 'Ignored', body: 'Ignored', source: 'deploy-bot', eventKey: 'incident-99' },
        BASE_NOW_MS + 1_500,
      );
      assert.equal(blockedSource.status, 403);
      assert.equal((blockedSource.body as { code: string }).code, 'forbidden_source');

      policy = {
        ...policy,
        allowedSources: ['deploy-bot', 'release-pipe'],
        allowAttachments: false,
        allowedAttachmentTypes: [],
      };
      currentCaller = { ...currentCaller, policy: resolveCallerPolicy('deploy-bot', policy) };
      const blockedAtt = await service.submitNotification(
        currentCaller,
        { title: 'Ignored', body: 'Ignored', eventKey: 'incident-99' },
        BASE_NOW_MS + 1_600,
      );
      assert.equal(blockedAtt.status, 403);
      assert.equal((blockedAtt.body as { code: string }).code, 'forbidden_attachment');

      // 3. Restore policy and allow delivery -> retry succeeds using ORIGINAL snapshot
      policy = {
        allowedSources: ['deploy-bot', 'release-pipe'],
        maxSeverity: 'critical',
        allowSilentCritical: false,
        allowAttachments: true,
        allowedAttachmentTypes: ['image/png'],
      };
      currentCaller = { ...currentCaller, policy: resolveCallerPolicy('deploy-bot', policy) };
      shouldFailDelivery = false;

      const retried = await service.submitNotification(
        currentCaller,
        {
          title: 'Overwritten Retry Title',
          body: 'Overwritten Retry Body',
          severity: 'info',
          eventKey: 'incident-99',
        },
        BASE_NOW_MS + 2_000,
      );
      assert.equal(retried.status, 200);
      assert.equal(deliveredEvents.length, 2);
      assert.equal(deliveredEvents[1]!.id, storedOriginal.id);
      assert.equal(deliveredEvents[1]!.title, 'Original Critical Title');
      assert.equal(deliveredEvents[1]!.body, 'Original Critical Body');
      assert.equal(deliveredEvents[1]!.severity, 'critical');
      assert.equal(deliveredEvents[1]!.source, 'release-pipe');

      const retriedBody = retried.body as { id: string; status: string; acceptedAt: string; rateLimit: RateLimitSnapshot };
      assert.equal(retriedBody.id, storedOriginal.id);
      assert.equal(retriedBody.status, 'accepted');
      assert.equal(retriedBody.acceptedAt, new Date(BASE_NOW_MS + 2_000).toISOString());
      assert.equal(retriedBody.rateLimit.remaining, 1);

      // 4. Verify allowSilentCritical enforcement on retry of silent critical failed event
      policy = { ...policy, allowSilentCritical: true };
      currentCaller = { ...currentCaller, policy: resolveCallerPolicy('deploy-bot', policy) };
      const silentCritService = new SubmissionService({
        eventStore: store,
        rateLimiter: new RateLimiter({ callerCapacity: 1, clock: () => BASE_NOW_MS }),
        deliver: async () => {},
        clock: () => BASE_NOW_MS,
      });
      // Exhaust quota first so silent critical stays 'failed'
      await silentCritService.submitNotification(
        currentCaller,
        { title: 'Warmup', body: 'ok', eventKey: 'warmup-1' },
        BASE_NOW_MS,
      );
      const rateLimitedSilentCrit = await silentCritService.submitNotification(
        currentCaller,
        {
          title: 'Silent Critical',
          body: 'Needs retry',
          severity: 'critical',
          silent: true,
          eventKey: 'silent-crit-1',
        },
        BASE_NOW_MS,
      );
      assert.equal(rateLimitedSilentCrit.status, 429);
      assert.equal(store.getByOwnerAndKey(currentCaller.ownerId, 'silent-crit-1')?.status, 'failed');

      // Tighten allowSilentCritical -> false before retry
      policy = { ...policy, allowSilentCritical: false };
      currentCaller = { ...currentCaller, policy: resolveCallerPolicy('deploy-bot', policy) };
      const deniedSilentRetry = await silentCritService.submitNotification(
        currentCaller,
        {
          title: 'Silent Critical',
          body: 'Needs retry',
          severity: 'critical',
          silent: false,
          eventKey: 'silent-crit-1',
        },
        BASE_NOW_MS + 12_000,
      );
      assert.equal(deniedSilentRetry.status, 403);
      assert.equal((deniedSilentRetry.body as { code: string }).code, 'forbidden_silent_critical');
    } finally {
      store.close();
    }
  });

  it('consumes quota on silent submissions without calling deliver and removes rate-limited one-shot rows immediately', async () => {
    const store = new EventStore(makeStateDir());
    try {
      const caller = makeCaller({ callerId: 'silent-caller' });
      let deliverCount = 0;

      const service = new SubmissionService({
        eventStore: store,
        deliver: async () => {
          deliverCount += 1;
        },
        clock: () => BASE_NOW_MS,
      });

      // 3 silent submissions consume all 3 per-caller tokens without calling deliver()
      for (let i = 1; i <= 3; i += 1) {
        const res = await service.submitNotification(
          caller,
          { title: `Silent ${i}`, body: 'Quiet inbox item', silent: true },
          BASE_NOW_MS,
        );
        assert.equal(res.status, 201);
        const body = res.body as { status: string; rateLimit: RateLimitSnapshot };
        assert.equal(body.status, 'accepted');
        assert.equal(body.rateLimit.remaining, 3 - i);
      }
      assert.equal(deliverCount, 0);

      // 4th one-shot submission is rate-limited (429) and MUST be removed immediately from failed backlog
      const limitedOneShot = await service.submitNotification(
        caller,
        { title: 'Dropped one-shot', body: 'Rate limited' },
        BASE_NOW_MS,
      );
      assert.equal(limitedOneShot.status, 429);
      assert.equal(limitedOneShot.headers?.['Retry-After'], '12');
      assert.equal((limitedOneShot.body as { code: string }).code, 'rate_limited');
      assert.equal(store.getFailedBacklogCounts(caller.ownerId).oneShotCaller, 0);

      // Explicit-key rate-limited submission stays in failed backlog for retry
      const limitedExplicit = await service.submitNotification(
        caller,
        { title: 'Queued explicit', body: 'Keep for retry', eventKey: 'keep-me' },
        BASE_NOW_MS,
      );
      assert.equal(limitedExplicit.status, 429);
      assert.equal(store.getFailedBacklogCounts(caller.ownerId).explicitCaller, 1);
    } finally {
      store.close();
    }
  });

  it('enforces failed backlog caps (200/1000 explicit, 50/200 one-shot) and reclaims expired 5-minute one-shot rows first', async () => {
    const store = new EventStore(makeStateDir());
    try {
      const callerA = makeCaller({ callerId: 'cap-a' });
      const callers = Array.from({ length: 6 }, (_, idx) => makeCaller({ callerId: `cap-${idx}` }));

      const service = new SubmissionService({
        eventStore: store,
        rateLimiter: new RateLimiter({
          globalCapacity: 10_000,
          callerCapacity: 10_000,
          clock: () => BASE_NOW_MS,
        }),
        deliver: async () => {
          throw new Error('always fail');
        },
        clock: () => BASE_NOW_MS,
      });

      // 1. Seed 50 fresh one-shot failed rows for callerA (< 5 minutes old)
      for (let i = 0; i < 50; i += 1) {
        const res = await service.submitNotification(
          callerA,
          { title: `OneShot ${i}`, body: 'Body' },
          BASE_NOW_MS,
        );
        assert.equal(res.status, 503);
        assert.equal((res.body as { code: string }).code, 'delivery_failed');
      }
      assert.equal(store.getFailedBacklogCounts(callerA.ownerId).oneShotCaller, 50);

      // 51st fresh one-shot fails with 503 storage_capacity_reached
      const oneShotOverPerCaller = await service.submitNotification(
        callerA,
        { title: 'OneShot 51', body: 'Body' },
        BASE_NOW_MS + 60_000,
      );
      assert.equal(oneShotOverPerCaller.status, 503);
      assert.equal((oneShotOverPerCaller.body as { code: string }).code, 'storage_capacity_reached');
      assert.ok((oneShotOverPerCaller.body as { rateLimit: RateLimitSnapshot }).rateLimit);

      // Advance > 5 minutes -> expired one-shot rows are reclaimed BEFORE admitting new one-shot event
      const after5Min = BASE_NOW_MS + ONE_SHOT_FAILED_RETENTION_MS + 1;
      const reclaimedAdmission = await service.submitNotification(
        callerA,
        { title: 'After 5 min', body: 'Should reclaim expired rows' },
        after5Min,
      );
      assert.equal(reclaimedAdmission.status, 503);
      assert.equal((reclaimedAdmission.body as { code: string }).code, 'delivery_failed');
      assert.equal(store.getFailedBacklogCounts(callerA.ownerId).oneShotCaller, 1);

      // Clean that 1 row for clean global 200 one-shot test
      store.purgeExpiredEvents(
        new Date(after5Min).toISOString(),
        new Date(after5Min + 1).toISOString(),
      );
      assert.equal(store.getFailedBacklogCounts().oneShotGlobal, 0);

      // 2. Global one-shot cap: 4 callers * 50 = 200 global
      const tGlobal = after5Min + 10_000;
      for (let c = 0; c < 4; c += 1) {
        for (let i = 0; i < 50; i += 1) {
          const res = await service.submitNotification(
            callers[c]!,
            { title: `G-OS ${c}-${i}`, body: 'Body' },
            tGlobal,
          );
          assert.equal(res.status, 503);
          assert.equal((res.body as { code: string }).code, 'delivery_failed');
        }
      }
      assert.equal(store.getFailedBacklogCounts().oneShotGlobal, 200);

      // 5th caller with 0 one-shot rows is rejected by global 200 one-shot cap
      const oneShotOverGlobal = await service.submitNotification(
        callers[4]!,
        { title: 'Over global one-shot', body: 'Body' },
        tGlobal + 1_000,
      );
      assert.equal(oneShotOverGlobal.status, 503);
      assert.equal((oneShotOverGlobal.body as { code: string }).code, 'storage_capacity_reached');

      // 3. Explicit-key cap (200/caller, 1000/global) is independent of one-shot cap
      for (let i = 0; i < 200; i += 1) {
        const res = await service.submitNotification(
          callers[0]!,
          { title: `Exp ${i}`, body: 'Body', eventKey: `exp-0-${i}` },
          tGlobal,
        );
        assert.equal(res.status, 503);
        assert.equal((res.body as { code: string }).code, 'delivery_failed');
      }

      // 201st NEW explicit-key event for callers[0] -> 503 storage_capacity_reached
      const expOverCaller = await service.submitNotification(
        callers[0]!,
        { title: 'Exp 201', body: 'Body', eventKey: 'exp-0-new' },
        tGlobal,
      );
      assert.equal(expOverCaller.status, 503);
      assert.equal((expOverCaller.body as { code: string }).code, 'storage_capacity_reached');

      // Fill remaining 4 callers to reach 1,000 global explicit-key failed rows (5 * 200 = 1,000)
      for (let c = 1; c < 5; c += 1) {
        for (let i = 0; i < 200; i += 1) {
          const res = await service.submitNotification(
            callers[c]!,
            { title: `Exp ${c}-${i}`, body: 'Body', eventKey: `exp-${c}-${i}` },
            tGlobal,
          );
          assert.equal(res.status, 503);
          assert.equal((res.body as { code: string }).code, 'delivery_failed');
        }
      }
      assert.equal(store.getFailedBacklogCounts().explicitGlobal, 1_000);

      // 6th caller with 0 explicit rows cannot admit a NEW explicit event when global=1,000
      const expOverGlobal = await service.submitNotification(
        callers[5]!,
        { title: 'Exp global overflow', body: 'Body', eventKey: 'exp-5-0' },
        tGlobal,
      );
      assert.equal(expOverGlobal.status, 503);
      assert.equal((expOverGlobal.body as { code: string }).code, 'storage_capacity_reached');

      // YET explicit retry of an ALREADY-STORED failed event STILL succeeds even while global=1,000 & caller=200!
      const retryService = new SubmissionService({
        eventStore: store,
        rateLimiter: new RateLimiter({ clock: () => tGlobal }),
        deliver: async () => {},
        clock: () => tGlobal,
      });
      const retryExisting = await retryService.submitNotification(
        callers[0]!,
        { title: 'Ignored', body: 'Ignored', eventKey: 'exp-0-0' },
        tGlobal,
      );
      assert.equal(retryExisting.status, 200);
      assert.equal((retryExisting.body as { status: string }).status, 'accepted');
      assert.equal(store.getFailedBacklogCounts().explicitGlobal, 999);
    } finally {
      store.close();
    }
  });

  it('returns fixed allowlist DTO for owner status query and identical 404 for unknown, cross-caller, or revoked caller', async () => {
    const store = new EventStore(makeStateDir());
    try {
      const tokenA = makeToken('key_a', 'secret_owner_a');
      const tokenB = makeToken('key_b', 'secret_owner_b');
      let config = makeConfigFromCallers([
        { callerId: 'owner-a', keyId: 'key_a', token: tokenA },
        { callerId: 'owner-b', keyId: 'key_b', token: tokenB },
      ]);
      const callerA = makeCaller({ callerId: 'owner-a', keyId: 'key_a', token: tokenA });
      const callerB = makeCaller({ callerId: 'owner-b', keyId: 'key_b', token: tokenB });

      const service = new SubmissionService({
        eventStore: store,
        getConfig: () => config,
        deliver: async () => {},
        clock: () => BASE_NOW_MS,
      });

      const created = await service.submitNotification(
        callerA,
        {
          title: 'Private Title',
          body: 'Private Body',
          eventKey: 'status-test-1',
        },
        BASE_NOW_MS,
      );
      assert.equal(created.status, 201);
      const eventId = (created.body as { id: string }).id;

      // Owner gets 200 with strict allowlist DTO and zero quota consumption
      const ownerStatus = service.getNotificationStatus(callerA, eventId, BASE_NOW_MS + 500);
      assert.equal(ownerStatus.status, 200);
      const dto = ownerStatus.body as Record<string, unknown>;
      assert.deepEqual(Object.keys(dto).sort(), ['acceptedAt', 'id', 'openedAt', 'rateLimit', 'status']);
      assert.equal(dto.id, eventId);
      assert.equal(dto.status, 'accepted');
      assert.equal(dto.acceptedAt, new Date(BASE_NOW_MS).toISOString());
      assert.equal(dto.openedAt, null);
      assert.equal((dto.rateLimit as RateLimitSnapshot).remaining, 2);
      assert.equal('title' in dto, false);
      assert.equal('body' in dto, false);
      assert.equal('attachments' in dto, false);
      assert.equal('inboxUnread' in dto, false);

      // Cross-caller and unknown UUID return identical 404 { error: 'not_found' }
      const crossCallerStatus = service.getNotificationStatus(callerB, eventId, BASE_NOW_MS + 500);
      const unknownStatus = service.getNotificationStatus(
        callerA,
        '00000000-0000-4000-8000-000000000000',
        BASE_NOW_MS + 500,
      );
      assert.equal(crossCallerStatus.status, 404);
      assert.equal(unknownStatus.status, 404);
      assert.deepEqual(crossCallerStatus.body, { error: 'not_found' });
      assert.deepEqual(unknownStatus.body, { error: 'not_found' });

      // Revoking callerA's key in active config causes canAccessCallerData to deny -> identical 404
      config = makeConfigFromCallers([
        {
          callerId: 'owner-a',
          keyId: 'key_a',
          token: tokenA,
          revokedAt: new Date(BASE_NOW_MS + 1_000).toISOString(),
        },
        { callerId: 'owner-b', keyId: 'key_b', token: tokenB },
      ]);
      const revokedStatus = service.getNotificationStatus(callerA, eventId, BASE_NOW_MS + 1_000);
      assert.equal(revokedStatus.status, 404);
      assert.deepEqual(revokedStatus.body, { error: 'not_found' });
    } finally {
      store.close();
    }
  });

  it('integrates cleanly with SubmitHttpServer over HTTP/1.1', async () => {
    const store = new EventStore(makeStateDir());
    const tokenA = makeToken('http_a', 'http_secret_alpha');
    const tokenB = makeToken('http_b', 'http_secret_beta');
    const config = makeConfigFromCallers([
      { callerId: 'http-a', keyId: 'http_a', token: tokenA },
      { callerId: 'http-b', keyId: 'http_b', token: tokenB },
    ]);
    let nowMs = BASE_NOW_MS;
    const deliveredIds: string[] = [];

    const service = new SubmissionService({
      eventStore: store,
      getConfig: () => config,
      rateLimiter: new RateLimiter({ clock: () => nowMs }),
      deliver: async (event) => {
        deliveredIds.push(event.id);
      },
      clock: () => nowMs,
    });

    const server = createSubmitServer({
      host: '127.0.0.1',
      port: 0,
      authenticator: new CallerAuthenticator(config),
      ...service.toHttpHandlers(),
    });

    try {
      const addr = await server.listen();
      const baseUrl = `http://${addr.host}:${addr.port}`;

      const postRes = await fetch(`${baseUrl}/v1/notifications`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          title: 'HTTP Submit',
          body: 'Via SubmitHttpServer',
          eventKey: 'http-k1',
        }),
      });
      assert.equal(postRes.status, 201);
      const created = (await postRes.json()) as { id: string; status: string; rateLimit: RateLimitSnapshot };
      assert.equal(created.status, 'accepted');
      assert.equal(created.rateLimit.remaining, 2);
      assert.deepEqual(deliveredIds, [created.id]);

      const getOwner = await fetch(`${baseUrl}/v1/notifications/${created.id}`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      assert.equal(getOwner.status, 200);
      const statusBody = (await getOwner.json()) as Record<string, unknown>;
      assert.deepEqual(Object.keys(statusBody).sort(), ['acceptedAt', 'id', 'openedAt', 'rateLimit', 'status']);

      const getCross = await fetch(`${baseUrl}/v1/notifications/${created.id}`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      assert.equal(getCross.status, 404);
      assert.deepEqual(await getCross.json(), { error: 'not_found' });

      // Exhaust caller http-a (2 remaining tokens) then hit 429 with Retry-After header
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${baseUrl}/v1/notifications`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenA}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title: `Fill ${i}`, body: 'Body' }),
        });
        assert.equal(res.status, 201);
      }

      const rateLimited = await fetch(`${baseUrl}/v1/notifications`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenA}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'Over limit', body: 'Body' }),
      });
      assert.equal(rateLimited.status, 429);
      assert.equal(rateLimited.headers.get('retry-after'), '12');
      const limitedBody = (await rateLimited.json()) as { code: string; rateLimit: RateLimitSnapshot };
      assert.equal(limitedBody.code, 'rate_limited');
      assert.equal(limitedBody.rateLimit.scope, 'plugin');
      assert.equal(limitedBody.rateLimit.remaining, 0);
    } finally {
      await server.close();
      store.close();
    }
  });
});
