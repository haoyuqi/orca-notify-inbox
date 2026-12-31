import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_SPLIT_BREAKPOINT_PX,
  EventStore,
  INBOX_PANEL_ID,
  INBOX_PLUGIN_ID,
  InboxAccessError,
  InboxAccessGuard,
  InboxDetailController,
  InboxListController,
  InboxRealtimeHub,
  InboxService,
  InboxServiceError,
  classifyInboxError,
  type InboxAccessContext,
  type InboxDetailDataClient,
  type InboxEventDetail,
  type InboxMarkAllReadFilter,
  type StoredEvent,
} from '../../src/index.ts';

const HOST_ID = 'host-detail-test';
const OTHER_HOST_ID = 'host-other';
const DEVICE_ID = 'device-detail-1';

function createDeviceCtx(overrides: Partial<InboxAccessContext> = {}): InboxAccessContext {
  return {
    authKind: 'orca_device',
    hostId: HOST_ID,
    deviceId: DEVICE_ID,
    pluginId: INBOX_PLUGIN_ID,
    panelId: INBOX_PANEL_ID,
    ...overrides,
  };
}

function createTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-detail-sync-'));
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
    tags: string[];
    clickBehavior: 'details' | 'conversation';
    acceptedAt: string;
    openedAt: string;
    unread: boolean;
  }> = {},
): StoredEvent {
  const ts = overrides.acceptedAt ?? '2026-06-01T10:00:00.000Z';
  const created = store.createEvent({
    ownerId: 'owner-1',
    idempotencyKey: overrides.idempotencyKey ?? `key-${Math.random().toString(36).slice(2)}`,
    source: overrides.source ?? 'ci',
    severity: overrides.severity ?? 'info',
    title: overrides.title ?? 'Build finished',
    body: overrides.body ?? 'All checks passed.',
    sensitive: overrides.sensitive ?? false,
    silent: overrides.silent ?? false,
    tags: overrides.tags ?? [],
    clickBehavior: overrides.clickBehavior ?? 'details',
    createdAt: ts,
  });
  let event = store.markAccepted(created.event.id, ts)!;
  if (overrides.openedAt) {
    event = store.markOpened(event.id, overrides.openedAt)!;
  }
  if (overrides.unread === false && event.inboxUnread) {
    event = store.setInboxUnread(event.id, false)!;
  } else if (overrides.unread === true && !event.inboxUnread) {
    event = store.setInboxUnread(event.id, true)!;
  }
  return event;
}

function createTestHarness() {
  const stateDir = createTempStateDir();
  const store = new EventStore(stateDir);
  const accessGuard = new InboxAccessGuard({
    hostId: HOST_ID,
    pairedDeviceIds: [DEVICE_ID],
  });
  const realtimeHub = new InboxRealtimeHub({ accessGuard, hostEpoch: 'ep-detail-1' });
  const service = new InboxService({ eventStore: store, accessGuard, realtimeHub });
  const ctx = createDeviceCtx();

  const detailClient: InboxDetailDataClient = {
    getDetail: (eventId) => service.getDetail(ctx, eventId),
    markRead: (eventId, expectedVersion) => service.markRead(ctx, eventId, expectedVersion),
    markUnread: (eventId, expectedVersion) => service.markUnread(ctx, eventId, expectedVersion),
    markAllRead: (filter) => service.markAllRead(ctx, filter),
  };

  const listController = new InboxListController({
    pageSize: 20,
    defaultFilter: 'unread',
    client: {
      list: (query) => service.list(ctx, query),
      getStats: () => service.getStats(ctx),
    },
  });

  const subscription = realtimeHub.subscribe(ctx, (delta) => {
    listController.applyDelta(delta);
  });

  const cleanup = () => {
    subscription.dispose();
    realtimeHub.dispose();
    store.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  };

  return { stateDir, store, accessGuard, realtimeHub, service, ctx, detailClient, listController, cleanup };
}

