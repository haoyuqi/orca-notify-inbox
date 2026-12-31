import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CallerAuthenticator,
  EventStore,
  INBOX_ACCESS_ACTIONS,
  INBOX_PANEL_ID,
  INBOX_PLUGIN_ID,
  InboxAccessError,
  InboxAccessGuard,
  InboxRealtimeHub,
  InboxService,
  InboxServiceError,
  SubmissionService,
  activateWorker,
  createEmptyInboxClientState,
  createSubmitServer,
  hashSubmissionToken,
  isHttpSubmissionRouteAllowed,
  reconcileInboxSync,
  reconcileInboxUpdate,
  shouldApplyEventVersion,
  toInboxListItemDto,
  type InboxAccessContext,
  type InboxDelta,
  type InboxListItemDto,
  type NotifyConfig,
  type OrcaWorkerContext,
  type StoredEvent,
} from '../../src/index.ts';

const HOST_ID = 'host-test-01';
const PAIRED_DEVICE_ID = 'device-paired-01';
const SESSION_ID = 'session-active-01';

function createTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-inbox-api-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function authorizedContext(
  overrides: { [K in keyof InboxAccessContext]?: InboxAccessContext[K] | undefined } = {},
): InboxAccessContext {
  const base: Record<string, unknown> = {
    authKind: 'orca_device',
    hostId: HOST_ID,
    deviceId: PAIRED_DEVICE_ID,
    sessionId: SESSION_ID,
    pluginId: INBOX_PLUGIN_ID,
    panelId: INBOX_PANEL_ID,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete base[key];
    } else {
      base[key] = value;
    }
  }
  return base as InboxAccessContext;
}

function seedVisibleEvent(
  store: EventStore,
  input: {
    key: string;
    source?: string;
    severity?: 'info' | 'warning' | 'error' | 'critical';
    title?: string;
    body?: string;
    sensitive?: boolean;
    silent?: boolean;
    acceptedAt: string;
    openedAt?: string;
    ownerId?: string;
    attachments?: StoredEvent['attachments'];
    conversationTarget?: StoredEvent['conversationTarget'];
  },
): StoredEvent {
  const created = store.createEvent({
    ownerId: input.ownerId ?? 'owner-1',
    idempotencyKey: input.key,
    source: input.source ?? 'ci',
    severity: input.severity ?? 'info',
    title: input.title ?? `Event ${input.key}`,
    body: input.body ?? `Body for ${input.key}`,
    sensitive: input.sensitive ?? false,
    silent: input.silent ?? false,
    createdAt: input.acceptedAt,
    ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
    ...(input.conversationTarget !== undefined
      ? { conversationTarget: input.conversationTarget }
      : {}),
  });
  const accepted = store.markAccepted(created.event.id, input.acceptedAt)!;
  if (input.openedAt) {
    return store.markOpened(accepted.id, input.openedAt)!;
  }
  return accepted;
}

