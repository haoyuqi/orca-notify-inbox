import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  EventStore,
  INBOX_OPEN_COMMAND_ID,
  INBOX_PANEL_ID,
  INBOX_PLUGIN_ID,
  InboxAccessGuard,
  InboxListController,
  InboxRealtimeHub,
  InboxService,
  STATUS_BAR_ITEM_ID,
  StatusBadgeTracker,
  WorkerLifecycleManager,
  formatInboxStatusBar,
  matchesLiteralSearch,
  type InboxAccessContext,
  type InboxDelta,
  type InboxListDataClient,
  type InboxListItemDto,
  type InboxListPage,
  type InboxQuery,
  type InboxStats,
  type ManagedListener,
  type OrcaWorkerContext,
  type StoredEvent,
} from '../../src/index.ts';

const HOST_ID = 'host-ui-test';
const DEVICE_ID = 'device-ui-1';

function createDeviceCtx(): InboxAccessContext {
  return {
    authKind: 'orca_device',
    hostId: HOST_ID,
    deviceId: DEVICE_ID,
    pluginId: INBOX_PLUGIN_ID,
    panelId: INBOX_PANEL_ID,
  };
}

function createTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-ui-state-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function seedVisibleEvent(
  store: EventStore,
  overrides: Partial<{
    idempotencyKey: string;
    source: string;
    severity: 'info' | 'warning' | 'error' | 'critical';
    title: string;
    body: string;
    sensitive: boolean;
    silent: boolean;
    acceptedAt: string;
    unread: boolean;
  }> = {},
): StoredEvent {
  const created = store.createEvent({
    ownerId: 'owner-1',
    idempotencyKey: overrides.idempotencyKey ?? `key-${Math.random().toString(36).slice(2)}`,
    source: overrides.source ?? 'ci',
    severity: overrides.severity ?? 'info',
    title: overrides.title ?? 'Build finished',
    body: overrides.body ?? 'All checks passed.',
    sensitive: overrides.sensitive ?? false,
    silent: overrides.silent ?? false,
    createdAt: overrides.acceptedAt ?? '2026-06-01T10:00:00.000Z',
  });
  let event = store.markAccepted(
    created.event.id,
    overrides.acceptedAt ?? '2026-06-01T10:00:00.000Z',
  )!;
  if (overrides.unread === false) {
    event = store.setInboxUnread(event.id, false)!;
  }
  return event;
}

function createMockOrca() {
  const statusUpdates: Record<string, unknown>[] = [];
  const hostCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const panelHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  const supported = new Set([
    'notifications.show',
    'storage.get',
    'storage.set',
    'statusBar.update',
    'panel.open',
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
      has: (method) => supported.has(method),
      async call(method, params) {
        hostCalls.push({ method, ...(params ? { params } : {}) });
        if (method === 'statusBar.update' && params) {
          statusUpdates.push(params);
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
          },
        };
      },
    },
  };

  return { orca, statusUpdates, hostCalls, panelHandlers };
}

function makeStats(overrides: Partial<InboxStats> = {}): InboxStats {
  const critical = overrides.criticalUnread ?? overrides.unreadBySeverity?.critical ?? 0;
  const info = overrides.unreadBySeverity?.info ?? 0;
  const warning = overrides.unreadBySeverity?.warning ?? 0;
  const error = overrides.unreadBySeverity?.error ?? 0;
  const unreadCount = overrides.unreadCount ?? info + warning + error + critical;
  return {
    totalCount: overrides.totalCount ?? unreadCount,
    unreadCount,
    unreadBySeverity: { info, warning, error, critical },
    criticalUnread: critical,
    hasCriticalUnread: overrides.hasCriticalUnread ?? critical > 0,
    sources: overrides.sources ?? [],
  };
}