function makeDetail(overrides: Partial<InboxEventDetail> = {}): InboxEventDetail {
  return {
    id: overrides.id ?? 'evt-1',
    source: overrides.source ?? 'ci',
    title: overrides.title ?? 'Sample title',
    body: overrides.body ?? 'Sample detail body',
    severity: overrides.severity ?? 'info',
    createdAt: overrides.createdAt ?? '2026-06-01T10:00:00.000Z',
    acceptedAt: overrides.acceptedAt ?? '2026-06-01T10:00:00.000Z',
    openedAt: overrides.openedAt ?? null,
    inboxAt: overrides.inboxAt ?? '2026-06-01T10:00:00.000Z',
    status: overrides.status ?? 'accepted',
    inboxUnread: overrides.inboxUnread ?? true,
    inboxVersion: overrides.inboxVersion ?? 0,
    sensitive: overrides.sensitive ?? false,
    silent: overrides.silent ?? false,
    tags: overrides.tags ?? [],
    clickBehavior: overrides.clickBehavior ?? 'details',
    conversationId: overrides.conversationId ?? null,
    conversationTarget: overrides.conversationTarget ?? null,
    conversationPrompt: overrides.conversationPrompt ?? null,
    customPrompt: overrides.customPrompt ?? false,
    attachments: overrides.attachments ?? [],
  };
}