function createMockOrcaContext() {
  const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let disposedHandlers = 0;
  const methods = new Set([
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
  const orca: OrcaWorkerContext = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['notifications:show', 'storage:own'],
    host: {
      has: (name) => methods.has(name),
      async call() {
        return { ok: true } as never;
      },
    },
    panels: {
      handle(name, handler) {
        handlers.set(name, handler);
        return {
          dispose() {
            handlers.delete(name);
            disposedHandlers += 1;
          },
        };
      },
    },
  };
  return { orca, handlers, getDisposedHandlers: () => disposedHandlers };
}

describe('InboxAccessGuard and HTTP token boundary', () => {
  it('enforces paired device, host, revocation, panel, and HTTP token restrictions', () => {
    const guard = new InboxAccessGuard({
      hostId: HOST_ID,
      pairedDeviceIds: [PAIRED_DEVICE_ID],
      authorizedHostSurfaces: ['host_notification_click'],
    });

    // Authorized inbox panel context passes every action
    for (const action of INBOX_ACCESS_ACTIONS) {
      const principal = guard.assertAuthorized(authorizedContext(), action);
      assert.equal(principal.hostId, HOST_ID);
      assert.equal(principal.deviceId, PAIRED_DEVICE_ID);
      assert.equal(principal.pluginId, INBOX_PLUGIN_ID);
      assert.equal(principal.panelId, INBOX_PANEL_ID);
      assert.equal(principal.action, action);
    }

    // Explicitly allowlisted host surface works only without a wrong panelId
    const surfacePrincipal = guard.assertAuthorized(
      authorizedContext({ panelId: undefined, surface: 'host_notification_click' }),
      'conversation.open',
    );
    assert.equal(surfacePrincipal.panelId, null);
    assert.equal(surfacePrincipal.surface, 'host_notification_click');

    // Reject HTTP submission token markers across all actions
    for (const marker of [
      { authKind: 'http_token' as const },
      { bearerToken: 'pn_test12.secret' },
      { callerToken: 'pn_test12.secret' },
      { authorizationHeader: 'Bearer pn_test12.secret' },
      { callerId: 'ci-caller' },
    ]) {
      for (const action of ['inbox.list', 'inbox.detail', 'attachment.read', 'conversation.open'] as const) {
        const res = guard.checkAccess(authorizedContext(marker), action);
        assert.deepEqual(res, { ok: false, status: 403, error: 'http_token_forbidden' });
      }
    }

    // Reject wrong host and missing host
    assert.deepEqual(guard.checkAccess(authorizedContext({ hostId: 'host-other' }), 'inbox.list'), {
      ok: false,
      status: 403,
      error: 'wrong_host',
    });
    assert.deepEqual(guard.checkAccess(authorizedContext({ hostId: '' }), 'inbox.list'), {
      ok: false,
      status: 403,
      error: 'wrong_host',
    });

    // Reject unpaired device even if caller self-asserts paired: true
    assert.deepEqual(
      guard.checkAccess(authorizedContext({ deviceId: 'unpaired-dev', paired: true }), 'inbox.list'),
      { ok: false, status: 403, error: 'unauthorized_device' },
    );
    assert.deepEqual(
      guard.checkAccess(authorizedContext({ deviceId: '' }), 'inbox.list'),
      { ok: false, status: 403, error: 'unauthorized_device' },
    );
    assert.deepEqual(
      guard.checkAccess(authorizedContext({ authKind: 'unknown' }), 'inbox.list'),
      { ok: false, status: 403, error: 'unauthorized_device' },
    );

    // Reject unauthorized plugin/panel/surface
    for (const badPanel of [
      { pluginId: 'other-plugin' },
      { panelId: 'settings' },
      { panelId: undefined },
      { panelId: undefined, surface: 'unlisted_surface' },
      { panelId: 'other-panel', surface: 'host_notification_click' },
    ]) {
      assert.deepEqual(guard.checkAccess(authorizedContext(badPanel), 'inbox.list'), {
        ok: false,
        status: 403,
        error: 'unauthorized_panel',
      });
    }

    // Revoked session and revoked device are rejected with revoked_device
    guard.revokeSession('session-revoked-1');
    assert.deepEqual(
      guard.checkAccess(authorizedContext({ sessionId: 'session-revoked-1' }), 'inbox.detail'),
      { ok: false, status: 403, error: 'revoked_device' },
    );
    guard.revokeDevice(PAIRED_DEVICE_ID);
    const revokedRes = guard.checkAccess(authorizedContext(), 'inbox.list');
    assert.deepEqual(revokedRes, { ok: false, status: 403, error: 'revoked_device' });

    // Error messages never echo sensitive identifiers
    assert.throws(
      () => guard.assertAuthorized(authorizedContext({ hostId: 'secret-host-xyz' }), 'inbox.list'),
      (err: unknown) =>
        err instanceof InboxAccessError &&
        err.code === 'wrong_host' &&
        !err.message.includes('secret-host-xyz'),
    );
  });

  it('restricts HTTP submission tokens strictly to POST /v1/notifications and GET /v1/notifications/<uuid>', async () => {
    const validUuid = '11111111-2222-4333-8444-555555555555';
    assert.equal(isHttpSubmissionRouteAllowed('POST', '/v1/notifications'), true);
    assert.equal(isHttpSubmissionRouteAllowed('GET', `/v1/notifications/${validUuid}`), true);

    assert.equal(isHttpSubmissionRouteAllowed('GET', '/v1/notifications'), false);
    assert.equal(isHttpSubmissionRouteAllowed('POST', `/v1/notifications/${validUuid}`), false);
    assert.equal(isHttpSubmissionRouteAllowed('GET', '/v1/inbox'), false);
    assert.equal(isHttpSubmissionRouteAllowed('GET', `/v1/notifications/${validUuid}/body`), false);
    assert.equal(
      isHttpSubmissionRouteAllowed('GET', `/v1/notifications/${validUuid}/attachments/att-1`),
      false,
    );
    assert.equal(
      isHttpSubmissionRouteAllowed('POST', `/v1/notifications/${validUuid}/conversation`),
      false,
    );
    assert.equal(isHttpSubmissionRouteAllowed('GET', `/v1/notifications/${validUuid}?full=1`), false);

    // Live HTTP server check with real authenticated bearer token
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    const rawToken = `pn_key1.${'a'.repeat(40)}`;
    const config: NotifyConfig = {
      schemaVersion: 2,
      listen: { host: '127.0.0.1', port: 0, family: 4 },
      retentionDays: 30,
      callers: {
        ci: {
          schemaVersion: 2,
          enabled: true,
          keys: [{ id: 'key1', tokenHash: hashSubmissionToken(rawToken) }],
          defaults: { source: 'ci', severity: 'info' },
          policy: {
            allowedSources: ['ci'],
            maxSeverity: 'critical',
            allowSilentCritical: false,
            allowAttachments: false,
            allowedAttachmentTypes: [],
            requireSensitive: false,
            conversation: {
              enabled: false,
              allowPrompt: false,
              allowedProjects: [],
              allowedModels: [],
              allowedModeIds: [],
            },
          },
        },
      },
    };
    const authenticator = new CallerAuthenticator(config);
    const submissionService = new SubmissionService({
      eventStore: store,
      globalConfig: config,
      deliver: async () => ({ outcome: 'sent', hostAccepted: true, mobileReceipt: 'unconfirmed' }),
    });
    const server = createSubmitServer({
      host: '127.0.0.1',
      port: 0,
      authenticator,
      ...submissionService.toHttpHandlers(),
    });
    const addr = await server.listen();
    try {
      const base = `http://${addr.host}:${addr.port}`;
      const authHeader = { Authorization: `Bearer ${rawToken}` };

      const createRes = await fetch(`${base}/v1/notifications`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Secret build', body: 'Very private log text' }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { id: string };

      // Status endpoint returns allowlisted fields only (no body, title, attachments, inboxUnread)
      const statusRes = await fetch(`${base}/v1/notifications/${created.id}`, {
        headers: authHeader,
      });
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as Record<string, unknown>;
      assert.equal('body' in statusBody, false);
      assert.equal('title' in statusBody, false);
      assert.equal('attachments' in statusBody, false);
      assert.equal('inboxUnread' in statusBody, false);

      // Every inbox/body/attachment/conversation endpoint is denied
      for (const deniedPath of [
        '/v1/inbox',
        '/v1/inbox/stats',
        `/v1/notifications/${created.id}/body`,
        `/v1/notifications/${created.id}/attachments/att-1`,
        `/v1/notifications/${created.id}/conversation`,
      ]) {
        const res = await fetch(`${base}${deniedPath}`, { headers: authHeader });
        assert.equal(res.status, 404);
      }
    } finally {
      await server.close();
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('InboxService queries, redaction, pagination, and read-state mutations', () => {
  it('supports filtering, literal search, sensitive redaction, stats, and non-mutating detail', () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    try {
      const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [PAIRED_DEVICE_ID] });
      const hub = new InboxRealtimeHub({ accessGuard: guard });
      const service = new InboxService({ eventStore: store, accessGuard: guard, realtimeHub: hub });
      const ctx = authorizedContext();

      // Failed event must stay hidden from inbox list/stats/detail
      const failed = store.createEvent({
        ownerId: 'owner-1',
        idempotencyKey: 'failed-1',
        source: 'failed-src',
        severity: 'critical',
        title: 'Never visible',
        body: 'Hidden failed body',
        createdAt: '2026-12-01T00:00:00.000Z',
      }).event;

      const e1 = seedVisibleEvent(store, {
        key: 'e1',
        source: 'ci',
        severity: 'info',
        title: 'Deploy 100%_done',
        body: 'Artifact published cleanly',
        acceptedAt: '2026-12-01T10:00:00.000Z',
      });
      const e2 = seedVisibleEvent(store, {
        key: 'e2',
        source: 'alerts',
        severity: 'critical',
        title: 'Database alert',
        body: 'Super secret connection detail',
        sensitive: true,
        acceptedAt: '2026-12-01T11:00:00.000Z',
        attachments: [
          {
            id: 'att-1',
            filename: 'diag.txt',
            mimeType: 'text/plain',
            sizeBytes: 12,
            sha256: 'abc123',
            storedPath: '/secret/host/path/diag.txt',
          },
        ],
        conversationTarget: {
          cwd: '/secret/host/repo',
          project: 'demo-project',
          provider: 'claude',
        },
      });
      seedVisibleEvent(store, {
        key: 'e3',
        source: 'ci',
        severity: 'warning',
        title: 'Slow test suite',
        body: 'Suite took 180s',
        acceptedAt: '2026-12-01T09:00:00.000Z',
        openedAt: '2026-12-01T09:05:00.000Z',
      });

      // List view redacts sensitive bodyPreview while keeping title
      const allPage = service.list(ctx, { filter: 'all', limit: 10 });
      assert.equal(allPage.items.length, 3);
      const sensitiveRow = allPage.items.find((item) => item.id === e2.id)!;
      assert.equal(sensitiveRow.title, 'Database alert');
      assert.equal(sensitiveRow.bodyPreview, '');
      assert.equal(sensitiveRow.attachmentCount, 1);

      // Search treats SQL LIKE wildcards literally and never probes sensitive body
      const wildcard = service.list(ctx, { search: '100%_' });
      assert.deepEqual(
        wildcard.items.map((item) => item.id),
        [e1.id],
      );
      const secretProbe = service.list(ctx, { search: 'Super secret connection' });
      assert.equal(secretProbe.items.length, 0);

      // Unread + source + severity filters
      const unreadCi = service.list(ctx, { filter: 'unread', source: 'ci' });
      assert.deepEqual(
        unreadCi.items.map((item) => item.id),
        [e1.id],
      );
      const criticalOnly = service.list(ctx, { severity: 'critical' });
      assert.deepEqual(
        criticalOnly.items.map((item) => item.id),
        [e2.id],
      );

      // Stats exclude failed events and count unread by severity
      const stats = service.getStats(ctx);
      assert.deepEqual(stats, {
        totalCount: 3,
        unreadCount: 2,
        unreadBySeverity: { info: 1, warning: 0, error: 0, critical: 1 },
        criticalUnread: 1,
        hasCriticalUnread: true,
        sources: ['alerts', 'ci'],
      });

      // getDetail returns full body without leaking host paths and without mutating read state
      const detail = service.getDetail(ctx, e2.id);
      assert.equal(detail.body, 'Super secret connection detail');
      assert.equal(detail.inboxUnread, true);
      assert.equal(detail.inboxVersion, e2.inboxVersion);
      assert.equal(detail.status, 'accepted');
      assert.equal(detail.openedAt, null);
      assert.deepEqual(detail.conversationTarget, { project: 'demo-project', provider: 'claude' });
      assert.equal('storedPath' in detail.attachments[0]!, false);

      // Failed event cannot be read via getDetail
      assert.throws(
        () => service.getDetail(ctx, failed.id),
        (err: unknown) => err instanceof InboxServiceError && err.code === 'not_found',
      );
      assert.throws(
        () => service.list(ctx, { cursor: { inboxAt: 'not-a-date', id: 'x' } }),
        (err: unknown) => err instanceof InboxServiceError && err.code === 'invalid_cursor',
      );

      hub.dispose();
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('maintains stable keyset pagination under concurrent inserts and deletes', () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    try {
      const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [PAIRED_DEVICE_ID] });
      const service = new InboxService({ eventStore: store, accessGuard: guard });
      const ctx = authorizedContext();

      // Seed 9 events including ties on identical timestamps
      const seededIds: string[] = [];
      for (let i = 0; i < 9; i += 1) {
        const minute = Math.floor(i / 3);
        const ts = `2026-12-02T10:0${minute}:00.000Z`;
        const ev = seedVisibleEvent(store, {
          key: `seed-${i}`,
          title: `Seed ${i}`,
          acceptedAt: ts,
        });
        seededIds.push(ev.id);
      }

      const seenIds: string[] = [];
      const page1 = service.list(ctx, { limit: 3 });
      assert.equal(page1.items.length, 3);
      assert.ok(page1.nextCursor);
      seenIds.push(...page1.items.map((item) => item.id));

      // Concurrent insert of newer events between page 1 and page 2
      seedVisibleEvent(store, {
        key: 'concurrent-new-1',
        title: 'Concurrent New 1',
        acceptedAt: '2026-12-02T12:00:00.000Z',
      });
      seedVisibleEvent(store, {
        key: 'concurrent-new-2',
        title: 'Concurrent New 2',
        acceptedAt: '2026-12-02T12:01:00.000Z',
      });

      // Concurrent purge of both the exact page-1 cursor row AND one unseen older row
      const cursorRowId = page1.nextCursor!.id;
      const unseenOldestId = seededIds.find((id) => !seenIds.includes(id))!;
      const excludedKeep = new Set(
        seededIds.filter((id) => id !== cursorRowId && id !== unseenOldestId),
      );
      const page1Deleted = store.purgeExpiredEvents(
        '2026-12-02T10:02:01.000Z',
        '2026-12-02T10:02:01.000Z',
        excludedKeep,
      );
      assert.equal(page1Deleted.deletedVisibleCount, 2);

      // Continue paginating from page 1 cursor (even though its row was deleted)
      const page2 = service.list(ctx, { limit: 3, cursor: page1.nextCursor });
      seenIds.push(...page2.items.map((item) => item.id));
      assert.ok(page2.nextCursor);

      const page3 = service.list(ctx, { limit: 3, cursor: page2.nextCursor });
      seenIds.push(...page3.items.map((item) => item.id));
      assert.equal(page3.nextCursor, null);

      // No duplicates and every surviving seeded row (plus page1's already-read cursor row) is present once
      assert.equal(new Set(seenIds).size, seenIds.length);
      const expectedIds = seededIds.filter((id) => id !== unseenOldestId).sort();
      assert.deepEqual([...seenIds].sort(), expectedIds);
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('updates read state without mutating delivery lifecycle and handles optimistic version conflicts', () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    try {
      const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [PAIRED_DEVICE_ID] });
      const hub = new InboxRealtimeHub({ accessGuard: guard });
      const service = new InboxService({ eventStore: store, accessGuard: guard, realtimeHub: hub });
      const ctx = authorizedContext();

      const emitted: InboxDelta[] = [];
      const sub = hub.subscribe(ctx, (delta) => {
        emitted.push(delta);
      });

      const e1 = seedVisibleEvent(store, {
        key: 'rs-1',
        source: 'ci',
        severity: 'warning',
        acceptedAt: '2026-12-03T10:00:00.000Z',
      });
      const e2 = seedVisibleEvent(store, {
        key: 'rs-2',
        source: 'ops',
        severity: 'critical',
        acceptedAt: '2026-12-03T10:01:00.000Z',
      });

      const markRead1 = service.markRead(ctx, e1.id, e1.inboxVersion);
      assert.equal(markRead1.updated, true);
      assert.equal(markRead1.conflict, false);
      assert.equal(markRead1.event.inboxUnread, false);
      assert.equal(markRead1.event.inboxVersion, e1.inboxVersion + 1);
      // Delivery lifecycle fields remain untouched
      assert.equal(markRead1.event.status, 'accepted');
      assert.equal(markRead1.event.acceptedAt, e1.acceptedAt);
      assert.equal(markRead1.event.openedAt, null);
      assert.equal(markRead1.event.inboxAt, e1.inboxAt);

      // Idempotent duplicate markRead does not bump version or emit extra delta
      const beforeIdempotentCount = emitted.length;
      const noop = service.markRead(ctx, e1.id, markRead1.event.inboxVersion);
      assert.equal(noop.updated, false);
      assert.equal(noop.conflict, false);
      assert.equal(noop.event.inboxVersion, markRead1.event.inboxVersion);
      assert.equal(emitted.length, beforeIdempotentCount);

      // Stale expectedVersion returns conflict with latest authoritative state
      const conflict = service.markUnread(ctx, e1.id, e1.inboxVersion);
      assert.equal(conflict.updated, false);
      assert.equal(conflict.conflict, true);
      assert.equal(conflict.event.inboxUnread, false);
      assert.equal(conflict.event.inboxVersion, markRead1.event.inboxVersion);

      // markUnread with current version succeeds
      const markUnread1 = service.markUnread(ctx, e1.id, markRead1.event.inboxVersion);
      assert.equal(markUnread1.updated, true);
      assert.equal(markUnread1.event.inboxUnread, true);
      assert.equal(markUnread1.event.status, 'accepted');
      assert.equal(markUnread1.event.acceptedAt, e1.acceptedAt);

      // markAllRead with filter only touches matching rows
      const allOps = service.markAllRead(ctx, { source: 'ops' });
      assert.equal(allOps.updatedCount, 1);
      assert.deepEqual(allOps.updatedIds, [e2.id]);
      assert.equal(allOps.stats.unreadCount, 1);
      assert.equal(allOps.stats.criticalUnread, 0);

      assert.ok(emitted.some((d) => d.type === 'read_state_changed'));
      assert.ok(emitted.some((d) => d.type === 'stats_changed'));

      sub.dispose();
      hub.dispose();
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('InboxRealtimeHub convergence, resync, and cleanup', () => {
  it('converges out-of-order updates by version and prevents stale resurrection after delete', () => {
    const epoch = 'epoch-1';
    const baseItem: InboxListItemDto = {
      id: 'ev-1',
      source: 'ci',
      title: 'Build',
      bodyPreview: 'Running',
      severity: 'info',
      createdAt: '2026-12-04T10:00:00.000Z',
      acceptedAt: '2026-12-04T10:00:00.000Z',
      openedAt: null,
      inboxAt: '2026-12-04T10:00:00.000Z',
      status: 'accepted',
      inboxUnread: true,
      inboxVersion: 0,
      sensitive: false,
      silent: false,
      tags: [],
      clickBehavior: 'details',
      conversationId: null,
      attachmentCount: 0,
    };

    assert.equal(shouldApplyEventVersion(undefined, { hostEpoch: epoch, inboxVersion: 0 }), true);
    assert.equal(
      shouldApplyEventVersion(
        { hostEpoch: epoch, inboxVersion: 3 },
        { hostEpoch: epoch, inboxVersion: 2 },
      ),
      false,
    );
    assert.equal(
      shouldApplyEventVersion(
        { hostEpoch: epoch, inboxVersion: 3 },
        { hostEpoch: epoch, inboxVersion: 3 },
      ),
      false,
    );
    assert.equal(
      shouldApplyEventVersion(
        { hostEpoch: epoch, inboxVersion: 3 },
        { hostEpoch: 'epoch-2', inboxVersion: 10 },
      ),
      false,
    );

    let state = createEmptyInboxClientState();
    // Arrive v2 before v0 and v1
    state = reconcileInboxUpdate(state, {
      type: 'event_updated',
      hostEpoch: epoch,
      seq: 3,
      timestamp: '2026-12-04T10:00:03.000Z',
      eventId: 'ev-1',
      inboxVersion: 2,
      item: { ...baseItem, title: 'Build v2', inboxUnread: false, inboxVersion: 2 },
    });
    state = reconcileInboxUpdate(state, {
      type: 'event_created',
      hostEpoch: epoch,
      seq: 1,
      timestamp: '2026-12-04T10:00:01.000Z',
      eventId: 'ev-1',
      inboxVersion: 0,
      item: baseItem,
    });
    state = reconcileInboxUpdate(state, {
      type: 'read_state_changed',
      hostEpoch: epoch,
      seq: 2,
      timestamp: '2026-12-04T10:00:02.000Z',
      eventId: 'ev-1',
      inboxVersion: 1,
      inboxUnread: true,
    });
    assert.equal(state.items['ev-1']?.title, 'Build v2');
    assert.equal(state.items['ev-1']?.inboxUnread, false);
    assert.equal(state.versions['ev-1'], 2);

    // Delete at v3, then stale v2 update must not resurrect item
    state = reconcileInboxUpdate(state, {
      type: 'event_deleted',
      hostEpoch: epoch,
      seq: 4,
      timestamp: '2026-12-04T10:00:04.000Z',
      eventId: 'ev-1',
      inboxVersion: 3,
    });
    state = reconcileInboxUpdate(state, {
      type: 'event_updated',
      hostEpoch: epoch,
      seq: 2,
      timestamp: '2026-12-04T10:00:02.000Z',
      eventId: 'ev-1',
      inboxVersion: 2,
      item: { ...baseItem, title: 'Stale', inboxVersion: 2 },
    });
    assert.equal(state.items['ev-1'], undefined);

    // Stale stats delta does not overwrite newer stats
    state = reconcileInboxUpdate(state, {
      type: 'stats_changed',
      hostEpoch: epoch,
      seq: 5,
      timestamp: '2026-12-04T10:00:05.000Z',
      stats: {
        totalCount: 1,
        unreadCount: 0,
        unreadBySeverity: { info: 0, warning: 0, error: 0, critical: 0 },
        criticalUnread: 0,
        hasCriticalUnread: false,
        sources: ['ci'],
      },
    });
    state = reconcileInboxUpdate(state, {
      type: 'stats_changed',
      hostEpoch: epoch,
      seq: 2,
      timestamp: '2026-12-04T10:00:02.000Z',
      stats: {
        totalCount: 99,
        unreadCount: 99,
        unreadBySeverity: { info: 99, warning: 0, error: 0, critical: 0 },
        criticalUnread: 0,
        hasCriticalUnread: false,
        sources: ['old'],
      },
    });
    assert.equal(state.stats?.totalCount, 1);

    // Host epoch mismatch flags needsResync instead of mixing epochs
    state = reconcileInboxUpdate(state, {
      type: 'event_created',
      hostEpoch: 'epoch-2',
      seq: 1,
      timestamp: '2026-12-04T10:05:00.000Z',
      eventId: 'ev-2',
      inboxVersion: 0,
      item: { ...baseItem, id: 'ev-2' },
    });
    assert.equal(state.needsResync, true);
    assert.equal(state.items['ev-2'], undefined);
  });

  it('triggers full resync on host restart, sequence expiration, and version drift', () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    try {
      const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [PAIRED_DEVICE_ID] });
      const ctx = authorizedContext();

      // Boot 1
      const hub1 = new InboxRealtimeHub({
        accessGuard: guard,
        hostEpoch: 'boot-1',
        maxHistorySize: 3,
      });
      const service1 = new InboxService({
        eventStore: store,
        accessGuard: guard,
        realtimeHub: hub1,
      });

      const e1 = seedVisibleEvent(store, {
        key: 'sync-1',
        title: 'Sensitive title',
        body: 'Private body content',
        sensitive: true,
        acceptedAt: '2026-12-05T10:00:00.000Z',
      });
      service1.notifyEventCreated(e1);
      const initialSeq = hub1.getChangeSeq();

      // Incremental catch-up within retained window
      service1.markRead(ctx, e1.id, e1.inboxVersion);
      const incremental = hub1.sync(ctx, {
        hostEpoch: 'boot-1',
        sinceSeq: initialSeq,
        knownVersions: { [e1.id]: e1.inboxVersion },
      });
      assert.equal(incremental.resyncRequired, false);
      if (!incremental.resyncRequired) {
        assert.ok(incremental.deltas.some((d) => d.type === 'read_state_changed'));
      }

      // Overflow history window -> sequence_expired resync with snapshot (sensitive redacted)
      for (let i = 0; i < 4; i += 1) {
        hub1.publishEventDeleted(`gone-${i}`, 1);
      }
      const expired = hub1.sync(ctx, { hostEpoch: 'boot-1', sinceSeq: 0 });
      assert.equal(expired.resyncRequired, true);
      if (expired.resyncRequired) {
        assert.equal(expired.reason, 'sequence_expired');
        const snapItem = expired.snapshot.find((item) => item.id === e1.id)!;
        assert.equal(snapItem.title, 'Sensitive title');
        assert.equal(snapItem.bodyPreview, '');
      }

      // Version drift outside covered deltas triggers resync
      const drift = hub1.sync(ctx, {
        hostEpoch: 'boot-1',
        sinceSeq: hub1.getChangeSeq(),
        knownVersions: { [e1.id]: 999 },
      });
      assert.equal(drift.resyncRequired, true);
      if (drift.resyncRequired) {
        assert.equal(drift.reason, 'version_drift');
      }

      // Boot 2 simulates host restart with new hostEpoch
      const hub2 = new InboxRealtimeHub({ accessGuard: guard });
      assert.notEqual(hub2.hostEpoch, hub1.hostEpoch);
      const service2 = new InboxService({
        eventStore: store,
        accessGuard: guard,
        realtimeHub: hub2,
      });
      assert.ok(service2);
      const restartResync = hub2.sync(ctx, {
        hostEpoch: hub1.hostEpoch,
        sinceSeq: hub1.getChangeSeq(),
      });
      assert.equal(restartResync.resyncRequired, true);
      if (restartResync.resyncRequired) {
        assert.equal(restartResync.reason, 'epoch_changed');
        assert.equal(restartResync.hostEpoch, hub2.hostEpoch);
        const reconciled = reconcileInboxSync(createEmptyInboxClientState(hub1.hostEpoch), restartResync);
        assert.equal(reconciled.hostEpoch, hub2.hostEpoch);
        assert.equal(reconciled.needsResync, false);
        assert.equal(reconciled.items[e1.id]?.bodyPreview, '');
        assert.equal(reconciled.items[e1.id]?.inboxUnread, false);
      }

      hub1.dispose();
      hub2.dispose();
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('isolates failing listeners and cleans up subscriptions on unsubscribe, revocation, and dispose', async () => {
    const guard = new InboxAccessGuard({
      hostId: HOST_ID,
      pairedDeviceIds: [PAIRED_DEVICE_ID, 'device-2'],
    });
    const hub = new InboxRealtimeHub({ accessGuard: guard });
    const received: string[] = [];

    const badSub = hub.subscribe(authorizedContext(), () => {
      throw new Error('boom');
    });
    const goodSub = hub.subscribe(authorizedContext({ deviceId: 'device-2', sessionId: 'sess-2' }), (delta) => {
      received.push(delta.type);
    });
    assert.equal(hub.getActiveSubscriptionCount(), 2);

    const sampleItem: InboxListItemDto = toInboxListItemDto({
      id: 'ev-live',
      ownerId: 'owner-1',
      idempotencyKey: 'k-live',
      explicitEventKey: true,
      source: 'ci',
      severity: 'info',
      title: 'Live',
      body: 'Body',
      sensitive: false,
      silent: false,
      tags: [],
      clickBehavior: 'details',
      attachments: [],
      conversationId: null,
      conversationTarget: null,
      conversationPrompt: null,
      customPrompt: false,
      createdAt: '2026-12-05T10:00:00.000Z',
      status: 'accepted',
      acceptedAt: '2026-12-05T10:00:00.000Z',
      openedAt: null,
      inboxUnread: true,
      inboxVersion: 0,
      inboxAt: '2026-12-05T10:00:00.000Z',
    });
    hub.publishEventCreated(sampleItem);
    assert.deepEqual(received, ['event_created']);

    // Idempotent unsubscribe
    badSub.dispose();
    badSub.dispose();
    assert.equal(hub.getActiveSubscriptionCount(), 1);

    // Device revocation drops remaining subscription
    const dropped = hub.revokeDeviceSubscriptions('device-2', 'sess-2');
    assert.equal(dropped, 1);
    assert.equal(hub.getActiveSubscriptionCount(), 0);
    goodSub.dispose();

    // Dispose drops all active subscriptions
    hub.subscribe(authorizedContext(), () => undefined);
    assert.equal(hub.getActiveSubscriptionCount(), 1);
    hub.dispose();
    hub.dispose();
    assert.equal(hub.getActiveSubscriptionCount(), 0);
    assert.throws(() => hub.subscribe(authorizedContext(), () => undefined));
  });
});

describe('WorkerLifecycleManager inbox RPC integration', () => {
  it('wires all inbox RPC handlers, enforces access guards, and releases subscriptions on dispose', async () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [PAIRED_DEVICE_ID] });
    const hub = new InboxRealtimeHub({ accessGuard: guard });
    const service = new InboxService({ eventStore: store, accessGuard: guard, realtimeHub: hub });
    const mock = createMockOrcaContext();
    const pushedEvents: Array<{ type: string; subscriptionId: string }> = [];

    const handle = await activateWorker(mock.orca, {
      heartbeatIntervalMs: 100,
      inboxService: service,
      realtimeHub: hub,
      onInboxEvent(delta, subscriptionId) {
        pushedEvents.push({ type: delta.type, subscriptionId });
      },
    });

    try {
      const expectedMethods = [
        'inbox.list',
        'inbox.stats',
        'inbox.detail',
        'inbox.markRead',
        'inbox.markUnread',
        'inbox.markAllRead',
        'inbox.subscribe',
        'inbox.unsubscribe',
        'inbox.sync',
      ];
      for (const method of expectedMethods) {
        assert.ok(mock.handlers.has(method), `missing RPC handler ${method}`);
      }

      const ev = seedVisibleEvent(store, {
        key: 'rpc-1',
        source: 'ci',
        severity: 'error',
        title: 'Build failed',
        body: 'Compiler error',
        acceptedAt: '2026-12-06T10:00:00.000Z',
      });
      const ctx = authorizedContext();

      // Unauthorized RPC call is rejected
      assert.throws(
        () =>
          mock.handlers.get('inbox.list')!({
            context: authorizedContext({ authKind: 'http_token' }),
          }),
        (err: unknown) => err instanceof InboxAccessError && err.code === 'http_token_forbidden',
      );
      assert.throws(
        () => mock.handlers.get('inbox.stats')!({}),
        (err: unknown) => err instanceof InboxAccessError && err.code === 'unauthorized_device',
      );

      // Authorized subscribe -> mutate -> receive delta -> sync
      const sub1 = (await mock.handlers.get('inbox.subscribe')!({ context: ctx })) as {
        subscriptionId: string;
        hostEpoch: string;
        currentSeq: number;
      };
      const sub2 = (await mock.handlers.get('inbox.subscribe')!({ context: ctx })) as {
        subscriptionId: string;
        hostEpoch: string;
        currentSeq: number;
      };
      assert.equal(hub.getActiveSubscriptionCount(), 2);

      const listPage = (await mock.handlers.get('inbox.list')!({
        context: ctx,
        filter: 'unread',
      })) as { items: InboxListItemDto[] };
      assert.equal(listPage.items.length, 1);

      const stats = (await mock.handlers.get('inbox.stats')!({ context: ctx })) as {
        unreadCount: number;
      };
      assert.equal(stats.unreadCount, 1);

      const detail = (await mock.handlers.get('inbox.detail')!({
        context: ctx,
        eventId: ev.id,
      })) as { body: string; inboxUnread: boolean };
      assert.equal(detail.body, 'Compiler error');
      assert.equal(detail.inboxUnread, true);

      const markedRead = (await mock.handlers.get('inbox.markRead')!({
        context: ctx,
        eventId: ev.id,
        expectedVersion: ev.inboxVersion,
      })) as { updated: boolean; event: { inboxUnread: boolean; inboxVersion: number } };
      assert.equal(markedRead.updated, true);
      assert.equal(markedRead.event.inboxUnread, false);

      const markedUnread = (await mock.handlers.get('inbox.markUnread')!({
        context: ctx,
        eventId: ev.id,
        expectedVersion: markedRead.event.inboxVersion,
      })) as { updated: boolean; event: { inboxUnread: boolean } };
      assert.equal(markedUnread.updated, true);
      assert.equal(markedUnread.event.inboxUnread, true);

      const markedAll = (await mock.handlers.get('inbox.markAllRead')!({
        context: ctx,
        filter: { source: 'ci' },
      })) as { updatedCount: number };
      assert.equal(markedAll.updatedCount, 1);

      const syncRes = (await mock.handlers.get('inbox.sync')!({
        context: ctx,
        hostEpoch: sub1.hostEpoch,
        sinceSeq: sub1.currentSeq,
      })) as { resyncRequired: boolean; deltas: InboxDelta[] };
      assert.equal(syncRes.resyncRequired, false);
      assert.ok(syncRes.deltas.length >= 2);
      assert.ok(pushedEvents.some((entry) => entry.subscriptionId === sub1.subscriptionId));
      assert.ok(pushedEvents.some((entry) => entry.subscriptionId === sub2.subscriptionId));

      // Unsubscribe sub1 explicitly; leave sub2 active for worker dispose cleanup check
      const unsub = (await mock.handlers.get('inbox.unsubscribe')!({
        context: ctx,
        subscriptionId: sub1.subscriptionId,
      })) as { ok: boolean; unsubscribed: boolean };
      assert.deepEqual(unsub, { ok: true, unsubscribed: true });
      assert.equal(hub.getActiveSubscriptionCount(), 1);
    } finally {
      await handle.dispose();
      assert.equal(hub.getActiveSubscriptionCount(), 0);
      assert.equal(hub.isDisposed(), true);
      assert.equal(mock.handlers.size, 0);
      assert.ok(mock.getDisposedHandlers() >= 11);
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