function makeListItem(overrides: Partial<InboxListItemDto> = {}): InboxListItemDto {
  return {
    id: overrides.id ?? 'evt-1',
    source: overrides.source ?? 'ci',
    title: overrides.title ?? 'Sample title',
    bodyPreview: overrides.sensitive ? '' : (overrides.bodyPreview ?? 'Sample body'),
    severity: overrides.severity ?? 'info',
    createdAt: overrides.createdAt ?? '2026-06-01T10:00:00.000Z',
    acceptedAt: overrides.acceptedAt ?? '2026-06-01T10:00:00.000Z',
    openedAt: overrides.openedAt ?? null,
    inboxAt: overrides.inboxAt ?? '2026-06-01T10:00:00.000Z',
    status: overrides.status ?? 'accepted',
    inboxUnread: overrides.inboxUnread ?? true,
    inboxVersion: overrides.inboxVersion ?? 1,
    sensitive: overrides.sensitive ?? false,
    silent: overrides.silent ?? false,
    tags: overrides.tags ?? [],
    clickBehavior: overrides.clickBehavior ?? 'details',
    conversationId: overrides.conversationId ?? null,
    attachmentCount: overrides.attachmentCount ?? 0,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('status bar badge formatting and real-time updates', () => {
  it('formats status bar text and tooltip safely without leaking event data', () => {
    assert.deepEqual(formatInboxStatusBar({ phase: 'running', listenerCount: 0, stats: null }), {
      text: 'Notify: ready',
      tone: 'success',
      tooltip: 'Orca Notify Inbox resident worker ready (no HTTP listener configured yet)',
    });

    assert.equal(formatInboxStatusBar({ phase: 'running', listenerCount: 1, stats: makeStats() }).text, 'Notify: listening');

    const unreadOnly = formatInboxStatusBar({
      phase: 'running',
      listenerCount: 1,
      stats: makeStats({ unreadCount: 3, unreadBySeverity: { info: 2, warning: 1, error: 0, critical: 0 } }),
    });
    assert.equal(unreadOnly.text, 'Notify (3)');
    assert.equal(unreadOnly.tone, 'accent');
    assert.match(unreadOnly.tooltip, /3 unread/);

    const critical = formatInboxStatusBar({
      phase: 'running',
      listenerCount: 1,
      stats: makeStats({ unreadCount: 4, unreadBySeverity: { info: 1, warning: 1, error: 0, critical: 2 }, criticalUnread: 2 }),
    });
    assert.equal(critical.text, '! Notify (4, 2 critical)');
    assert.equal(critical.tone, 'danger');
    assert.match(critical.tooltip, /2 critical/);

    const degradedCritical = formatInboxStatusBar({
      phase: 'degraded',
      listenerCount: 0,
      diagnosticMessage: 'optional method missing',
      stats: makeStats({ unreadCount: 1, criticalUnread: 1 }),
    });
    assert.equal(degradedCritical.tone, 'danger');
    assert.match(degradedCritical.text, /^! Notify/);
    assert.match(degradedCritical.tooltip, /degraded/);
  });

  it('updates status bar badge in real time on inserts, silent events, read toggles, and retention deletes', async () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [DEVICE_ID] });
    const hub = new InboxRealtimeHub({ accessGuard: guard, hostEpoch: 'epoch-badge-1' });
    const service = new InboxService({ eventStore: store, accessGuard: guard, realtimeHub: hub });
    const mock = createMockOrca();
    const ctx = createDeviceCtx();

    const listener: ManagedListener = {
      label: 'http-ingress',
      address: '127.0.0.1:0',
      close: () => undefined,
    };

    const manager = new WorkerLifecycleManager(mock.orca, 1, {
      heartbeatIntervalMs: 0,
      createListener: () => listener,
      inboxService: service,
      realtimeHub: hub,
    });

    try {
      // Seed one sensitive unread event BEFORE startup — title/body must never appear in status bar
      const secretTitle = 'TOP_SECRET_INCIDENT_TITLE';
      const secretBody = 'TOP_SECRET_CREDENTIAL_BODY';
      seedVisibleEvent(store, {
        source: 'billing',
        severity: 'warning',
        title: secretTitle,
        body: secretBody,
        sensitive: true,
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });

      await manager.start();
      assert.equal(hub.getActiveStatsObserverCount(), 1);
      const initialBar = mock.statusUpdates.at(-1)!;
      assert.equal(initialBar.id, STATUS_BAR_ITEM_ID);
      assert.equal(initialBar.text, 'Notify (1)');
      assert.equal(initialBar.tone, 'accent');
      assert.ok(!String(initialBar.text).includes(secretTitle));
      assert.ok(!String(initialBar.tooltip).includes(secretTitle));
      assert.ok(!String(initialBar.tooltip).includes(secretBody));

      // Silent critical event increments badge and triggers danger critical indicator
      const silentCritical = seedVisibleEvent(store, {
        source: 'ops',
        severity: 'critical',
        title: 'Silent outage',
        body: 'Critical silent event',
        silent: true,
        acceptedAt: '2026-06-01T10:01:00.000Z',
      });
      service.notifyEventCreated(silentCritical);
      await flushMicrotasks();

      const afterSilent = mock.statusUpdates.at(-1)!;
      assert.equal(afterSilent.text, '! Notify (2, 1 critical)');
      assert.equal(afterSilent.tone, 'danger');
      assert.ok(!String(afterSilent.tooltip).includes('Silent outage'));

      // Opening inbox via command handler never marks events read
      const openHandler = mock.panelHandlers.get(INBOX_OPEN_COMMAND_ID);
      assert.ok(openHandler);
      const openResult = (await openHandler(null)) as { ok: boolean; panelId: string; opened: boolean };
      assert.deepEqual(openResult, { ok: true, panelId: INBOX_PANEL_ID, opened: true });
      assert.ok(mock.hostCalls.some((c) => c.method === 'panel.open' && c.params?.id === INBOX_PANEL_ID));
      assert.equal(store.getInboxStats().unreadCount, 2);

      // Mark critical read -> critical alert clears, unread drops to 1
      service.markRead(ctx, silentCritical.id);
      await flushMicrotasks();
      const afterRead = mock.statusUpdates.at(-1)!;
      assert.equal(afterRead.text, 'Notify (1)');
      assert.equal(afterRead.tone, 'accent');

      // Mark critical unread again -> critical alert returns
      service.markUnread(ctx, silentCritical.id);
      await flushMicrotasks();
      const afterUnread = mock.statusUpdates.at(-1)!;
      assert.equal(afterUnread.text, '! Notify (2, 1 critical)');
      assert.equal(afterUnread.tone, 'danger');

      // Mark all read -> badge clears to listening
      service.markAllRead(ctx);
      await flushMicrotasks();
      assert.equal(mock.statusUpdates.at(-1)?.text, 'Notify: listening');
      assert.equal(mock.statusUpdates.at(-1)?.tone, 'success');

      // Mark unread and simulate retention delete
      service.markUnread(ctx, silentCritical.id);
      await flushMicrotasks();
      assert.equal(mock.statusUpdates.at(-1)?.text, '! Notify (1, 1 critical)');
      store.purgeExpiredEvents('2026-06-02T00:00:00.000Z', '2026-06-02T00:00:00.000Z');
      service.notifyEventDeleted(silentCritical.id, silentCritical.inboxVersion + 3);
      await flushMicrotasks();
      assert.equal(mock.statusUpdates.at(-1)?.text, 'Notify: listening');
      assert.equal(mock.statusUpdates.at(-1)?.tone, 'success');

      // Dispose unsubscribes cleanly
      await manager.dispose();
      assert.equal(hub.getActiveStatsObserverCount(), 0);
      assert.equal(mock.panelHandlers.size, 0);
      assert.equal(mock.statusUpdates.at(-1)?.text, 'Notify: stopped');
    } finally {
      await manager.dispose();
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('tracks badge deltas accurately when StatusBadgeTracker runs without authoritative stats snapshots', () => {
    const tracker = new StatusBadgeTracker();
    tracker.applySummary({
      type: 'event_created',
      hostEpoch: 'ep-1',
      seq: 1,
      eventId: 'a',
      inboxVersion: 0,
      severity: 'critical',
      inboxUnread: true,
    });
    assert.equal(tracker.getStats()?.unreadCount, 1);
    assert.equal(tracker.getStats()?.criticalUnread, 1);

    // Stale version ignored
    tracker.applySummary({
      type: 'read_state_changed',
      hostEpoch: 'ep-1',
      seq: 2,
      eventId: 'a',
      inboxVersion: 0,
      inboxUnread: false,
    });
    assert.equal(tracker.getStats()?.unreadCount, 1);

    // Newer read state updates count
    tracker.applySummary({
      type: 'read_state_changed',
      hostEpoch: 'ep-1',
      seq: 3,
      eventId: 'a',
      inboxVersion: 1,
      inboxUnread: false,
    });
    assert.equal(tracker.getStats()?.unreadCount, 0);
    assert.equal(tracker.getStats()?.criticalUnread, 0);

    // Delete tombstones item so stale create cannot resurrect it
    tracker.applySummary({
      type: 'event_deleted',
      hostEpoch: 'ep-1',
      seq: 4,
      eventId: 'a',
      inboxVersion: 2,
    });
    tracker.applySummary({
      type: 'event_created',
      hostEpoch: 'ep-1',
      seq: 5,
      eventId: 'a',
      inboxVersion: 1,
      severity: 'critical',
      inboxUnread: true,
    });
    assert.equal(tracker.getStats()?.totalCount, 0);
    assert.equal(tracker.getStats()?.unreadCount, 0);
  });
});

describe('literal substring search and sensitive body redaction', () => {
  it('treats SQL LIKE wildcards, regex metacharacters, quotes, brackets, and Unicode strictly literally', () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [DEVICE_ID] });
    const service = new InboxService({ eventStore: store, accessGuard: guard });
    const ctx = createDeviceCtx();

    try {
      const eSpecial = seedVisibleEvent(store, {
        title: 'Rate 100%_!\\ check',
        body: 'Patterns: foo.*bar [a-z] (foo|bar) $100 a+b? quote\'s "ok" Café 日本語',
        acceptedAt: '2026-06-01T10:05:00.000Z',
      });
      const eDecoy = seedVisibleEvent(store, {
        title: 'Rate 100xyz check',
        body: 'Plain text fooxxxbar m foo 100 axb ab cafe',
        acceptedAt: '2026-06-01T10:04:00.000Z',
      });
      const eSensitive = seedVisibleEvent(store, {
        title: 'Sensitive Key Alert',
        body: 'SECRET_PAYLOAD_100%_foo.*bar_$100',
        sensitive: true,
        acceptedAt: '2026-06-01T10:03:00.000Z',
      });

      const mustMatchOnlySpecial = [
        '100%_',
        '100%_!\\',
        '\\',
        'foo.*bar',
        '[a-z]',
        '(foo|bar)',
        '$100',
        'a+b?',
        "quote's",
        '"ok"',
        'café',
        'CAFÉ',
        '日本語',
      ];
      for (const query of mustMatchOnlySpecial) {
        const res = service.list(ctx, { filter: 'all', search: query });
        assert.deepEqual(
          res.items.map((item) => item.id),
          [eSpecial.id],
          `expected literal search "${query}" to match only eSpecial`,
        );
      }

      // Sensitive row preserves title and redacts bodyPreview
      const sensByTitle = service.list(ctx, { filter: 'all', search: 'sensitive key' });
      assert.deepEqual(sensByTitle.items.map((item) => item.id), [eSensitive.id]);
      assert.equal(sensByTitle.items[0]?.title, 'Sensitive Key Alert');
      assert.equal(sensByTitle.items[0]?.bodyPreview, '');

      // Searching sensitive body never matches or leaks
      assert.equal(service.list(ctx, { filter: 'all', search: 'SECRET_PAYLOAD' }).items.length, 0);
      assert.equal(
        matchesLiteralSearch(
          makeListItem({ id: 's1', title: 'Visible Title', bodyPreview: 'leaked', sensitive: true }),
          'leaked',
        ),
        false,
      );
      assert.equal(
        matchesLiteralSearch(
          makeListItem({ id: 's1', title: 'Visible Title', bodyPreview: '', sensitive: true }),
          'visible',
        ),
        true,
      );

      // Decoy is matched only by its own literal tokens, never by regex/wildcard queries
      assert.deepEqual(
        service.list(ctx, { filter: 'all', search: 'fooxxxbar' }).items.map((item) => item.id),
        [eDecoy.id],
      );
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('InboxListController state, filtering, pagination, retry, and real-time sync', () => {
  it('defaults to unread, handles empty list, failure + retry recovery, and never marks events read', async () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [DEVICE_ID] });
    const hub = new InboxRealtimeHub({ accessGuard: guard, hostEpoch: 'ep-ctrl-1' });
    const service = new InboxService({ eventStore: store, accessGuard: guard, realtimeHub: hub });
    const ctx = createDeviceCtx();

    let failOnce = true;
    const calls: string[] = [];
    const client: InboxListDataClient = {
      async list(query: InboxQuery): Promise<InboxListPage> {
        calls.push(`list:${query.filter ?? 'all'}`);
        if (failOnce) {
          failOnce = false;
          throw new Error('Upstream failed with Bearer secret-token pn_abc123.xyz');
        }
        return service.list(ctx, query);
      },
      async getStats(): Promise<InboxStats> {
        calls.push('stats');
        return service.getStats(ctx);
      },
    };

    try {
      const controller = new InboxListController({ client, pageSize: 2 });
      assert.equal(controller.getState().filter, 'unread');

      // Initial load failure sanitizes error message
      const failed = await controller.loadInitial();
      assert.equal(failed.loading, false);
      assert.ok(failed.error);
      assert.ok(!failed.error.includes('secret-token'));
      assert.ok(!failed.error.includes('pn_abc123'));
      assert.equal(failed.empty, true);

      // Retry recovers to explicit empty state
      const recovered = await controller.retry();
      assert.equal(recovered.error, null);
      assert.equal(recovered.empty, true);
      assert.equal(recovered.items.length, 0);
      assert.equal(recovered.hasMore, false);

      // Seed unread + read items and confirm opening/reloading never marks events read
      seedVisibleEvent(store, { source: 'ci', severity: 'error', title: 'CI failed', unread: true });
      seedVisibleEvent(store, { source: 'ci', severity: 'info', title: 'Old read', unread: false });

      const loaded = await controller.loadInitial();
      assert.equal(loaded.items.length, 1);
      assert.equal(loaded.items[0]?.title, 'CI failed');
      assert.equal(store.getInboxStats().unreadCount, 1);
      assert.ok(calls.every((c) => c.startsWith('list:') || c === 'stats'));
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('supports continuous multi-page pagination, load-more retry, combined filters, and clearFilters', async () => {
    const stateDir = createTempStateDir();
    const store = new EventStore(stateDir);
    const guard = new InboxAccessGuard({ hostId: HOST_ID, pairedDeviceIds: [DEVICE_ID] });
    const hub = new InboxRealtimeHub({ accessGuard: guard, hostEpoch: 'ep-page-1' });
    const service = new InboxService({ eventStore: store, accessGuard: guard, realtimeHub: hub });
    const ctx = createDeviceCtx();

    try {
      const seededIds: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const ev = seedVisibleEvent(store, {
          idempotencyKey: `page-${i}`,
          source: i % 2 === 0 ? 'ci' : 'ops',
          severity: i === 4 ? 'critical' : i % 2 === 0 ? 'warning' : 'info',
          title: `Event #${i} (100%_)`,
          body: i === 4 ? 'Sensitive hidden text' : `Details for event ${i}`,
          sensitive: i === 4,
          acceptedAt: `2026-06-01T10:0${i}:00.000Z`,
          unread: true,
        });
        seededIds.push(ev.id);
      }
      // Also seed a read event that should not appear under default unread filter
      const readEv = seedVisibleEvent(store, {
        idempotencyKey: 'read-one',
        source: 'ci',
        severity: 'warning',
        title: 'Read Event (100%_)',
        acceptedAt: '2026-06-01T10:09:00.000Z',
        unread: false,
      });

      let failNextLoadMore = false;
      const controller = new InboxListController({
        pageSize: 2,
        client: {
          async list(query) {
            if (failNextLoadMore && query.cursor) {
              failNextLoadMore = false;
              throw new Error('temporary network hiccup');
            }
            return service.list(ctx, query);
          },
          getStats: () => service.getStats(ctx),
        },
      });

      // Page 1
      let state = await controller.loadInitial();
      assert.equal(state.items.length, 2);
      assert.equal(state.hasMore, true);
      // Sensitive row keeps title and hides bodyPreview
      assert.equal(state.items[0]?.title, 'Event #4 (100%_)');
      assert.equal(state.items[0]?.bodyPreview, '');

      // Page 2 fails, then retry recovers without losing page 1
      failNextLoadMore = true;
      state = await controller.loadMore();
      assert.equal(state.items.length, 2);
      assert.equal(state.error, 'temporary network hiccup');
      assert.equal(state.hasMore, true);

      state = await controller.retry();
      assert.equal(state.error, null);
      assert.equal(state.items.length, 4);
      assert.equal(state.hasMore, true);

      // Insert a newer event concurrently before loading page 3
      const newest = seedVisibleEvent(store, {
        idempotencyKey: 'concurrent-new',
        source: 'ci',
        severity: 'critical',
        title: 'Concurrent alert',
        acceptedAt: '2026-06-01T10:10:00.000Z',
        unread: true,
      });
      const delta = hub.publishEventCreated({
        id: newest.id,
        source: newest.source,
        title: newest.title,
        bodyPreview: newest.body,
        severity: newest.severity,
        createdAt: newest.createdAt,
        acceptedAt: newest.acceptedAt,
        openedAt: newest.openedAt,
        inboxAt: newest.inboxAt!,
        status: 'accepted',
        inboxUnread: true,
        inboxVersion: newest.inboxVersion,
        sensitive: false,
        silent: false,
        tags: [],
        clickBehavior: 'details',
        conversationId: null,
        attachmentCount: 0,
      })!;
      controller.applyDelta(delta);

      // Page 3 completes with zero duplicates or skips
      state = await controller.loadMore();
      assert.equal(state.hasMore, false);
      const ids = state.items.map((item) => item.id);
      assert.equal(ids.length, 6);
      assert.equal(new Set(ids).size, 6);
      assert.equal(ids[0], newest.id);
      for (const id of seededIds) {
        assert.ok(ids.includes(id));
      }
      assert.ok(!ids.includes(readEv.id));

      // Combined filters: unread + source=ci + severity=warning + literal search
      await controller.setSource('ci');
      await controller.setSeverity('warning');
      state = await controller.setSearch('100%_');
      assert.equal(state.hasActiveFilters, true);
      assert.equal(state.items.length, 2);
      assert.ok(state.items.every((item) => item.inboxUnread && item.source === 'ci' && item.severity === 'warning'));

      // Switch to all to include readEv (pageSize=2 so load page 1 then page 2)
      state = await controller.setFilter('all');
      assert.equal(state.items.length, 2);
      assert.equal(state.hasMore, true);
      assert.ok(state.items.some((item) => item.id === readEv.id));
      state = await controller.loadMore();
      assert.equal(state.items.length, 3);
      assert.equal(state.hasMore, false);

      // clearFilters resets cleanly to default unread view with no source/severity/search
      state = await controller.clearFilters();
      assert.equal(state.filter, 'unread');
      assert.equal(state.source, null);
      assert.equal(state.severity, null);
      assert.equal(state.search, '');
      assert.equal(state.hasActiveFilters, false);
      assert.ok(!state.items.some((item) => item.id === readEv.id));
    } finally {
      store.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('converges real-time deltas for silent inserts, read toggles, retention deletes, and sync snapshots', async () => {
    const controller = new InboxListController({
      pageSize: 10,
      client: {
        list: () => ({ items: [], nextCursor: null, hostEpoch: 'ep-rt', currentSeq: 0 }),
        getStats: () => makeStats({ sources: [] }),
      },
    });
    await controller.loadInitial();
    await controller.setSource('ops');

    // Non-matching source is excluded from list
    controller.applyDelta({
      type: 'event_created',
      hostEpoch: 'ep-rt',
      seq: 1,
      timestamp: '2026-06-01T10:00:00.000Z',
      eventId: 'other-src',
      inboxVersion: 0,
      item: makeListItem({ id: 'other-src', source: 'ci', title: 'Other' }),
    });
    assert.equal(controller.getState().items.length, 0);

    // Silent matching event appears live
    controller.applyDelta({
      type: 'event_created',
      hostEpoch: 'ep-rt',
      seq: 2,
      timestamp: '2026-06-01T10:01:00.000Z',
      eventId: 'ops-silent',
      inboxVersion: 0,
      item: makeListItem({
        id: 'ops-silent',
        source: 'ops',
        severity: 'critical',
        title: 'Silent ops alert',
        silent: true,
        sensitive: true,
        bodyPreview: 'should be stripped',
      }),
    });
    assert.equal(controller.getState().items.length, 1);
    assert.equal(controller.getState().items[0]?.bodyPreview, '');

    // Mark read removes item from unread list
    controller.applyDelta({
      type: 'read_state_changed',
      hostEpoch: 'ep-rt',
      seq: 3,
      timestamp: '2026-06-01T10:02:00.000Z',
      eventId: 'ops-silent',
      inboxVersion: 1,
      inboxUnread: false,
    });
    assert.equal(controller.getState().items.length, 0);
    assert.equal(controller.getState().empty, true);

    // Mark unread with full item re-inserts it
    controller.applyDelta({
      type: 'read_state_changed',
      hostEpoch: 'ep-rt',
      seq: 4,
      timestamp: '2026-06-01T10:03:00.000Z',
      eventId: 'ops-silent',
      inboxVersion: 2,
      inboxUnread: true,
      item: makeListItem({
        id: 'ops-silent',
        source: 'ops',
        severity: 'critical',
        title: 'Silent ops alert',
        inboxVersion: 2,
        inboxUnread: true,
      }),
    });
    assert.equal(controller.getState().items.length, 1);

    // Retention delete removes item and prevents stale resurrection
    controller.applyDelta({
      type: 'event_deleted',
      hostEpoch: 'ep-rt',
      seq: 5,
      timestamp: '2026-06-01T10:04:00.000Z',
      eventId: 'ops-silent',
      inboxVersion: 3,
    });
    assert.equal(controller.getState().items.length, 0);
    const staleCreate: InboxDelta = {
      type: 'event_created',
      hostEpoch: 'ep-rt',
      seq: 6,
      timestamp: '2026-06-01T10:04:01.000Z',
      eventId: 'ops-silent',
      inboxVersion: 2,
      item: makeListItem({ id: 'ops-silent', source: 'ops', inboxVersion: 2 }),
    };
    controller.applyDelta(staleCreate);
    assert.equal(controller.getState().items.length, 0);

    // Host epoch mismatch flags resync; applySync snapshot recovers cleanly
    controller.applyDelta({
      type: 'stats_changed',
      hostEpoch: 'ep-new',
      seq: 1,
      timestamp: '2026-06-01T10:05:00.000Z',
      stats: makeStats(),
    });
    assert.equal(controller.getState().needsResync, true);

    const synced = controller.applySync({
      resyncRequired: true,
      reason: 'epoch_changed',
      hostEpoch: 'ep-new',
      currentSeq: 5,
      stats: makeStats({ unreadCount: 1, sources: ['ops'] }),
      snapshot: [
        makeListItem({ id: 'ops-new', source: 'ops', title: 'After restart', inboxVersion: 0 }),
        makeListItem({ id: 'ci-new', source: 'ci', title: 'Filtered out', inboxVersion: 0 }),
      ],
    });
    assert.equal(synced.needsResync, false);
    assert.equal(synced.hostEpoch, 'ep-new');
    assert.deepEqual(synced.items.map((item) => item.id), ['ops-new']);
  });
});

describe('panel/index.html static safety', () => {
  it('avoids unsafe HTML injection sinks and uses window.orca.host with textContent', () => {
    const html = fs.readFileSync(path.resolve('panel/index.html'), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(html));
    assert.ok(!/\bouterHTML\b/.test(html));
    assert.ok(!/\binsertAdjacentHTML\b/.test(html));
    assert.ok(!/\bdocument\.write\b/.test(html));
    assert.ok(html.includes('textContent'));
    assert.ok(html.includes('window.orca'));
    assert.ok(html.includes('plugin.request'));
    assert.ok(html.includes('Clear Filters'));
    assert.ok(html.includes('Load more'));
    assert.ok(html.includes('Retry'));
  });
});
