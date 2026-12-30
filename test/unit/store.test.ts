import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import {
  ConfigError,
  EventStore,
  EventStoreError,
  ONE_SHOT_FAILED_RETENTION_MS,
  RetentionManager,
  sweepExpiredEvents,
  type AttachmentMetadata,
} from '../../src/index.ts';

function makeStateDir(prefix = 'oai-store-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function makeAttachment(
  id: string,
  storedPath: string,
  overrides: Partial<AttachmentMetadata> = {},
): AttachmentMetadata {
  return {
    id,
    filename: overrides.filename ?? `${id}.png`,
    mimeType: overrides.mimeType ?? 'image/png',
    sizeBytes: overrides.sizeBytes ?? 128,
    sha256: overrides.sha256 ?? id.padEnd(64, 'a').slice(0, 64),
    storedPath,
  };
}

describe('EventStore host isolation and persistence', () => {
  it('enforces 0700 stateDir, 0600 SQLite permissions, WAL mode, and foreign keys', () => {
    const insecureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-store-badperm-'));
    try {
      fs.chmodSync(insecureDir, 0o755);
      assert.throws(() => new EventStore(insecureDir), {
        name: 'ConfigError',
        code: 'CONFIG_INSECURE_PERMISSIONS',
      } satisfies Partial<ConfigError>);
    } finally {
      fs.rmSync(insecureDir, { recursive: true, force: true });
    }

    const dir = makeStateDir();
    try {
      const store = new EventStore(dir);
      try {
        const dbPath = path.join(dir, 'events.sqlite');
        assert.equal(store.dbPath, dbPath);
        assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
        assert.equal(store.getSchemaVersion(), 2);
      } finally {
        store.close();
      }

      const raw = new DatabaseSync(path.join(dir, 'events.sqlite'));
      try {
        const journal = raw.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
        const fk = raw.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
        assert.equal(journal.journal_mode.toLowerCase(), 'wal');
        assert.equal(fk.foreign_keys, 1);
      } finally {
        raw.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects symlinked events.sqlite', () => {
    const dir = makeStateDir();
    const otherDir = makeStateDir('oai-store-target-');
    try {
      const targetFile = path.join(otherDir, 'real.sqlite');
      fs.writeFileSync(targetFile, '', { mode: 0o600 });
      fs.symlinkSync(targetFile, path.join(dir, 'events.sqlite'));
      assert.throws(() => new EventStore(dir), {
        name: 'EventStoreError',
        code: 'STORE_SYMLINK_REJECTED',
      } satisfies Partial<EventStoreError>);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('persists events across close() and reopen with idempotency, attachments, conversation links, and inbox state', () => {
    const dir = makeStateDir();
    try {
      const attachment = makeAttachment('att-1', 'att-1.png', {
        filename: 'report.png',
        sizeBytes: 2048,
      });

      let eventId = '';
      {
        const store = new EventStore(dir);
        try {
          const created = store.createEvent({
            ownerId: 'caller-ci',
            idempotencyKey: 'job-42',
            explicitEventKey: true,
            source: 'github-actions',
            severity: 'error',
            title: 'Build failed',
            body: 'Secret stack trace details',
            sensitive: true,
            silent: false,
            tags: ['ci', 'main'],
            clickBehavior: 'conversation',
            attachments: [attachment],
            conversationTarget: {
              cwd: '/workspace/app',
              project: 'app',
              provider: 'openai/gpt-5',
              modeId: 'agent',
            },
            conversationPrompt: 'Inspect build failure',
            customPrompt: true,
            createdAt: '2026-06-01T10:00:00.000Z',
          });

          assert.equal(created.created, true);
          assert.equal(created.event.status, 'failed');
          assert.equal(created.event.acceptedAt, null);
          assert.equal(created.event.openedAt, null);
          assert.equal(created.event.inboxUnread, true);
          assert.equal(created.event.inboxVersion, 0);
          assert.equal(created.event.inboxAt, null);
          eventId = created.event.id;

          // Replay for same owner + key returns existing row without creating duplicate
          const replay = store.createEvent({
            ownerId: 'caller-ci',
            idempotencyKey: 'job-42',
            source: 'github-actions',
            severity: 'info',
            title: 'Should be ignored',
            body: 'Ignored',
          });
          assert.equal(replay.created, false);
          assert.equal(replay.event.id, eventId);

          // Different owner with same idempotencyKey creates a distinct event
          const otherOwner = store.createEvent({
            ownerId: 'caller-deploy',
            idempotencyKey: 'job-42',
            source: 'deploy',
            severity: 'info',
            title: 'Deploy started',
            body: 'Deploy body',
            createdAt: '2026-06-01T10:01:00.000Z',
          });
          assert.equal(otherOwner.created, true);
          assert.notEqual(otherOwner.event.id, eventId);

          // Failed events are not visible in inbox yet
          assert.equal(store.listVisibleInbox().items.length, 0);

          const accepted = store.markAccepted(eventId, '2026-06-01T10:02:00.000Z');
          assert.ok(accepted);
          assert.equal(accepted.status, 'accepted');
          assert.equal(accepted.acceptedAt, '2026-06-01T10:02:00.000Z');
          assert.equal(accepted.inboxAt, '2026-06-01T10:02:00.000Z');
          assert.equal(accepted.inboxUnread, true);

          const opened = store.markOpened(eventId, '2026-06-01T10:03:00.000Z', 0);
          assert.ok(opened);
          assert.equal(opened.status, 'opened');
          assert.equal(opened.acceptedAt, '2026-06-01T10:02:00.000Z');
          assert.equal(opened.openedAt, '2026-06-01T10:03:00.000Z');
          assert.equal(opened.inboxUnread, false);
          assert.equal(opened.inboxVersion, 1);

          // Mark back unread; must not mutate status, acceptedAt, openedAt, or inboxAt
          const unreadAgain = store.setInboxUnread(eventId, true);
          assert.ok(unreadAgain);
          assert.equal(unreadAgain.inboxUnread, true);
          assert.equal(unreadAgain.inboxVersion, 2);
          assert.equal(unreadAgain.status, 'opened');
          assert.equal(unreadAgain.acceptedAt, '2026-06-01T10:02:00.000Z');
          assert.equal(unreadAgain.openedAt, '2026-06-01T10:03:00.000Z');
          assert.equal(unreadAgain.inboxAt, '2026-06-01T10:02:00.000Z');

          // Stale expectedInboxVersion (0) must not clear unread
          const staleOpen = store.markOpened(eventId, '2026-06-01T10:04:00.000Z', 0);
          assert.ok(staleOpen);
          assert.equal(staleOpen.inboxUnread, true);
          assert.equal(staleOpen.openedAt, '2026-06-01T10:03:00.000Z');

          // Associate conversation (idempotent for same ID, rejects conflicting ID)
          const conv = store.associateConversation(eventId, 'conv-999');
          assert.ok(conv);
          assert.equal(conv.conversationId, 'conv-999');
          const convSame = store.associateConversation(eventId, 'conv-999');
          assert.equal(convSame?.conversationId, 'conv-999');
          assert.throws(() => store.associateConversation(eventId, 'conv-other'), {
            name: 'EventStoreError',
            code: 'STORE_CONVERSATION_CONFLICT',
          } satisfies Partial<EventStoreError>);
        } finally {
          store.close();
        }
      }

      // Reopen and verify full state survived restart
      const reopened = new EventStore(dir);
      try {
        const byId = reopened.getById(eventId);
        assert.ok(byId);
        assert.equal(byId.status, 'opened');
        assert.equal(byId.acceptedAt, '2026-06-01T10:02:00.000Z');
        assert.equal(byId.openedAt, '2026-06-01T10:03:00.000Z');
        assert.equal(byId.inboxAt, '2026-06-01T10:02:00.000Z');
        assert.equal(byId.inboxUnread, true);
        assert.equal(byId.inboxVersion, 2);
        assert.equal(byId.conversationId, 'conv-999');
        assert.deepEqual(byId.tags, ['ci', 'main']);
        assert.deepEqual(byId.attachments, [attachment]);
        assert.deepEqual(byId.conversationTarget, {
          cwd: '/workspace/app',
          project: 'app',
          provider: 'openai/gpt-5',
          modeId: 'agent',
        });
        assert.equal(byId.conversationPrompt, 'Inspect build failure');
        assert.equal(byId.customPrompt, true);

        const byKey = reopened.getByOwnerAndKey('caller-ci', 'job-42');
        assert.equal(byKey?.id, eventId);

        const inbox = reopened.listVisibleInbox({ includeSources: true });
        assert.equal(inbox.items.length, 1);
        assert.equal(inbox.items[0]?.bodyPreview, ''); // sensitive event masks bodyPreview
        assert.equal(inbox.items[0]?.attachmentCount, 1);
        assert.deepEqual(inbox.sources, ['github-actions']);

        // Searching body of sensitive event must not match
        const secretSearch = reopened.listVisibleInbox({ query: 'Secret stack trace' });
        assert.equal(secretSearch.items.length, 0);
        const titleSearch = reopened.listVisibleInbox({ query: 'build failed' });
        assert.equal(titleSearch.items.length, 1);
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('EventStore transactional schema migrations', () => {
  it('upgrades a synthetic v1 compatibility DB transactionally and rolls back cleanly on mid-migration failure', () => {
    const dir = makeStateDir();
    try {
      const dbPath = path.join(dir, 'events.sqlite');
      const v1Attachment = makeAttachment('v1-att', 'v1-att.pdf', {
        filename: 'log.pdf',
        mimeType: 'application/pdf',
      });

      // Build a synthetic v1 DB missing tags, inbox_unread, inbox_version, inbox_at, explicit_event_key, etc.
      const legacyDb = new DatabaseSync(dbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE events (
            id TEXT PRIMARY KEY,
            owner_id TEXT NOT NULL,
            idempotency_key TEXT NOT NULL,
            source TEXT NOT NULL,
            severity TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT NOT NULL,
            status TEXT NOT NULL CHECK (status IN ('queued', 'accepted', 'opened')),
            created_at TEXT NOT NULL,
            accepted_at TEXT,
            opened_at TEXT,
            conversation_id TEXT,
            attachments TEXT NOT NULL DEFAULT '[]',
            UNIQUE (owner_id, idempotency_key)
          );
          PRAGMA user_version = 1;
        `);
        const insert = legacyDb.prepare(`
          INSERT INTO events (
            id, owner_id, idempotency_key, source, severity, title, body,
            status, created_at, accepted_at, opened_at, conversation_id, attachments
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        insert.run(
          'evt-queued',
          'caller-1',
          'k-1',
          'cron',
          'warning',
          'Queued legacy',
          'Body 1',
          'queued',
          '2026-05-01T00:00:00.000Z',
          null,
          null,
          null,
          '[]',
        );
        insert.run(
          'evt-accepted',
          'caller-1',
          'k-2',
          'cron',
          'info',
          'Accepted legacy',
          'Body 2',
          'accepted',
          '2026-05-02T00:00:00.000Z',
          '2026-05-02T00:00:05.000Z',
          null,
          'conv-legacy-1',
          JSON.stringify([v1Attachment]),
        );
        insert.run(
          'evt-opened-no-ack',
          'caller-1',
          'k-3',
          'cron',
          'critical',
          'Opened without ack',
          'Body 3',
          'opened',
          '2026-05-03T00:00:00.000Z',
          null,
          '2026-05-03T00:01:00.000Z',
          'conv-legacy-2',
          '[]',
        );
      } finally {
        legacyDb.close();
      }
      fs.chmodSync(dbPath, 0o600);

      // 1. Simulate mid-migration failure right before COMMIT
      assert.throws(
        () =>
          new EventStore(dir, {
            onBeforeMigrationCommit: () => {
              throw new Error('simulated crash before migration commit');
            },
          }),
        /simulated crash before migration commit/,
      );

      // Verify atomic rollback left v1 schema & rows completely untouched and readable at version 1
      const afterRollback = new DatabaseSync(dbPath);
      try {
        const versionRow = afterRollback.prepare('PRAGMA user_version').get() as {
          user_version: number;
        };
        assert.equal(versionRow.user_version, 1);

        const cols = (
          afterRollback.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        assert.equal(cols.includes('inbox_unread'), false);
        assert.equal(cols.includes('tags'), false);

        const queuedRow = afterRollback
          .prepare('SELECT status, conversation_id FROM events WHERE id = ?')
          .get('evt-queued') as { status: string; conversation_id: string | null };
        assert.equal(queuedRow.status, 'queued');
      } finally {
        afterRollback.close();
      }

      // 2. Reopen normally and verify full v1 -> v2 migration
      const migrated = new EventStore(dir);
      try {
        assert.equal(migrated.getSchemaVersion(), 2);

        const q = migrated.getById('evt-queued');
        assert.ok(q);
        assert.equal(q.status, 'failed');
        assert.equal(q.explicitEventKey, true);
        assert.equal(q.inboxUnread, true);
        assert.equal(q.inboxAt, null);
        assert.deepEqual(q.tags, []);

        const a = migrated.getById('evt-accepted');
        assert.ok(a);
        assert.equal(a.status, 'accepted');
        assert.equal(a.acceptedAt, '2026-05-02T00:00:05.000Z');
        assert.equal(a.inboxAt, '2026-05-02T00:00:05.000Z');
        assert.equal(a.inboxUnread, true);
        assert.equal(a.conversationId, 'conv-legacy-1');
        assert.deepEqual(a.attachments, [v1Attachment]);

        const o = migrated.getById('evt-opened-no-ack');
        assert.ok(o);
        assert.equal(o.status, 'opened');
        assert.equal(o.acceptedAt, null); // never fabricated
        assert.equal(o.openedAt, '2026-05-03T00:01:00.000Z');
        assert.equal(o.inboxAt, '2026-05-03T00:01:00.000Z');
        assert.equal(o.inboxUnread, false);
        assert.equal(o.conversationId, 'conv-legacy-2');

        const counts = migrated.getInboxCounts();
        assert.equal(counts.unreadCount, 1);
        assert.equal(counts.hasCriticalUnread, false);
      } finally {
        migrated.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Retention sweeper and host-isolated attachment cleanup', () => {
  it('enforces retention rules, preserves explicit-key failed rows and in-flight events, and ignores read-state toggles', () => {
    const dir = makeStateDir();
    try {
      const store = new EventStore(dir);
      try {
        const now = new Date('2026-06-30T12:00:00.000Z');
        const old31d = new Date(now.getTime() - 31 * 86_400_000).toISOString();
        const fresh29d = new Date(now.getTime() - 29 * 86_400_000).toISOString();
        const old6m = new Date(now.getTime() - (ONE_SHOT_FAILED_RETENTION_MS + 60_000)).toISOString();
        const fresh2m = new Date(now.getTime() - 2 * 60_000).toISOString();

        // 1. Expired accepted row (31d ago)
        const expiredAccepted = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'k-acc-old',
          source: 's',
          severity: 'info',
          title: 'Old accepted',
          body: 'b',
          createdAt: old31d,
        }).event;
        store.markAccepted(expiredAccepted.id, old31d);

        // 2. Fresh accepted row (29d ago)
        const freshAccepted = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'k-acc-fresh',
          source: 's',
          severity: 'info',
          title: 'Fresh accepted',
          body: 'b',
          createdAt: fresh29d,
        }).event;
        store.markAccepted(freshAccepted.id, fresh29d);

        // 3. Opened row with accepted_at < cutoff, even after toggling inbox_unread back and forth
        const openedWithAck = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'k-open-ack-old',
          source: 's',
          severity: 'info',
          title: 'Old opened with ack',
          body: 'b',
          createdAt: old31d,
        }).event;
        store.markAccepted(openedWithAck.id, old31d);
        store.markOpened(openedWithAck.id, fresh29d);
        // Toggle read state right at `now` — MUST NOT extend retention or mutate timestamps
        const toggledUnread = store.setInboxUnread(openedWithAck.id, true);
        assert.equal(toggledUnread?.acceptedAt, old31d);
        assert.equal(toggledUnread?.openedAt, fresh29d);
        const toggledRead = store.setInboxUnread(openedWithAck.id, false);
        assert.equal(toggledRead?.acceptedAt, old31d);
        assert.equal(toggledRead?.openedAt, fresh29d);

        // 4. Opened one-shot row with accepted_at IS NULL and opened_at < cutoff
        const oneShotOpenedOld = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'oneshot-open-old',
          explicitEventKey: false,
          source: 's',
          severity: 'info',
          title: 'One-shot opened old',
          body: 'b',
          createdAt: old31d,
        }).event;
        const openedOneShot = store.markOpened(oneShotOpenedOld.id, old31d);
        assert.equal(openedOneShot?.acceptedAt, null);

        // 5. Unaccepted one-shot failed rows: >5m deleted unless in-flight, <5m preserved
        const oneShotFailedOld = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'oneshot-fail-old',
          explicitEventKey: false,
          source: 's',
          severity: 'info',
          title: 'One-shot failed old',
          body: 'b',
          createdAt: old6m,
        }).event;
        const oneShotFailedInFlight = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'oneshot-fail-inflight',
          explicitEventKey: false,
          source: 's',
          severity: 'info',
          title: 'One-shot failed inflight',
          body: 'b',
          createdAt: old6m,
        }).event;
        const oneShotFailedFresh = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'oneshot-fail-fresh',
          explicitEventKey: false,
          source: 's',
          severity: 'info',
          title: 'One-shot failed fresh',
          body: 'b',
          createdAt: fresh2m,
        }).event;

        // 6. Explicit-key failed row older than 30d MUST be preserved
        const explicitFailedOld = store.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'explicit-fail-old',
          explicitEventKey: true,
          source: 's',
          severity: 'error',
          title: 'Explicit failed old',
          body: 'b',
          createdAt: old31d,
        }).event;

        // Invalid retentionDays throws
        assert.throws(() => sweepExpiredEvents(store, { retentionDays: 0, now }), RangeError);
        assert.throws(() => sweepExpiredEvents(store, { retentionDays: 366, now }), RangeError);

        // Run default 30-day sweep with in-flight exclusion
        const result = sweepExpiredEvents(store, {
          now,
          inFlightEventIds: new Set([oneShotFailedInFlight.id]),
        });
        assert.equal(result.deletedVisibleCount, 3);
        assert.equal(result.deletedOneShotFailedCount, 1);

        assert.equal(store.getById(expiredAccepted.id), undefined);
        assert.equal(store.getById(openedWithAck.id), undefined);
        assert.equal(store.getById(oneShotOpenedOld.id), undefined);
        assert.equal(store.getById(oneShotFailedOld.id), undefined);

        assert.ok(store.getById(freshAccepted.id));
        assert.ok(store.getById(oneShotFailedInFlight.id));
        assert.ok(store.getById(oneShotFailedFresh.id));
        assert.ok(store.getById(explicitFailedOld.id));

        // Custom 1-day retention sweeps the 29d-old freshAccepted event
        const customResult = sweepExpiredEvents(store, { retentionDays: 1, now });
        assert.equal(customResult.deletedVisibleCount, 1);
        assert.equal(store.getById(freshAccepted.id), undefined);
        assert.ok(store.getById(explicitFailedOld.id));
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cleans up expired and orphaned attachments only inside stateDir/attachments without following symlinks or touching other hosts', () => {
    const stateDirA = makeStateDir('oai-host-a-');
    const stateDirB = makeStateDir('oai-host-b-');
    try {
      const attachDirA = path.join(stateDirA, 'attachments');
      const attachDirB = path.join(stateDirB, 'attachments');
      fs.mkdirSync(attachDirA, { mode: 0o700 });
      fs.mkdirSync(attachDirB, { mode: 0o700 });

      const expiredFileA = path.join(attachDirA, 'expired.png');
      const sharedFileA = path.join(attachDirA, 'shared.png');
      const orphanFileA = path.join(attachDirA, 'orphan.tmp');
      const otherHostFileB = path.join(attachDirB, 'host-b-secret.png');
      const symlinkInA = path.join(attachDirA, 'escape-link.png');

      fs.writeFileSync(expiredFileA, 'expired');
      fs.writeFileSync(sharedFileA, 'shared');
      fs.writeFileSync(orphanFileA, 'orphan');
      fs.writeFileSync(otherHostFileB, 'host-b-data');
      fs.symlinkSync(otherHostFileB, symlinkInA);

      const now = new Date('2026-06-30T12:00:00.000Z');
      const old10d = new Date(now.getTime() - 10 * 86_400_000).toISOString();
      const fresh2d = new Date(now.getTime() - 2 * 86_400_000).toISOString();

      const storeA = new EventStore(stateDirA);
      try {
        const expEvt = storeA.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'exp',
          source: 's',
          severity: 'info',
          title: 'Expired with attachment',
          body: 'b',
          attachments: [
            makeAttachment('a1', 'expired.png'),
            makeAttachment('a2', 'shared.png'),
            // Attempted cross-host storedPath must never affect stateDirB
            makeAttachment('a3', otherHostFileB),
          ],
          createdAt: old10d,
        }).event;
        storeA.markAccepted(expEvt.id, old10d);

        const keptEvt = storeA.createEvent({
          ownerId: 'c1',
          idempotencyKey: 'kept',
          source: 's',
          severity: 'info',
          title: 'Retained with shared attachment',
          body: 'b',
          attachments: [makeAttachment('a2-kept', 'shared.png')],
          createdAt: fresh2d,
        }).event;
        storeA.markAccepted(keptEvt.id, fresh2d);

        const manager = new RetentionManager(storeA, {
          retentionDays: 7,
          intervalMs: 60_000,
        });
        try {
          manager.start();
          assert.equal(manager.isRunning(), true);
          const sweep = manager.sweepNow(now);

          assert.equal(sweep.deletedVisibleCount, 1);
          assert.equal(sweep.deletedAttachmentFiles, 2); // expired.png + orphan.tmp
          assert.equal(sweep.skippedSymlinks, 1); // escape-link.png

          assert.equal(fs.existsSync(expiredFileA), false);
          assert.equal(fs.existsSync(orphanFileA), false);
          assert.equal(fs.existsSync(sharedFileA), true);
          assert.equal(fs.existsSync(otherHostFileB), true);
          assert.equal(fs.readFileSync(otherHostFileB, 'utf8'), 'host-b-data');
        } finally {
          manager.dispose();
          assert.equal(manager.isRunning(), false);
        }
      } finally {
        storeA.close();
      }
    } finally {
      fs.rmSync(stateDirA, { recursive: true, force: true });
      fs.rmSync(stateDirB, { recursive: true, force: true });
    }
  });
});
