import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  EventStore,
  GENERIC_SENSITIVE_PUSH_BODY,
  GENERIC_SENSITIVE_PUSH_TITLE,
  MAX_PUSH_BODY_PREVIEW_CHARS,
  RateLimiter,
  SubmissionService,
  buildNativeNotificationPayload,
  createOrcaDeliveryAdapter,
  deriveCallerOwnerId,
  hashSubmissionToken,
  resolveCallerPolicy,
  type AuthenticatedCaller,
  type CallerPolicy,
  type DeliveryResult,
  type OrcaWorkerContext,
  type StoredEvent,
} from '../../src/index.ts';

const BASE_NOW_MS = Date.parse('2026-12-30T12:00:00.000Z');
const TEMP_DIRS: string[] = [];

function makeStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-native-delivery-test-'));
  fs.chmodSync(dir, 0o700);
  TEMP_DIRS.push(dir);
  return dir;
}

function makeCaller(options: {
  callerId?: string;
  policy?: CallerPolicy;
} = {}): AuthenticatedCaller {
  const callerId = options.callerId ?? 'ci-notifier';
  const keyId = `k_${callerId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const token = `pn_${keyId}.${'secret_value'.padEnd(32, '0')}`;
  const tokenHash = hashSubmissionToken(token);
  return {
    callerId,
    keyId,
    ownerId: deriveCallerOwnerId(callerId, { id: keyId, tokenHash }),
    policy: resolveCallerPolicy(callerId, options.policy),
    maxBodyBytes: 256 * 1024,
  };
}

function makeStoredEvent(overrides: Partial<StoredEvent> = {}): StoredEvent {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    ownerId: 'owner-1',
    idempotencyKey: 'key-1',
    explicitEventKey: true,
    source: 'build-pipeline',
    severity: 'warning',
    title: 'Build warning',
    body: 'Check output logs',
    sensitive: false,
    silent: false,
    tags: ['ci', 'release'],
    clickBehavior: 'details',
    attachments: [
      {
        id: 'att-1',
        filename: 'build.log',
        mimeType: 'text/plain',
        sizeBytes: 128,
        sha256: 'abc123',
        storedPath: 'attachments/private/build.log',
      },
    ],
    conversationId: null,
    conversationTarget: null,
    conversationPrompt: null,
    customPrompt: false,
    createdAt: '2026-12-30T12:00:00.000Z',
    status: 'failed',
    acceptedAt: null,
    openedAt: null,
    inboxUnread: false,
    inboxVersion: 0,
    inboxAt: null,
    ...overrides,
  };
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('buildNativeNotificationPayload', () => {
  it('truncates standard bodies UTF-16-safely at 120 code units without splitting surrogate pairs and omits attachments/paths', async () => {
    // 118 ASCII chars + 2-unit surrogate emoji = 120 units + trailing 'x' = 121 units
    const bodyWithBoundaryEmoji = `${'a'.repeat(118)}😀x`;
    const event = makeStoredEvent({
      title: 'Release Alert',
      body: bodyWithBoundaryEmoji,
      sensitive: false,
    });

    const payload = buildNativeNotificationPayload(event);
    assert.deepEqual(Object.keys(payload).sort(), ['body', 'title']);
    assert.equal(payload.title, 'Release Alert');
    assert.ok(payload.body.length <= MAX_PUSH_BODY_PREVIEW_CHARS);
    assert.equal(payload.body, `${'a'.repeat(118)}…`);
    assert.equal(hasLoneSurrogate(payload.body), false);
    assert.equal('attachments' in payload, false);
    assert.equal('storedPath' in payload, false);

    // Also verify exact 120-unit surrogate boundary is preserved without truncation
    const exact120 = `${'b'.repeat(118)}🚀`;
    const exactPayload = buildNativeNotificationPayload(
      makeStoredEvent({ title: 'Exact', body: exact120 }),
    );
    assert.equal(exactPayload.body, exact120);
    assert.equal(exactPayload.body.length, 120);

    // Verify adapter passes only sanitized { title, body } to notifications.show
    const calls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const orca: OrcaWorkerContext = {
      host: {
        has: (method) => method === 'notifications.show',
        async call<T = unknown>(method: string, params?: Record<string, unknown>) {
          calls.push({ method, params });
          return { delivered: true } as T;
        },
      },
    };
    const deliver = createOrcaDeliveryAdapter(orca);
    const outcome = await deliver(event);
    assert.equal(outcome?.outcome, 'sent');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, 'notifications.show');
    assert.deepEqual(calls[0]!.params, {
      title: 'Release Alert',
      body: `${'a'.repeat(118)}…`,
    });
    assert.equal(JSON.stringify(calls[0]!.params).includes('build.log'), false);
    assert.equal(JSON.stringify(calls[0]!.params).includes('attachments/private'), false);
  });

  it('replaces sensitive notifications with generic push copy and exposes no event content', async () => {
    const sensitiveEvent = makeStoredEvent({
      title: 'Secret Prod Token Expiry',
      body: 'Rotate token for billing service immediately',
      source: 'internal-secrets',
      tags: ['confidential', 'billing'],
      sensitive: true,
    });

    const payload = buildNativeNotificationPayload(sensitiveEvent);
    assert.deepEqual(payload, {
      title: GENERIC_SENSITIVE_PUSH_TITLE,
      body: GENERIC_SENSITIVE_PUSH_BODY,
    });
    assert.equal(GENERIC_SENSITIVE_PUSH_TITLE, 'Orca Notify Inbox');
    assert.equal(GENERIC_SENSITIVE_PUSH_BODY, 'Open Orca to view this notification.');

    const calls: Array<Record<string, unknown> | undefined> = [];
    const orca: OrcaWorkerContext = {
      host: {
        has: (method) => method === 'notifications.show',
        async call<T = unknown>(_method: string, params?: Record<string, unknown>) {
          calls.push(params);
          return { delivered: true } as T;
        },
      },
    };
    const deliver = createOrcaDeliveryAdapter(orca);
    await deliver(sensitiveEvent);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], {
      title: 'Orca Notify Inbox',
      body: 'Open Orca to view this notification.',
    });
    const serialized = JSON.stringify(calls[0]);
    assert.equal(serialized.includes('Secret Prod Token Expiry'), false);
    assert.equal(serialized.includes('billing service'), false);
    assert.equal(serialized.includes('internal-secrets'), false);
    assert.equal(serialized.includes('confidential'), false);
    assert.equal(serialized.includes('build.log'), false);
  });
});

describe('createOrcaDeliveryAdapter and SubmissionService native delivery integration', () => {
  it('routes silent events straight to accepted unread inbox without calling notifications.show while consuming quota', async () => {
    const store = new EventStore(makeStateDir());
    try {
      const calls: unknown[] = [];
      const orca: OrcaWorkerContext = {
        host: {
          has: (method) => method === 'notifications.show',
          async call<T = unknown>(method: string, params?: Record<string, unknown>) {
            calls.push({ method, params });
            return { delivered: true } as T;
          },
        },
      };

      const caller = makeCaller({ callerId: 'silent-job' });
      const service = new SubmissionService({
        eventStore: store,
        deliver: createOrcaDeliveryAdapter(orca),
        rateLimiter: new RateLimiter({ clock: () => BASE_NOW_MS }),
        clock: () => BASE_NOW_MS,
      });

      const res = await service.submitNotification(caller, {
        title: 'Nightly index complete',
        body: 'Indexed 420 documents',
        silent: true,
        eventKey: 'nightly-1',
      });

      assert.equal(res.status, 201);
      assert.equal(calls.length, 0);

      const body = res.body as {
        id: string;
        status: string;
        acceptedAt: string | null;
        rateLimit: { remaining: number };
      };
      assert.equal(body.status, 'accepted');
      assert.equal(body.acceptedAt, new Date(BASE_NOW_MS).toISOString());
      assert.equal(body.rateLimit.remaining, 2);

      const inbox = store.listVisibleInbox({ filter: 'unread', ownerId: caller.ownerId });
      assert.equal(inbox.items.length, 1);
      assert.equal(inbox.items[0]!.id, body.id);
      assert.equal(inbox.items[0]!.inboxUnread, true);
      assert.equal(inbox.items[0]!.silent, true);
    } finally {
      store.close();
    }
  });

  it('treats { delivered: false } as hostAccepted=true (201 accepted), avoids replay duplication, and keeps mobileReceipt unconfirmed', async () => {
    const store = new EventStore(makeStateDir());
    try {
      let showCalls = 0;
      const observedOutcomes: Array<{ eventId: string; outcome: DeliveryResult }> = [];
      const orca: OrcaWorkerContext = {
        host: {
          has: (method) => method === 'notifications.show',
          async call<T = unknown>() {
            showCalls += 1;
            // Headless Electron Serve: local desktop banner is false, remote relay still runs
            return { delivered: false } as T;
          },
        },
      };

      const adapter = createOrcaDeliveryAdapter(orca, {
        onDeliveryOutcome: (eventId, outcome) => {
          observedOutcomes.push({ eventId, outcome });
        },
      });
      const caller = makeCaller({ callerId: 'headless-svc' });
      const service = new SubmissionService({
        eventStore: store,
        deliver: adapter,
        clock: () => BASE_NOW_MS,
      });

      const first = await service.submitNotification(caller, {
        title: 'Job finished',
        body: 'Artifact ready',
        eventKey: 'job-99',
      });
      assert.equal(first.status, 201);
      assert.equal((first.body as { status: string }).status, 'accepted');
      assert.equal(showCalls, 1);
      assert.equal(observedOutcomes.length, 1);
      assert.deepEqual(observedOutcomes[0]!.outcome, {
        outcome: 'sent',
        hostAccepted: true,
        desktopDisplayed: false,
        mobileReceipt: 'unconfirmed',
      });

      // Replay with same eventKey must return 200 without re-invoking notifications.show
      const replay = await service.submitNotification(caller, {
        title: 'Job finished',
        body: 'Artifact ready',
        eventKey: 'job-99',
      });
      assert.equal(replay.status, 200);
      assert.equal((replay.body as { id: string }).id, (first.body as { id: string }).id);
      assert.equal(showCalls, 1);
    } finally {
      store.close();
    }
  });

  it('never equates { delivered: true } with mobile receipt', async () => {
    const orca: OrcaWorkerContext = {
      host: {
        has: (method) => method === 'notifications.show',
        async call<T = unknown>() {
          return { delivered: true } as T;
        },
      },
    };
    const adapter = createOrcaDeliveryAdapter(orca);
    const result = await adapter(makeStoredEvent());

    assert.deepEqual(result, {
      outcome: 'sent',
      hostAccepted: true,
      desktopDisplayed: true,
      mobileReceipt: 'unconfirmed',
    });
  });

  it('maps host rate-limit errors to 429 rate_limited without blind retries and cleans up one-shot rows', async () => {
    const store = new EventStore(makeStateDir());
    try {
      let mode: 'rate_limited_code' | 'too_many_requests' | 'status_429' = 'rate_limited_code';
      let calls = 0;

      const orca: OrcaWorkerContext = {
        host: {
          has: (method) => method === 'notifications.show',
          async call() {
            calls += 1;
            if (mode === 'rate_limited_code') {
              throw Object.assign(new Error('Throttle active'), {
                code: 'rate_limited',
                retryAfterSeconds: 7,
              });
            }
            if (mode === 'too_many_requests') {
              throw Object.assign(new Error('Too many requests'), {
                code: 'too_many_requests',
              });
            }
            throw Object.assign(new Error('HTTP 429'), {
              status: 429,
              retryAfterSeconds: 12,
            });
          },
        },
      };

      const caller = makeCaller({ callerId: 'burst-caller' });
      const service = new SubmissionService({
        eventStore: store,
        deliver: createOrcaDeliveryAdapter(orca),
        rateLimiter: new RateLimiter({
          globalCapacity: 20,
          callerCapacity: 10,
          clock: () => BASE_NOW_MS,
        }),
        clock: () => BASE_NOW_MS,
      });

      // 1. One-shot event hits rate_limited with retryAfterSeconds -> 429 and deleted immediately
      const res1 = await service.submitNotification(caller, {
        title: 'One-shot alert',
        body: 'Rate limited on host',
      });
      assert.equal(res1.status, 429);
      assert.equal(res1.headers?.['Retry-After'], '7');
      assert.deepEqual(res1.body, {
        error: 'rate_limited',
        code: 'rate_limited',
        retryAfterSeconds: 7,
        rateLimit: (res1.body as { rateLimit: unknown }).rateLimit,
      });
      assert.equal(calls, 1);
      assert.equal(store.getFailedBacklogCounts(caller.ownerId).oneShotCaller, 0);

      // 2. too_many_requests without retryAfterSeconds -> 429 without Retry-After
      mode = 'too_many_requests';
      const res2 = await service.submitNotification(caller, {
        title: 'Explicit alert',
        body: 'Retryable later',
        eventKey: 'explicit-rl-1',
      });
      assert.equal(res2.status, 429);
      assert.equal(res2.headers?.['Retry-After'], undefined);
      assert.equal((res2.body as { code: string }).code, 'rate_limited');
      assert.equal(calls, 2);
      assert.equal(store.getFailedBacklogCounts(caller.ownerId).explicitCaller, 1);

      // 3. status === 429
      mode = 'status_429';
      const res3 = await service.submitNotification(caller, {
        title: 'Another one-shot',
        body: 'Status 429',
      });
      assert.equal(res3.status, 429);
      assert.equal(res3.headers?.['Retry-After'], '12');
      assert.equal(calls, 3);
    } finally {
      store.close();
    }
  });

  it('maps host unavailable, transport error, and hung timeout to 503 delivery_failed leaving explicit-key events retryable', async () => {
    const store = new EventStore(makeStateDir());
    try {
      const caller = makeCaller({ callerId: 'retry-caller' });

      // 1. Missing notifications.show capability -> host_unavailable -> 503 delivery_failed
      const unavailableService = new SubmissionService({
        eventStore: store,
        deliver: createOrcaDeliveryAdapter({
          host: {
            has: () => false,
            async call() {
              throw new Error('should not be called');
            },
          },
        }),
        clock: () => BASE_NOW_MS,
      });

      const resUnavailable = await unavailableService.submitNotification(caller, {
        title: 'Deploy failed',
        body: 'Migration error',
        eventKey: 'deploy-fail-1',
      });
      assert.equal(resUnavailable.status, 503);
      assert.deepEqual(resUnavailable.body, {
        error: 'delivery_failed',
        code: 'delivery_failed',
        rateLimit: (resUnavailable.body as { rateLimit: unknown }).rateLimit,
      });

      const storedAfterUnavailable = store.getByOwnerAndKey(caller.ownerId, 'deploy-fail-1');
      assert.ok(storedAfterUnavailable);
      assert.equal(storedAfterUnavailable.status, 'failed');

      // 2. Host transport error -> 503 delivery_failed (no blind retry)
      let failCalls = 0;
      const transportErrorService = new SubmissionService({
        eventStore: store,
        deliver: createOrcaDeliveryAdapter({
          host: {
            has: (method) => method === 'notifications.show',
            async call() {
              failCalls += 1;
              throw new Error('IPC socket closed');
            },
          },
        }),
        clock: () => BASE_NOW_MS + 1_000,
      });

      const resTransport = await transportErrorService.submitNotification(caller, {
        title: 'Deploy failed',
        body: 'Migration error',
        eventKey: 'deploy-fail-1',
      });
      assert.equal(resTransport.status, 503);
      assert.equal((resTransport.body as { code: string }).code, 'delivery_failed');
      assert.equal(failCalls, 1);

      // 3. Hung host call times out cleanly with outcomeUncertain: true and no unhandled rejection
      const timeoutOutcomes: DeliveryResult[] = [];
      const hungService = new SubmissionService({
        eventStore: store,
        deliver: createOrcaDeliveryAdapter(
          {
            host: {
              has: (method) => method === 'notifications.show',
              call() {
                return new Promise((_resolve, reject) => {
                  const t = setTimeout(() => reject(new Error('late rejection after timeout')), 60);
                  t.unref?.();
                });
              },
            },
          },
          {
            timeoutMs: 15,
            onDeliveryOutcome: (_id, outcome) => {
              timeoutOutcomes.push(outcome);
            },
          },
        ),
        clock: () => BASE_NOW_MS + 2_000,
      });

      const resTimeout = await hungService.submitNotification(caller, {
        title: 'Deploy failed',
        body: 'Migration error',
        eventKey: 'deploy-fail-1',
      });
      assert.equal(resTimeout.status, 503);
      assert.equal((resTimeout.body as { code: string }).code, 'delivery_failed');
      assert.deepEqual(timeoutOutcomes, [
        {
          outcome: 'failed',
          reason: 'delivery_timeout',
          outcomeUncertain: true,
          mobileReceipt: 'unconfirmed',
        },
      ]);

      // Wait past late rejection to ensure no unhandledRejection occurs
      await new Promise((resolve) => setTimeout(resolve, 80));

      // 4. Explicit retry succeeds once host recovers -> 200 accepted
      let recoveredCalls = 0;
      const recoveredService = new SubmissionService({
        eventStore: store,
        deliver: createOrcaDeliveryAdapter({
          host: {
            has: (method) => method === 'notifications.show',
            async call<T = unknown>() {
              recoveredCalls += 1;
              return { delivered: true } as T;
            },
          },
        }),
        clock: () => BASE_NOW_MS + 3_000,
      });

      const resRecovered = await recoveredService.submitNotification(caller, {
        title: 'Deploy failed',
        body: 'Migration error',
        eventKey: 'deploy-fail-1',
      });
      assert.equal(resRecovered.status, 200);
      assert.equal((resRecovered.body as { status: string }).status, 'accepted');
      assert.equal(recoveredCalls, 1);
    } finally {
      store.close();
    }
  });

  it('handles missing context, AbortSignal cancellation, and requireSensitive policy upgrade safely', async () => {
    // Missing host context never crashes
    const noHostAdapter = createOrcaDeliveryAdapter(undefined);
    const noHostResult = await noHostAdapter(makeStoredEvent());
    assert.deepEqual(noHostResult, {
      outcome: 'failed',
      reason: 'host_unavailable',
      hostAccepted: false,
      desktopDisplayed: false,
      mobileReceipt: 'unconfirmed',
    });

    // AbortSignal cancels in-flight call cleanly with outcomeUncertain: true
    const ac = new AbortController();
    const abortedAdapter = createOrcaDeliveryAdapter(
      {
        host: {
          has: (m) => m === 'notifications.show',
          call: () => new Promise(() => {}),
        },
      },
      { timeoutMs: 0, signal: ac.signal },
    );
    const pending = abortedAdapter(makeStoredEvent());
    ac.abort();
    const abortedResult = await pending;
    assert.deepEqual(abortedResult, {
      outcome: 'failed',
      reason: 'delivery_timeout',
      outcomeUncertain: true,
      mobileReceipt: 'unconfirmed',
    });

    // Policy requireSensitive upgrades non-sensitive wire payload before notifications.show
    const store = new EventStore(makeStateDir());
    try {
      const shownPayloads: Array<Record<string, unknown> | undefined> = [];
      const service = new SubmissionService({
        eventStore: store,
        deliver: createOrcaDeliveryAdapter(
          {
            host: {
              has: (m) => m === 'notifications.show',
              async call<T = unknown>(_m: string, params?: Record<string, unknown>) {
                shownPayloads.push(params);
                return { delivered: true } as T;
              },
            },
          },
          {
            onDeliveryOutcome: () => {
              throw new Error('observability hook failure must not break delivery');
            },
          },
        ),
        clock: () => BASE_NOW_MS,
      });

      const sensitivePolicyCaller = makeCaller({
        callerId: 'restricted-caller',
        policy: { requireSensitive: true },
      });

      const res = await service.submitNotification(sensitivePolicyCaller, {
        title: 'Private info',
        body: 'Should be redacted by caller policy',
        sensitive: false,
      });
      assert.equal(res.status, 201);
      assert.equal(shownPayloads.length, 1);
      assert.deepEqual(shownPayloads[0], {
        title: GENERIC_SENSITIVE_PUSH_TITLE,
        body: GENERIC_SENSITIVE_PUSH_BODY,
      });
    } finally {
      store.close();
    }
  });
});