describe('InboxDetailController read-after-detail-load and row stability', () => {
  it('opening or refreshing the list never marks any event read', async () => {
    const h = createTestHarness();
    const detailController = new InboxDetailController({
      client: h.detailClient,
      activeHostId: HOST_ID,
      listController: h.listController,
    });
    try {
      const ev1 = seedVisibleEvent(h.store, {
        title: 'Alert 1',
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });
      const ev2 = seedVisibleEvent(h.store, {
        title: 'Alert 2',
        acceptedAt: '2026-06-01T10:01:00.000Z',
      });

      await h.listController.loadInitial();
      await h.listController.loadInitial();
      assert.equal(h.store.getById(ev1.id)?.inboxUnread, true);
      assert.equal(h.store.getById(ev2.id)?.inboxUnread, true);
      assert.equal(h.service.getStats(h.ctx).unreadCount, 2);
      assert.equal(detailController.getState().detail, null);
    } finally {
      detailController.dispose();
      h.cleanup();
    }
  });

  it('marks event read only after getDetail succeeds and keeps unread on detail failure', async () => {
    const h = createTestHarness();
    const markReadCalls: Array<{ eventId: string; expectedVersion: number | undefined }> = [];
    let failNextDetail: Error | null = null;

    const controller = new InboxDetailController({
      activeHostId: HOST_ID,
      listController: h.listController,
      client: {
        getDetail: (eventId) => {
          if (failNextDetail) {
            throw failNextDetail;
          }
          return h.service.getDetail(h.ctx, eventId);
        },
        markRead: (eventId, expectedVersion) => {
          markReadCalls.push({ eventId, expectedVersion });
          return h.service.markRead(h.ctx, eventId, expectedVersion);
        },
        markUnread: (eventId, expectedVersion) =>
          h.service.markUnread(h.ctx, eventId, expectedVersion),
        markAllRead: (filter) => h.service.markAllRead(h.ctx, filter),
      },
    });

    try {
      const ev = seedVisibleEvent(h.store, {
        title: 'Private Alert',
        body: 'Top secret stack trace',
        sensitive: true,
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });
      await h.listController.loadInitial();

      // Failing getDetail (offline) must NOT call markRead or change unread state
      failNextDetail = new Error('network offline');
      let state = await controller.openEvent(ev.id);
      assert.equal(state.errorCode, 'offline');
      assert.equal(state.detail, null);
      assert.equal(markReadCalls.length, 0);
      assert.equal(h.store.getById(ev.id)?.inboxUnread, true);

      // Failing getDetail (unauthorized) must NOT call markRead or leak private body
      failNextDetail = new InboxAccessError('revoked_device');
      state = await controller.openEvent(ev.id);
      assert.equal(state.errorCode, 'revoked_device');
      assert.ok(!state.error?.includes('Top secret'));
      assert.equal(markReadCalls.length, 0);
      assert.equal(h.store.getById(ev.id)?.inboxUnread, true);

      // Successful getDetail marks read with expectedVersion
      failNextDetail = null;
      state = await controller.openEvent(ev.id);
      assert.equal(state.error, null);
      assert.equal(state.detail?.id, ev.id);
      assert.equal(state.detail?.body, 'Top secret stack trace');
      assert.equal(state.detail?.inboxUnread, false);
      assert.equal(markReadCalls.length, 1);
      assert.deepEqual(markReadCalls[0], { eventId: ev.id, expectedVersion: 0 });
      assert.equal(h.store.getById(ev.id)?.inboxUnread, false);
      assert.equal(h.store.getById(ev.id)?.inboxVersion, 1);
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });

  it('keeps currently opened row stable under unread filter until filter change or explicit refresh', async () => {
    const h = createTestHarness();
    const controller = new InboxDetailController({
      client: h.detailClient,
      activeHostId: HOST_ID,
      listController: h.listController,
    });

    try {
      const ev1 = seedVisibleEvent(h.store, {
        title: 'First',
        acceptedAt: '2026-06-01T10:02:00.000Z',
      });
      const ev2 = seedVisibleEvent(h.store, {
        title: 'Second',
        acceptedAt: '2026-06-01T10:01:00.000Z',
      });
      await h.listController.loadInitial();
      assert.deepEqual(
        controller.getDisplayItems(h.listController.getState().items).map((i) => i.id),
        [ev1.id, ev2.id],
      );

      // Open ev2 -> marked read -> realtime delta drops it from listController.items,
      // but controller.getDisplayItems keeps ev2 visible and stable!
      const opened = await controller.openEvent(ev2.id);
      assert.equal(opened.retainedRowId, ev2.id);
      assert.deepEqual(
        h.listController.getState().items.map((i) => i.id),
        [ev1.id],
      );
      const displayAfterRead = controller.getDisplayItems(h.listController.getState().items);
      assert.deepEqual(
        displayAfterRead.map((i) => i.id),
        [ev1.id, ev2.id],
      );
      assert.equal(displayAfterRead[1]?.inboxUnread, false);
      assert.equal(displayAfterRead[1]?.inboxVersion, 1);

      // Explicit refresh drops the retained row cleanly
      await h.listController.loadInitial();
      assert.equal(controller.getState().retainedRowId, null);
      assert.deepEqual(
        controller.getDisplayItems(h.listController.getState().items).map((i) => i.id),
        [ev1.id],
      );

      // Open ev1 (marked read & retained), then filter change drops retained row
      await controller.openEvent(ev1.id);
      assert.equal(controller.getState().retainedRowId, ev1.id);
      await h.listController.setSource('ops');
      assert.equal(controller.getState().retainedRowId, null);
      assert.equal(controller.getDisplayItems(h.listController.getState().items).length, 0);
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });

  it('drops retained row and clears open detail when event_deleted delta arrives', async () => {
    const h = createTestHarness();
    const controller = new InboxDetailController({
      client: h.detailClient,
      activeHostId: HOST_ID,
      listController: h.listController,
    });
    try {
      const ev = seedVisibleEvent(h.store, {
        title: 'Ephemeral alert',
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });
      await h.listController.loadInitial();
      await controller.openEvent(ev.id);
      assert.equal(controller.getState().retainedRowId, ev.id);

      const next = controller.applyDelta({
        type: 'event_deleted',
        hostEpoch: 'ep-detail-1',
        seq: 10,
        timestamp: '2026-06-01T10:05:00.000Z',
        eventId: ev.id,
        inboxVersion: 2,
      });
      assert.equal(next.retainedRowId, null);
      assert.equal(next.detail, null);
      assert.equal(next.errorCode, 'not_found');
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });

  it('ignores stale out-of-order getDetail response without marking abandoned event read', async () => {
    let resolveA!: (detail: InboxEventDetail) => void;
    let resolveB!: (detail: InboxEventDetail) => void;
    const markedRead: string[] = [];

    const controller = new InboxDetailController({
      activeHostId: HOST_ID,
      client: {
        getDetail: (eventId) =>
          new Promise<InboxEventDetail>((resolve) => {
            if (eventId === 'a') resolveA = resolve;
            else resolveB = resolve;
          }),
        markRead: (eventId) => {
          markedRead.push(eventId);
          return {
            updated: true,
            conflict: false,
            event: makeDetail({ id: eventId, inboxUnread: false, inboxVersion: 1 }),
            hostEpoch: 'ep-1',
            changeSeq: 1,
            stats: {
              totalCount: 2,
              unreadCount: 1,
              unreadBySeverity: { info: 1, warning: 0, error: 0, critical: 0 },
              criticalUnread: 0,
              hasCriticalUnread: false,
              sources: ['ci'],
            },
          };
        },
        markUnread: () => {
          throw new Error('unused');
        },
        markAllRead: () => {
          throw new Error('unused');
        },
      },
    });

    try {
      const pA = controller.openEvent('a');
      const pB = controller.openEvent('b');
      resolveB(makeDetail({ id: 'b', title: 'B' }));
      await pB;
      resolveA(makeDetail({ id: 'a', title: 'A' }));
      await pA;

      assert.equal(controller.getState().detail?.id, 'b');
      assert.deepEqual(markedRead, ['b']);
    } finally {
      controller.dispose();
    }
  });
});

describe('Single conflict control and bulk markAllRead snapshot boundary', () => {
  it('reconciles single markRead/markUnread optimistic version conflicts with server state', async () => {
    const h = createTestHarness();
    const controller = new InboxDetailController({
      client: h.detailClient,
      activeHostId: HOST_ID,
      listController: h.listController,
    });

    try {
      const ev = seedVisibleEvent(h.store, {
        title: 'Conflict event',
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });
      await h.listController.loadInitial();
      await controller.openEvent(ev.id);
      assert.equal(controller.getState().detail?.inboxVersion, 1);
      assert.equal(controller.getState().detail?.inboxUnread, false);

      // Simulate concurrent update on another device: mark unread -> mark read (version jumps to 3)
      h.service.markUnread(h.ctx, ev.id, 1);
      h.service.markRead(h.ctx, ev.id, 2);
      h.service.markUnread(h.ctx, ev.id, 3);

      // Client tries to markUnread with stale expectedVersion 1 -> conflict convergence!
      const result = await controller.markUnread(ev.id, 1);
      assert.ok(result);
      assert.equal(result.conflict, true);
      assert.equal(result.updated, false);
      assert.equal(result.event.inboxVersion, 4);
      assert.equal(result.event.inboxUnread, true);
      assert.equal(controller.getState().lastConflict, true);
      assert.equal(controller.getState().detail?.inboxVersion, 4);
      assert.equal(controller.getState().detail?.inboxUnread, true);

      // Subsequent toggle uses converged version 4 and succeeds cleanly
      const toggled = await controller.toggleReadState(ev.id);
      assert.ok(toggled);
      assert.equal(toggled.conflict, false);
      assert.equal(toggled.updated, true);
      assert.equal(toggled.event.inboxVersion, 5);
      assert.equal(toggled.event.inboxUnread, false);
      assert.equal(controller.getState().lastConflict, false);
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });

  it('enforces asOfInboxAt snapshot cutoff on bulk markAllRead without altering delivery timestamps', async () => {
    const h = createTestHarness();
    const capturedFilters: InboxMarkAllReadFilter[] = [];
    const controller = new InboxDetailController({
      activeHostId: HOST_ID,
      listController: h.listController,
      client: {
        getDetail: (id) => h.service.getDetail(h.ctx, id),
        markRead: (id, v) => h.service.markRead(h.ctx, id, v),
        markUnread: (id, v) => h.service.markUnread(h.ctx, id, v),
        markAllRead: (filter = {}) => {
          capturedFilters.push(filter);
          return h.service.markAllRead(h.ctx, filter);
        },
      },
    });

    try {
      const evOld = seedVisibleEvent(h.store, {
        title: 'Old accepted',
        acceptedAt: '2026-06-01T10:00:00.000Z',
        unread: true,
      });
      const evSnapshot = seedVisibleEvent(h.store, {
        title: 'Snapshot boundary opened',
        acceptedAt: '2026-06-01T10:02:00.000Z',
        openedAt: '2026-06-01T10:03:00.000Z',
        unread: true,
      });

      await h.listController.loadInitial();
      assert.equal(h.listController.getState().items.length, 2);

      // A newer event arrives AFTER the snapshot list was loaded
      const evNew = seedVisibleEvent(h.store, {
        title: 'Newly arrived',
        acceptedAt: '2026-06-01T10:05:00.000Z',
        unread: true,
      });

      // Bulk mark-all-read uses snapshot max inboxAt (10:02:00.000Z)
      const bulkResult = await controller.markAllRead();
      assert.equal(capturedFilters.length, 1);
      assert.equal(capturedFilters[0]?.asOfInboxAt, '2026-06-01T10:02:00.000Z');
      assert.equal(bulkResult.updatedCount, 2);
      assert.deepEqual(new Set(bulkResult.updatedIds), new Set([evOld.id, evSnapshot.id]));

      // Newly arrived event MUST remain unread!
      const afterNew = h.store.getById(evNew.id)!;
      assert.equal(afterNew.inboxUnread, true);
      assert.equal(afterNew.inboxVersion, 0);

      // Delivery status, acceptedAt, openedAt, createdAt, inboxAt MUST be untouched!
      const afterOld = h.store.getById(evOld.id)!;
      assert.equal(afterOld.inboxUnread, false);
      assert.equal(afterOld.status, 'accepted');
      assert.equal(afterOld.acceptedAt, '2026-06-01T10:00:00.000Z');
      assert.equal(afterOld.openedAt, null);
      assert.equal(afterOld.inboxAt, '2026-06-01T10:00:00.000Z');

      const afterSnapshot = h.store.getById(evSnapshot.id)!;
      assert.equal(afterSnapshot.inboxUnread, false);
      assert.equal(afterSnapshot.status, 'opened');
      assert.equal(afterSnapshot.acceptedAt, '2026-06-01T10:02:00.000Z');
      assert.equal(afterSnapshot.openedAt, '2026-06-01T10:03:00.000Z');
      assert.equal(afterSnapshot.inboxAt, '2026-06-01T10:02:00.000Z');

      // Invalid asOfInboxAt is rejected cleanly by InboxService
      assert.throws(
        () => h.service.markAllRead(h.ctx, { asOfInboxAt: 'not-a-timestamp' }),
        (err: unknown) => err instanceof InboxServiceError && err.code === 'invalid_argument',
      );
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });

  it('performs no-op when markAllRead is invoked with empty visible snapshot and no explicit cutoff', async () => {
    const h = createTestHarness();
    let calls = 0;
    const controller = new InboxDetailController({
      activeHostId: HOST_ID,
      listController: h.listController,
      client: {
        getDetail: (id) => h.service.getDetail(h.ctx, id),
        markRead: (id, v) => h.service.markRead(h.ctx, id, v),
        markUnread: (id, v) => h.service.markUnread(h.ctx, id, v),
        markAllRead: (filter) => {
          calls += 1;
          return h.service.markAllRead(h.ctx, filter);
        },
      },
    });
    try {
      await h.listController.loadInitial();
      // Unseen event arrives after empty snapshot
      const unseen = seedVisibleEvent(h.store, {
        title: 'Unseen',
        acceptedAt: '2026-06-01T10:10:00.000Z',
      });
      const result = await controller.markAllRead();
      assert.equal(result.updatedCount, 0);
      assert.equal(calls, 0);
      assert.equal(h.store.getById(unseen.id)?.inboxUnread, true);
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });
});

describe('Responsive split/narrow layout and exact scroll restoration', () => {
  it('switches between split and narrow modes and restores exact scrollTop on Back', async () => {
    const h = createTestHarness();
    const controller = new InboxDetailController({
      client: h.detailClient,
      activeHostId: HOST_ID,
      listController: h.listController,
      initialViewportWidth: DEFAULT_SPLIT_BREAKPOINT_PX + 200,
    });

    try {
      const ev1 = seedVisibleEvent(h.store, {
        title: 'Row 1',
        acceptedAt: '2026-06-01T10:01:00.000Z',
      });
      const ev2 = seedVisibleEvent(h.store, {
        title: 'Row 2',
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });

      assert.equal(controller.getState().viewportMode, 'split');

      // Narrow screen switches to single-pane navigation
      let state = controller.setViewportWidth(390);
      assert.equal(state.viewportMode, 'narrow');
      assert.equal(state.activeView, 'list');

      // Opening ev1 saves exact scrollTop = 342
      state = await controller.openEvent(ev1.id, { scrollTop: 342 });
      assert.equal(state.activeView, 'detail');
      assert.equal(state.savedScrollTop, 342);
      assert.equal(state.restoreScrollTop, null);

      // Opening ev2 while already in detail view preserves original savedScrollTop (342)
      state = await controller.openEvent(ev2.id, { scrollTop: 0 });
      assert.equal(state.activeView, 'detail');
      assert.equal(state.savedScrollTop, 342);

      // Pressing Back switches to list and exposes exact restoreScrollTop (342)
      state = controller.backToList();
      assert.equal(state.activeView, 'list');
      assert.equal(state.restoreScrollTop, 342);

      state = controller.acknowledgeScrollRestore();
      assert.equal(state.restoreScrollTop, null);
      assert.equal(state.savedScrollTop, 342);

      // Resize back to wide split view
      state = controller.setViewportWidth(1024);
      assert.equal(state.viewportMode, 'split');
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });
});

describe('Notification click recovery, offline/reconnect, and no auto-agent launch', () => {
  it('stores pending target when offline, resolves only target on reconnect, and never launches an Agent', async () => {
    const h = createTestHarness();
    const detailCalls: string[] = [];
    const controller = new InboxDetailController({
      activeHostId: HOST_ID,
      listController: h.listController,
      initialOnline: false,
      client: {
        getDetail: (id) => {
          detailCalls.push(id);
          return h.service.getDetail(h.ctx, id);
        },
        markRead: (id, v) => h.service.markRead(h.ctx, id, v),
        markUnread: (id, v) => h.service.markUnread(h.ctx, id, v),
        markAllRead: (filter) => h.service.markAllRead(h.ctx, filter),
      },
    });

    try {
      const targetEv = seedVisibleEvent(h.store, {
        title: 'Investigate CI failure',
        body: 'Click behavior is conversation — must not auto-launch Agent.',
        clickBehavior: 'conversation',
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });
      const unrelatedEv = seedVisibleEvent(h.store, {
        title: 'Unrelated notification',
        acceptedAt: '2026-06-01T10:01:00.000Z',
      });

      // Click while offline stores target, does NOT call getDetail or markRead
      let state = await controller.handleNotificationClick({
        hostId: HOST_ID,
        eventId: targetEv.id,
      });
      assert.equal(state.errorCode, 'offline');
      assert.deepEqual(state.pendingTarget, { hostId: HOST_ID, eventId: targetEv.id });
      assert.ok(state.notice?.includes('Offline'));
      assert.equal(detailCalls.length, 0);
      assert.equal(h.store.getById(targetEv.id)?.inboxUnread, true);
      assert.equal(h.store.getById(unrelatedEv.id)?.inboxUnread, true);

      // Reconnect opens ONLY targetEv, marks ONLY targetEv read, clears pendingTarget
      state = await controller.handleReconnect();
      assert.equal(state.online, true);
      assert.equal(state.pendingTarget, null);
      assert.equal(state.notice, null);
      assert.equal(state.detail?.id, targetEv.id);
      assert.equal(state.detail?.clickBehavior, 'conversation');
      assert.deepEqual(detailCalls, [targetEv.id]);
      assert.equal(h.store.getById(targetEv.id)?.inboxUnread, false);
      assert.equal(h.store.getById(unrelatedEv.id)?.inboxUnread, true);
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });

  it('handles expired, unauthorized, and wrong-host click targets with sanitized errors', async () => {
    const h = createTestHarness();
    let switchAllowed = false;
    let activeCtx = h.ctx;

    const controller = new InboxDetailController({
      activeHostId: HOST_ID,
      switchHost: () => switchAllowed,
      client: {
        getDetail: (id) => h.service.getDetail(activeCtx, id),
        markRead: (id, v) => h.service.markRead(activeCtx, id, v),
        markUnread: (id, v) => h.service.markUnread(activeCtx, id, v),
        markAllRead: (filter) => h.service.markAllRead(activeCtx, filter),
      },
    });

    try {
      // Wrong host rejected safely
      let state = await controller.handleNotificationClick({
        hostId: OTHER_HOST_ID,
        eventId: 'evt-other',
      });
      assert.equal(state.errorCode, 'wrong_host');
      assert.equal(state.pendingTarget, null);
      assert.ok(state.error?.includes('different host'));

      // Expired / not_found target after offline reconnect clears pendingTarget
      controller.setOnline(false);
      await controller.handleNotificationClick({ hostId: HOST_ID, eventId: 'expired-id' });
      state = await controller.handleReconnect();
      assert.equal(state.pendingTarget, null);
      assert.equal(state.errorCode, 'not_found');
      assert.ok(state.error?.includes('expired'));

      // Unauthorized device error does not leak internal details
      const ev = seedVisibleEvent(h.store, {
        title: 'Confidential title',
        body: 'Bearer pn_abcd.supersecret1234567890123456789012345678',
        acceptedAt: '2026-06-01T10:00:00.000Z',
      });
      activeCtx = createDeviceCtx({ deviceId: 'device-unpaired' });
      state = await controller.handleNotificationClick({ hostId: HOST_ID, eventId: ev.id });
      assert.equal(state.errorCode, 'unauthorized_device');
      assert.ok(!state.error?.includes('Confidential'));
      assert.ok(!state.error?.includes('pn_'));
      assert.equal(h.store.getById(ev.id)?.inboxUnread, true);

      // Host switch callback allows targeting switched host
      switchAllowed = true;
      activeCtx = h.ctx;
      state = await controller.handleNotificationClick({ hostId: OTHER_HOST_ID, eventId: ev.id });
      assert.equal(state.activeHostId, OTHER_HOST_ID);
      assert.equal(state.detail?.id, ev.id);
    } finally {
      controller.dispose();
      h.cleanup();
    }
  });

  it('classifies inbox errors into sanitized messages without leaking secrets', () => {
    const unknown = classifyInboxError(new Error('boom Bearer secret-token-value'));
    assert.equal(unknown.code, 'unknown');
    assert.ok(!unknown.message.includes('secret-token-value'));

    assert.equal(classifyInboxError({ code: 'http_token_forbidden' }).code, 'http_token_forbidden');
    assert.equal(classifyInboxError({ code: 'unauthorized_panel' }).code, 'unauthorized_panel');
    assert.equal(classifyInboxError({ status: 404 }).code, 'not_found');
    assert.equal(classifyInboxError({ code: 'ECONNREFUSED' }).code, 'offline');
  });
});

describe('panel/index.html detail & responsive controls', () => {
  it('includes split/narrow layout, detail actions, bulk cutoff, and zero HTML injection sinks', () => {
    const html = fs.readFileSync(path.resolve('panel/index.html'), 'utf8');
    assert.ok(!/\binnerHTML\b/.test(html));
    assert.ok(!/\bouterHTML\b/.test(html));
    assert.ok(!/\binsertAdjacentHTML\b/.test(html));
    assert.ok(!/\bdocument\.write\b/.test(html));
    assert.ok(html.includes('mode-split'));
    assert.ok(html.includes('mode-narrow'));
    assert.ok(html.includes('detail-back-btn'));
    assert.ok(html.includes('savedScrollTop'));
    assert.ok(html.includes('asOfInboxAt'));
    assert.ok(html.includes('inbox.detail'));
    assert.ok(html.includes('inbox.markRead'));
    assert.ok(html.includes('inbox.markUnread'));
    assert.ok(html.includes('inbox.markAllRead'));
    assert.ok(html.includes('Mark All Read'));
    assert.ok(html.includes('does not launch an Agent automatically'));
  });
});
