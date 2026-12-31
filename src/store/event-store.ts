import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_TAGS, assertSecureDirectory } from '../config/loader.ts';
import { SEVERITY_VALUES, type ClickBehavior, type Severity } from '../config/types.ts';
import {
  CONVERSATION_STATUS_VALUES,
  EventStoreError,
  STORE_SCHEMA_VERSION,
  type AdmitEventOptions,
  type AdmitEventResult,
  type AttachmentMetadata,
  type ConversationSessionState,
  type ConversationStatus,
  type ConversationTarget,
  type CreateEventInput,
  type CreateEventResult,
  type EventStatus,
  type EventStoreOptions,
  type FailedBacklogCounts,
  type InboxCounts,
  type InboxCursor,
  type InboxFilters,
  type InboxListItem,
  type InboxListQuery,
  type InboxListResult,
  type InboxStats,
  type StoredEvent,
  type UpdateConversationSessionInput,
} from './types.ts';

type PreparedStatement = ReturnType<DatabaseSync['prepare']>;

const MAX_CACHED_DYNAMIC_STATEMENTS = 64;
const DEFAULT_INBOX_LIMIT = 50;
const MAX_INBOX_LIMIT = 100;
const DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER = 200;
const DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL = 1_000;
const DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER = 50;
const DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL = 200;
const ONE_SHOT_RETENTION_MS = 5 * 60_000;
const SEVERITY_SET = new Set<string>(SEVERITY_VALUES);
const CONVERSATION_STATUS_SET = new Set<string>(CONVERSATION_STATUS_VALUES);
const CASED_TARGET_CHAR = /[\p{Lowercase}\u0307]/u;
const NON_ASCII_CASED_TARGET_CHAR = new RegExp('[\\u0080-\\u{10ffff}]', 'u');

function v1TableSql(tableName: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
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
    )
  `;
}

function v2TableSql(tableName: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${tableName} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      explicit_event_key INTEGER NOT NULL DEFAULT 1 CHECK (explicit_event_key IN (0, 1)),
      source TEXT NOT NULL,
      severity TEXT NOT NULL CHECK (severity IN ('info', 'warning', 'error', 'critical')),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      sensitive INTEGER NOT NULL DEFAULT 0 CHECK (sensitive IN (0, 1)),
      silent INTEGER NOT NULL DEFAULT 0 CHECK (silent IN (0, 1)),
      tags TEXT NOT NULL DEFAULT '[]',
      click_behavior TEXT NOT NULL DEFAULT 'details'
        CHECK (click_behavior IN ('details', 'conversation')),
      attachments TEXT NOT NULL DEFAULT '[]',
      conversation_id TEXT,
      conversation_target TEXT,
      conversation_prompt TEXT,
      custom_prompt INTEGER NOT NULL DEFAULT 0 CHECK (custom_prompt IN (0, 1)),
      created_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('failed', 'accepted', 'opened')),
      accepted_at TEXT,
      opened_at TEXT,
      inbox_unread INTEGER NOT NULL DEFAULT 1 CHECK (inbox_unread IN (0, 1)),
      inbox_version INTEGER NOT NULL DEFAULT 0,
      inbox_at TEXT,
      UNIQUE (owner_id, idempotency_key)
    )
  `;
}

const V2_EVENT_COLUMNS = `
  id, owner_id, idempotency_key, explicit_event_key, source, severity, title, body,
  sensitive, silent, tags, click_behavior, attachments, conversation_id,
  conversation_target, conversation_prompt, custom_prompt, created_at,
  status, accepted_at, opened_at, inbox_unread, inbox_version, inbox_at
`;

const V2_INDEXES_SQL = `
  CREATE INDEX IF NOT EXISTS events_owner_id_id
    ON events (owner_id, id);
  CREATE INDEX IF NOT EXISTS events_inbox_order
    ON events (inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened');
  CREATE INDEX IF NOT EXISTS events_inbox_source_order
    ON events (source, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened');
  CREATE INDEX IF NOT EXISTS events_inbox_severity_order
    ON events (severity, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened');
  CREATE INDEX IF NOT EXISTS events_inbox_unread_order
    ON events (inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened') AND inbox_unread = 1;
  CREATE INDEX IF NOT EXISTS events_inbox_unread_source_order
    ON events (source, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened') AND inbox_unread = 1;
  CREATE INDEX IF NOT EXISTS events_inbox_unread_severity_order
    ON events (severity, inbox_at DESC, id DESC)
    WHERE status IN ('accepted', 'opened') AND inbox_unread = 1;
  CREATE INDEX IF NOT EXISTS events_failed_counts
    ON events (explicit_event_key, owner_id, created_at)
    WHERE status = 'failed';
  CREATE INDEX IF NOT EXISTS events_accepted_at
    ON events (accepted_at)
    WHERE accepted_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS events_oneshot_opened_at
    ON events (opened_at)
    WHERE explicit_event_key = 0 AND accepted_at IS NULL AND status = 'opened';
  CREATE INDEX IF NOT EXISTS events_with_attachments
    ON events (id)
    WHERE attachments != '[]';
`;

function toUtcIso(value: string | Date | undefined, fieldName: string): string {
  if (value === undefined) {
    return new Date().toISOString();
  }
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new EventStoreError('STORE_INVALID_VALUE', `${fieldName} must be a valid timestamp`);
  }
  return parsed.toISOString();
}

function assertNonEmptyString(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new EventStoreError('STORE_INVALID_VALUE', `${fieldName} must be a non-empty string`);
  }
  return value;
}

function normalizeSeverity(raw: unknown): Severity {
  return typeof raw === 'string' && SEVERITY_SET.has(raw) ? (raw as Severity) : 'info';
}

function normalizeClickBehavior(raw: unknown): ClickBehavior {
  return raw === 'conversation' ? 'conversation' : 'details';
}

function parseStoredTags(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw === '[]') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const tags: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.length > 0) {
        tags.push(item);
        if (tags.length >= MAX_TAGS) break;
      }
    }
    return tags;
  } catch {
    return [];
  }
}

function parseStoredAttachments(raw: unknown): AttachmentMetadata[] {
  if (typeof raw !== 'string' || raw === '[]') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as AttachmentMetadata[]) : [];
  } catch {
    return [];
  }
}

function parseStoredConversationTarget(raw: unknown): ConversationTarget | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as ConversationTarget;
    }
    return null;
  } catch {
    return null;
  }
}

function hasNonAsciiCasedTarget(needle: string): boolean {
  if (!NON_ASCII_CASED_TARGET_CHAR.test(needle)) return false;
  for (const ch of needle) {
    if (ch.charCodeAt(0) >= 0x80 && CASED_TARGET_CHAR.test(ch)) {
      return true;
    }
  }
  return false;
}

function buildInboxPredicate(filters: InboxFilters): {
  conditions: string[];
  params: Array<string | number>;
} {
  const conditions = ["status IN ('accepted', 'opened')"];
  const params: Array<string | number> = [];

  if (filters.filter === 'unread') {
    conditions.push('inbox_unread = 1');
  }
  if (filters.severity !== undefined) {
    conditions.push('severity = ?');
    params.push(filters.severity);
  }
  if (filters.source !== undefined) {
    conditions.push('source = ?');
    params.push(filters.source);
  }
  if (filters.ownerId !== undefined) {
    conditions.push('owner_id = ?');
    params.push(filters.ownerId);
  }
  if (filters.asOfInboxAt !== undefined) {
    const cutoff = toUtcIso(filters.asOfInboxAt, 'asOfInboxAt');
    conditions.push('COALESCE(inbox_at, accepted_at, opened_at, created_at) <= ?');
    params.push(cutoff);
  }
  if (filters.query !== undefined) {
    const needle = filters.query.toLowerCase();
    if (needle.length > 0) {
      const pattern = `%${needle.replace(/[!%_]/g, '!$&')}%`;
      if (!hasNonAsciiCasedTarget(needle)) {
        if (!needle.includes('k') && !needle.endsWith('i')) {
          conditions.push(
            "(title LIKE ? ESCAPE '!' OR (sensitive = 0 AND body LIKE ? ESCAPE '!'))",
          );
          params.push(pattern, pattern);
        } else {
          conditions.push(
            "(title LIKE ? ESCAPE '!' OR (sensitive = 0 AND body LIKE ? ESCAPE '!')"
            + " OR ((instr(title, 'K') > 0 OR instr(title, 'İ') > 0) AND inbox_lower(title) LIKE ? ESCAPE '!')"
            + " OR (sensitive = 0 AND (instr(body, 'K') > 0 OR instr(body, 'İ') > 0) AND inbox_lower(body) LIKE ? ESCAPE '!'))",
          );
          params.push(pattern, pattern, pattern, pattern);
        }
      } else {
        conditions.push(
          "((octet_length(title) != length(title) AND inbox_lower(title) LIKE ? ESCAPE '!')"
          + " OR (sensitive = 0 AND octet_length(body) != length(body) AND inbox_lower(body) LIKE ? ESCAPE '!'))",
        );
        params.push(pattern, pattern);
      }
    }
  }

  return { conditions, params };
}

function assertSafeDbFile(filePath: string, label: string): void {
  if (!existsSync(filePath)) return;
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink()) {
    throw new EventStoreError('STORE_SYMLINK_REJECTED', `${label} must not be a symlink`);
  }
  if (!stat.isFile()) {
    throw new EventStoreError('STORE_INVALID_PATH', `${label} must be a regular file`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new EventStoreError('STORE_INSECURE_PERMISSIONS', `${label} must be owned by current user`);
  }
}

/**
 * Host-isolated SQLite event store backed by Node's built-in `node:sqlite`.
 */
export class EventStore {
  readonly stateDir: string;
  readonly dbPath: string;
  private readonly database: DatabaseSync;
  private readonly options: EventStoreOptions;
  private readonly dynamicStatements = new Map<string, PreparedStatement>();
  private closed = false;

  private readonly insertEventStmt: PreparedStatement;
  private readonly getByIdStmt: PreparedStatement;
  private readonly getByOwnerAndKeyStmt: PreparedStatement;
  private readonly markAcceptedStmt: PreparedStatement;
  private readonly markOpenedVersionedStmt: PreparedStatement;
  private readonly markOpenedUnversionedStmt: PreparedStatement;
  private readonly setInboxUnreadStmt: PreparedStatement;
  private readonly setInboxUnreadVersionedStmt: PreparedStatement;
  private readonly getConversationSessionStmt: PreparedStatement;
  private readonly upsertConversationSessionStmt: PreparedStatement;
  private readonly setEventConversationIdStmt: PreparedStatement;
  private readonly distinctSourcesStmt: PreparedStatement;
  private readonly inboxCountsStmt: PreparedStatement;
  private readonly inboxStatsStmt: PreparedStatement;
  private readonly attachmentRowsStmt: PreparedStatement;
  private readonly purgeExpiredStmt: PreparedStatement;
  private readonly purgeFailedOneShotStmt: PreparedStatement;
  private readonly countCallerFailedStmt: PreparedStatement;
  private readonly countGlobalFailedStmt: PreparedStatement;
  private readonly deleteFailedOneShotStmt: PreparedStatement;

  constructor(stateDir: string, options: EventStoreOptions = {}) {
    assertSecureDirectory(stateDir, 'state');
    this.stateDir = stateDir;
    this.dbPath = path.join(stateDir, 'events.sqlite');
    this.options = options;

    assertSafeDbFile(this.dbPath, 'events.sqlite');
    assertSafeDbFile(`${this.dbPath}-wal`, 'events.sqlite-wal');
    assertSafeDbFile(`${this.dbPath}-shm`, 'events.sqlite-shm');

    this.database = new DatabaseSync(this.dbPath);
    try {
      chmodSync(this.dbPath, 0o600);
      this.database.function('inbox_lower', { deterministic: true }, (value) =>
        typeof value === 'string' ? value.toLowerCase() : '',
      );
      this.database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
      `);
      for (const sidecar of [`${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
        if (existsSync(sidecar) && !lstatSync(sidecar).isSymbolicLink()) {
          chmodSync(sidecar, 0o600);
        }
      }

      this.migrateSchema();
      this.ensureConversationSessionsTable();

      this.insertEventStmt = this.database.prepare(`
        INSERT INTO events (
          id, owner_id, idempotency_key, explicit_event_key, source, severity, title, body,
          sensitive, silent, tags, click_behavior, attachments, conversation_id,
          conversation_target, conversation_prompt, custom_prompt, created_at,
          status, accepted_at, opened_at, inbox_unread, inbox_version, inbox_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', NULL, NULL, 1, 0, NULL)
        ON CONFLICT (owner_id, idempotency_key) DO NOTHING
        RETURNING *
      `);
      this.getByIdStmt = this.database.prepare('SELECT * FROM events WHERE id = ?');
      this.getByOwnerAndKeyStmt = this.database.prepare(
        'SELECT * FROM events WHERE owner_id = ? AND idempotency_key = ?',
      );
      this.markAcceptedStmt = this.database.prepare(`
        UPDATE events
        SET accepted_at = COALESCE(accepted_at, ?),
            inbox_at = COALESCE(inbox_at, ?),
            status = CASE WHEN status = 'failed' THEN 'accepted' ELSE status END
        WHERE id = ?
        RETURNING *
      `);
      this.markOpenedVersionedStmt = this.database.prepare(`
        UPDATE events
        SET status = 'opened',
            opened_at = COALESCE(opened_at, ?),
            inbox_at = COALESCE(inbox_at, ?),
            inbox_unread = CASE WHEN inbox_version = ? THEN 0 ELSE inbox_unread END,
            inbox_version = CASE WHEN inbox_version = ? AND inbox_unread = 1 THEN inbox_version + 1 ELSE inbox_version END
        WHERE id = ?
        RETURNING *
      `);
      this.markOpenedUnversionedStmt = this.database.prepare(`
        UPDATE events
        SET status = 'opened',
            opened_at = COALESCE(opened_at, ?),
            inbox_at = COALESCE(inbox_at, ?),
            inbox_unread = 0,
            inbox_version = CASE WHEN inbox_unread = 1 THEN inbox_version + 1 ELSE inbox_version END
        WHERE id = ?
        RETURNING *
      `);
      this.setInboxUnreadStmt = this.database.prepare(`
        UPDATE events
        SET inbox_unread = ?,
            inbox_version = inbox_version + 1
        WHERE id = ? AND status IN ('accepted', 'opened')
        RETURNING *
      `);
      this.setInboxUnreadVersionedStmt = this.database.prepare(`
        UPDATE events
        SET inbox_unread = ?,
            inbox_version = inbox_version + 1
        WHERE id = ? AND status IN ('accepted', 'opened') AND inbox_version = ?
        RETURNING *
      `);
      this.getConversationSessionStmt = this.database.prepare(`
        SELECT event_id, conversation_id, active_terminal_id, conversation_status, updated_at
        FROM conversation_sessions
        WHERE event_id = ?
      `);
      this.upsertConversationSessionStmt = this.database.prepare(`
        INSERT INTO conversation_sessions (
          event_id, conversation_id, active_terminal_id, conversation_status, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (event_id) DO UPDATE SET
          conversation_id = excluded.conversation_id,
          active_terminal_id = excluded.active_terminal_id,
          conversation_status = excluded.conversation_status,
          updated_at = excluded.updated_at
        RETURNING event_id, conversation_id, active_terminal_id, conversation_status, updated_at
      `);
      this.setEventConversationIdStmt = this.database.prepare(`
        UPDATE events
        SET conversation_id = ?
        WHERE id = ?
      `);
      this.distinctSourcesStmt = this.database.prepare(`
        SELECT DISTINCT source
        FROM events
        WHERE status IN ('accepted', 'opened')
        ORDER BY source ASC
      `);
      this.inboxCountsStmt = this.database.prepare(`
        SELECT
          (SELECT COUNT(*) FROM events WHERE status IN ('accepted', 'opened') AND inbox_unread = 1) AS unread_count,
          EXISTS (
            SELECT 1 FROM events
            WHERE status IN ('accepted', 'opened') AND inbox_unread = 1 AND severity = 'critical'
          ) AS has_critical
      `);
      this.inboxStatsStmt = this.database.prepare(`
        SELECT
          COUNT(*) AS total_count,
          COALESCE(SUM(CASE WHEN inbox_unread = 1 THEN 1 ELSE 0 END), 0) AS unread_count,
          COALESCE(SUM(CASE WHEN inbox_unread = 1 AND severity = 'info' THEN 1 ELSE 0 END), 0) AS unread_info,
          COALESCE(SUM(CASE WHEN inbox_unread = 1 AND severity = 'warning' THEN 1 ELSE 0 END), 0) AS unread_warning,
          COALESCE(SUM(CASE WHEN inbox_unread = 1 AND severity = 'error' THEN 1 ELSE 0 END), 0) AS unread_error,
          COALESCE(SUM(CASE WHEN inbox_unread = 1 AND severity = 'critical' THEN 1 ELSE 0 END), 0) AS unread_critical
        FROM events
        WHERE status IN ('accepted', 'opened')
      `);
      this.attachmentRowsStmt = this.database.prepare(
        "SELECT attachments FROM events WHERE attachments != '[]'",
      );
      this.purgeExpiredStmt = this.database.prepare(`
        DELETE FROM events
        WHERE (status IN ('accepted', 'opened') AND accepted_at IS NOT NULL AND accepted_at < ?)
           OR (explicit_event_key = 0 AND status = 'opened' AND accepted_at IS NULL AND opened_at IS NOT NULL AND opened_at < ?)
      `);
      this.purgeFailedOneShotStmt = this.database.prepare(`
        DELETE FROM events
        WHERE explicit_event_key = 0 AND status = 'failed'
          AND accepted_at IS NULL AND opened_at IS NULL AND created_at < ?
      `);
      this.countCallerFailedStmt = this.database.prepare(`
        SELECT COUNT(*) AS cnt
        FROM events
        WHERE status = 'failed' AND explicit_event_key = ? AND owner_id = ?
      `);
      this.countGlobalFailedStmt = this.database.prepare(`
        SELECT COUNT(*) AS cnt
        FROM events
        WHERE status = 'failed' AND explicit_event_key = ?
      `);
      this.deleteFailedOneShotStmt = this.database.prepare(`
        DELETE FROM events
        WHERE id = ? AND explicit_event_key = 0 AND status = 'failed'
          AND accepted_at IS NULL AND opened_at IS NULL
      `);
    } catch (error) {
      this.closed = true;
      this.database.close();
      throw error;
    }
  }

  getSchemaVersion(): number {
    this.assertOpen();
    const row = this.database.prepare('PRAGMA user_version').get() as
      | { user_version: number }
      | undefined;
    return Number(row?.user_version ?? 0);
  }

  /**
   * Persist an initial `'failed'` event row before host delivery, or return the existing
   * event when `(ownerId, idempotencyKey)` already exists.
   */
  createEvent(input: CreateEventInput): CreateEventResult {
    this.assertOpen();
    const prepared = this.prepareEventInsert(input);
    const inserted = this.insertPreparedEvent(prepared);

    if (inserted) {
      return { created: true, event: inserted };
    }

    const existing = this.getByOwnerAndKey(prepared.ownerId, prepared.idempotencyKey);
    if (!existing) {
      throw new Error('Failed to load existing event after idempotency conflict');
    }
    return { created: false, event: existing };
  }

  /**
   * Atomically look up an existing explicit-key event or enforce failed-event backlog
   * admission caps before inserting a new `'failed'` event row.
   */
  admitEvent(input: CreateEventInput, options: AdmitEventOptions = {}): AdmitEventResult {
    this.assertOpen();
    const prepared = this.prepareEventInsert(input);
    const isExplicit = prepared.explicitEventKey === 1;
    const callerCap = isExplicit
      ? (options.maxExplicitFailedPerCaller ?? DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER)
      : (options.maxOneShotFailedPerCaller ?? DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER);
    const globalCap = isExplicit
      ? (options.maxExplicitFailedGlobal ?? DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL)
      : (options.maxOneShotFailedGlobal ?? DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL);
    const oneShotCutoffIso =
      options.oneShotCutoffIso !== undefined
        ? toUtcIso(options.oneShotCutoffIso, 'oneShotCutoffIso')
        : new Date(Date.parse(prepared.createdAt) - ONE_SHOT_RETENTION_MS).toISOString();
    const excluded =
      options.inFlightEventIds && options.inFlightEventIds.size > 0
        ? [...options.inFlightEventIds]
        : [];

    this.database.exec('BEGIN IMMEDIATE');
    try {
      if (isExplicit) {
        const existingRow = this.getByOwnerAndKeyStmt.get(
          prepared.ownerId,
          prepared.idempotencyKey,
        ) as Record<string, unknown> | undefined;
        if (existingRow) {
          this.database.exec('COMMIT');
          return { status: 'existing', event: this.toEvent(existingRow) };
        }
      }

      let callerCount = this.countCallerFailed(prepared.explicitEventKey, prepared.ownerId);
      let globalCount = this.countGlobalFailed(prepared.explicitEventKey);

      if (!isExplicit && (callerCount >= callerCap || globalCount >= globalCap)) {
        const reclaimed = this.deleteExpiredFailedOneShotInTxn(oneShotCutoffIso, excluded);
        if (reclaimed > 0) {
          callerCount = this.countCallerFailed(0, prepared.ownerId);
          globalCount = this.countGlobalFailed(0);
        }
      }

      if (callerCount >= callerCap || globalCount >= globalCap) {
        this.database.exec('COMMIT');
        return {
          status: 'capacity_reached',
          scope: isExplicit ? 'explicit' : 'one_shot',
        };
      }

      const inserted = this.insertPreparedEvent(prepared);
      if (inserted) {
        this.database.exec('COMMIT');
        return { status: 'created', event: inserted };
      }

      const existing = this.getByOwnerAndKey(prepared.ownerId, prepared.idempotencyKey);
      this.database.exec('COMMIT');
      if (!existing) {
        throw new Error('Failed to load existing event after idempotency conflict');
      }
      return { status: 'existing', event: existing };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Immediately remove an unaccepted one-shot `'failed'` row (for example when definitively
   * rate-limited) so it does not occupy failed backlog capacity.
   */
  deleteFailedOneShot(id: string): boolean {
    this.assertOpen();
    return Number(this.deleteFailedOneShotStmt.run(id).changes) > 0;
  }

  getFailedBacklogCounts(ownerId?: string): FailedBacklogCounts {
    this.assertOpen();
    const explicitGlobal = this.countGlobalFailed(1);
    const oneShotGlobal = this.countGlobalFailed(0);
    if (ownerId === undefined) {
      return { explicitGlobal, oneShotGlobal };
    }
    return {
      explicitGlobal,
      oneShotGlobal,
      explicitCaller: this.countCallerFailed(1, ownerId),
      oneShotCaller: this.countCallerFailed(0, ownerId),
    };
  }

  markAccepted(id: string, acceptedAt?: string | Date): StoredEvent | undefined {
    this.assertOpen();
    const ts = toUtcIso(acceptedAt, 'acceptedAt');
    const row = this.markAcceptedStmt.get(ts, ts, id) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  markOpened(
    id: string,
    openedAt?: string | Date,
    expectedInboxVersion?: number,
  ): StoredEvent | undefined {
    this.assertOpen();
    const ts = toUtcIso(openedAt, 'openedAt');
    const row = (
      expectedInboxVersion !== undefined
        ? this.markOpenedVersionedStmt.get(ts, ts, expectedInboxVersion, expectedInboxVersion, id)
        : this.markOpenedUnversionedStmt.get(ts, ts, id)
    ) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  /**
   * Toggle inbox read state without altering delivery `status`, `acceptedAt`, `openedAt`,
   * or retention-relevant `inboxAt` / `createdAt`.
   */
  setInboxUnread(
    id: string,
    unread: boolean,
    expectedInboxVersion?: number,
  ): StoredEvent | undefined {
    this.assertOpen();
    const unreadFlag = unread ? 1 : 0;
    const row = (
      expectedInboxVersion !== undefined
        ? this.setInboxUnreadVersionedStmt.get(unreadFlag, id, expectedInboxVersion)
        : this.setInboxUnreadStmt.get(unreadFlag, id)
    ) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  associateConversation(id: string, conversationId: string): StoredEvent | undefined {
    this.assertOpen();
    const convId = assertNonEmptyString(conversationId, 'conversationId');
    const updated = this.updateConversationSession(id, {
      conversationId: convId,
      status: 'active',
    });
    if (!updated) return undefined;
    return this.getById(id);
  }

  /**
   * Returns persistent session identity, ephemeral active terminal ID, and
   * conversation launch status for `eventId`.
   */
  getConversationSession(eventId: string): ConversationSessionState | undefined {
    this.assertOpen();
    const eventRow = this.getByIdStmt.get(eventId) as Record<string, unknown> | undefined;
    if (!eventRow) return undefined;
    const sessionRow = this.getConversationSessionStmt.get(eventId) as
      | Record<string, unknown>
      | undefined;
    const eventConvId = (eventRow.conversation_id as string | null) ?? null;
    if (!sessionRow) {
      return {
        eventId,
        conversationId: eventConvId,
        activeTerminalId: null,
        status: eventConvId !== null ? 'resumable' : 'none',
        updatedAt: (eventRow.created_at as string) ?? new Date().toISOString(),
      };
    }
    return this.toConversationSession(sessionRow, eventConvId);
  }

  /**
   * Atomically updates persistent `conversation_id`, ephemeral `active_terminal_id`,
   * and `conversation_status` for an event. Refuses to overwrite an existing
   * different `conversation_id` unless `allowReplaceConversationId` is `true`.
   */
  updateConversationSession(
    eventId: string,
    input: UpdateConversationSessionInput,
  ): ConversationSessionState | undefined {
    this.assertOpen();
    if (!CONVERSATION_STATUS_SET.has(input.status)) {
      throw new EventStoreError(
        'STORE_INVALID_VALUE',
        `Invalid conversation status "${String(input.status)}"`,
      );
    }
    const updatedAt = toUtcIso(input.updatedAt, 'updatedAt');

    this.database.exec('BEGIN IMMEDIATE');
    try {
      const eventRow = this.getByIdStmt.get(eventId) as Record<string, unknown> | undefined;
      if (!eventRow) {
        this.database.exec('COMMIT');
        return undefined;
      }

      const existingSession = this.getConversationSessionStmt.get(eventId) as
        | Record<string, unknown>
        | undefined;
      const existingConvId =
        (eventRow.conversation_id as string | null) ??
        ((existingSession?.conversation_id as string | null) ?? null);
      const existingTerminalId =
        (existingSession?.active_terminal_id as string | null) ?? null;

      let nextConvId: string | null = existingConvId;
      if (input.conversationId !== undefined) {
        if (input.conversationId === null) {
          if (existingConvId !== null && input.allowReplaceConversationId !== true) {
            throw new EventStoreError(
              'STORE_CONVERSATION_CONFLICT',
              'Cannot clear existing associated conversation without explicit replacement',
            );
          }
          nextConvId = null;
        } else {
          const requestedConvId = assertNonEmptyString(input.conversationId, 'conversationId');
          if (
            existingConvId !== null &&
            existingConvId !== requestedConvId &&
            input.allowReplaceConversationId !== true
          ) {
            throw new EventStoreError(
              'STORE_CONVERSATION_CONFLICT',
              'Event already has a different associated conversation',
            );
          }
          nextConvId = requestedConvId;
        }
      }

      let nextTerminalId: string | null = existingTerminalId;
      if (input.activeTerminalId !== undefined) {
        nextTerminalId =
          input.activeTerminalId === null
            ? null
            : assertNonEmptyString(input.activeTerminalId, 'activeTerminalId');
      }

      if (nextConvId !== ((eventRow.conversation_id as string | null) ?? null)) {
        this.setEventConversationIdStmt.run(nextConvId, eventId);
      }

      const savedRow = this.upsertConversationSessionStmt.get(
        eventId,
        nextConvId,
        nextTerminalId,
        input.status,
        updatedAt,
      ) as Record<string, unknown>;

      this.database.exec('COMMIT');
      return this.toConversationSession(savedRow, nextConvId);
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  getById(id: string): StoredEvent | undefined {
    this.assertOpen();
    const row = this.getByIdStmt.get(id) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  getByOwnerAndKey(ownerId: string, idempotencyKey: string): StoredEvent | undefined {
    this.assertOpen();
    const row = this.getByOwnerAndKeyStmt.get(ownerId, idempotencyKey) as
      | Record<string, unknown>
      | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  listVisibleInbox(query: InboxListQuery = {}): InboxListResult {
    this.assertOpen();
    const rawLimit = query.limit ?? DEFAULT_INBOX_LIMIT;
    const limit = Math.max(1, Math.min(MAX_INBOX_LIMIT, Math.trunc(rawLimit)));
    const { conditions, params } = buildInboxPredicate(query);

    if (query.cursor) {
      conditions.push('(COALESCE(inbox_at, accepted_at, opened_at, created_at), id) < (?, ?)');
      params.push(query.cursor.inboxAt, query.cursor.id);
    }
    params.push(limit + 1);

    const rows = this.statement(`
      SELECT
        id,
        owner_id,
        source,
        title,
        CASE WHEN sensitive = 0 THEN substr(body, 1, 160) ELSE '' END AS body_preview,
        severity,
        created_at,
        accepted_at,
        opened_at,
        COALESCE(inbox_at, accepted_at, opened_at, created_at) AS inbox_at,
        status,
        inbox_unread,
        inbox_version,
        sensitive,
        silent,
        tags,
        click_behavior,
        conversation_id,
        CASE
          WHEN attachments = '[]' THEN 0
          WHEN json_valid(attachments) THEN json_array_length(attachments)
          ELSE 0
        END AS attachment_count
      FROM events
      WHERE ${conditions.join(' AND ')}
      ORDER BY COALESCE(inbox_at, accepted_at, opened_at, created_at) DESC, id DESC
      LIMIT ?
    `).all(...params) as Array<Record<string, unknown>>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const items: InboxListItem[] = pageRows.map((row) => ({
      id: row.id as string,
      ownerId: row.owner_id as string,
      source: row.source as string,
      title: row.title as string,
      bodyPreview: (row.body_preview as string) ?? '',
      severity: normalizeSeverity(row.severity),
      createdAt: row.created_at as string,
      acceptedAt: (row.accepted_at as string | null) ?? null,
      openedAt: (row.opened_at as string | null) ?? null,
      inboxAt: row.inbox_at as string,
      status: row.status as 'accepted' | 'opened',
      inboxUnread: row.inbox_unread === 1,
      inboxVersion: Number(row.inbox_version ?? 0),
      sensitive: row.sensitive === 1,
      silent: row.silent === 1,
      tags: parseStoredTags(row.tags),
      clickBehavior: normalizeClickBehavior(row.click_behavior),
      conversationId: (row.conversation_id as string | null) ?? null,
      attachmentCount: Number(row.attachment_count ?? 0),
    }));

    const last = items.at(-1);
    const sources = query.includeSources
      ? (this.distinctSourcesStmt.all() as Array<{ source: string }>).map((row) => row.source)
      : undefined;

    return {
      items,
      nextCursor: hasMore && last ? { inboxAt: last.inboxAt, id: last.id } : null,
      ...(sources !== undefined ? { sources } : {}),
    };
  }

  getInboxCounts(): InboxCounts {
    this.assertOpen();
    const row = this.inboxCountsStmt.get() as
      | { unread_count: number; has_critical: number }
      | undefined;
    return {
      unreadCount: Number(row?.unread_count ?? 0),
      hasCriticalUnread: Number(row?.has_critical ?? 0) > 0,
    };
  }

  getInboxStats(): InboxStats {
    this.assertOpen();
    const row = this.inboxStatsStmt.get() as
      | {
          total_count: number;
          unread_count: number;
          unread_info: number;
          unread_warning: number;
          unread_error: number;
          unread_critical: number;
        }
      | undefined;
    const sources = (this.distinctSourcesStmt.all() as Array<{ source: string }>).map(
      (entry) => entry.source,
    );
    const criticalUnread = Number(row?.unread_critical ?? 0);
    return {
      totalCount: Number(row?.total_count ?? 0),
      unreadCount: Number(row?.unread_count ?? 0),
      unreadBySeverity: {
        info: Number(row?.unread_info ?? 0),
        warning: Number(row?.unread_warning ?? 0),
        error: Number(row?.unread_error ?? 0),
        critical: criticalUnread,
      },
      criticalUnread,
      hasCriticalUnread: criticalUnread > 0,
      sources,
    };
  }

  /**
   * Mark all visible unread events matching `filters` as read without altering delivery
   * `status`, `acceptedAt`, `openedAt`, or retention timestamps.
   */
  markAllInboxRead(filters: InboxFilters = {}): StoredEvent[] {
    this.assertOpen();
    const { conditions, params } = buildInboxPredicate({
      ...filters,
      filter: 'unread',
    });
    const rows = this.statement(`
      UPDATE events
      SET inbox_unread = 0,
          inbox_version = inbox_version + 1
      WHERE ${conditions.join(' AND ')}
      RETURNING *
    `).all(...params) as Array<Record<string, unknown>>;
    return rows.map((row) => this.toEvent(row));
  }

  /**
   * Purge expired accepted/opened events and unaccepted one-shot failed rows atomically.
   * Preserves explicit-key `'failed'` rows and any event IDs in `inFlightEventIds`.
   */
  purgeExpiredEvents(
    cutoffIso: string,
    oneShotCutoffIso: string,
    inFlightEventIds?: ReadonlySet<string>,
  ): { readonly deletedVisibleCount: number; readonly deletedOneShotFailedCount: number } {
    this.assertOpen();
    const excluded = inFlightEventIds && inFlightEventIds.size > 0 ? [...inFlightEventIds] : [];

    this.database.exec('BEGIN IMMEDIATE');
    try {
      let deletedVisibleCount = 0;
      let deletedOneShotFailedCount = 0;

      if (excluded.length === 0) {
        deletedVisibleCount = Number(this.purgeExpiredStmt.run(cutoffIso, cutoffIso).changes);
      } else {
        const placeholders = excluded.map(() => '?').join(', ');
        const expiredStmt = this.database.prepare(`
          DELETE FROM events
          WHERE (
            (status IN ('accepted', 'opened') AND accepted_at IS NOT NULL AND accepted_at < ?)
            OR (explicit_event_key = 0 AND status = 'opened' AND accepted_at IS NULL AND opened_at IS NOT NULL AND opened_at < ?)
          )
            AND id NOT IN (${placeholders})
        `);
        deletedVisibleCount = Number(expiredStmt.run(cutoffIso, cutoffIso, ...excluded).changes);
      }
      deletedOneShotFailedCount = this.deleteExpiredFailedOneShotInTxn(oneShotCutoffIso, excluded);

      this.database.exec('COMMIT');
      return { deletedVisibleCount, deletedOneShotFailedCount };
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  /** Collect all attachment metadata objects still referenced by retained rows. */
  listReferencedAttachments(): AttachmentMetadata[] {
    this.assertOpen();
    const rows = this.attachmentRowsStmt.all() as Array<{ attachments: string }>;
    const result: AttachmentMetadata[] = [];
    for (const row of rows) {
      for (const att of parseStoredAttachments(row.attachments)) {
        result.push(att);
      }
    }
    return result;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.dynamicStatements.clear();
    this.database.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new EventStoreError('STORE_CLOSED', 'EventStore is closed');
    }
  }

  private prepareEventInsert(input: CreateEventInput): {
    readonly id: string;
    readonly ownerId: string;
    readonly idempotencyKey: string;
    readonly explicitEventKey: 0 | 1;
    readonly source: string;
    readonly severity: Severity;
    readonly title: string;
    readonly body: string;
    readonly sensitive: 0 | 1;
    readonly silent: 0 | 1;
    readonly tagsJson: string;
    readonly clickBehavior: ClickBehavior;
    readonly attachmentsJson: string;
    readonly conversationId: string | null;
    readonly conversationTargetJson: string | null;
    readonly conversationPrompt: string | null;
    readonly customPrompt: 0 | 1;
    readonly createdAt: string;
  } {
    const ownerId = assertNonEmptyString(input.ownerId, 'ownerId');
    const idempotencyKey = assertNonEmptyString(input.idempotencyKey, 'idempotencyKey');
    const source = assertNonEmptyString(input.source, 'source');
    const title = assertNonEmptyString(input.title, 'title');
    if (typeof input.body !== 'string') {
      throw new EventStoreError('STORE_INVALID_VALUE', 'body must be a string');
    }
    if (!SEVERITY_SET.has(input.severity)) {
      throw new EventStoreError('STORE_INVALID_VALUE', `Invalid severity "${String(input.severity)}"`);
    }

    const clickBehavior = input.clickBehavior ?? 'details';
    if (clickBehavior !== 'details' && clickBehavior !== 'conversation') {
      throw new EventStoreError('STORE_INVALID_VALUE', 'clickBehavior must be "details" or "conversation"');
    }

    const tags = input.tags ? [...input.tags] : [];
    if (tags.length > MAX_TAGS) {
      throw new EventStoreError('STORE_INVALID_VALUE', `tags exceeds maximum of ${MAX_TAGS}`);
    }

    const id = input.id !== undefined ? assertNonEmptyString(input.id, 'id') : randomUUID();

    return {
      id,
      ownerId,
      idempotencyKey,
      explicitEventKey: input.explicitEventKey === false ? 0 : 1,
      source,
      severity: input.severity,
      title,
      body: input.body,
      sensitive: input.sensitive ? 1 : 0,
      silent: input.silent ? 1 : 0,
      tagsJson: JSON.stringify(tags),
      clickBehavior,
      attachmentsJson: JSON.stringify(input.attachments ? [...input.attachments] : []),
      conversationId: input.conversationId ?? null,
      conversationTargetJson: input.conversationTarget ? JSON.stringify(input.conversationTarget) : null,
      conversationPrompt: input.conversationPrompt ?? null,
      customPrompt: input.customPrompt ? 1 : 0,
      createdAt: toUtcIso(input.createdAt, 'createdAt'),
    };
  }

  private insertPreparedEvent(
    prepared: ReturnType<EventStore['prepareEventInsert']>,
  ): StoredEvent | undefined {
    const row = this.insertEventStmt.get(
      prepared.id,
      prepared.ownerId,
      prepared.idempotencyKey,
      prepared.explicitEventKey,
      prepared.source,
      prepared.severity,
      prepared.title,
      prepared.body,
      prepared.sensitive,
      prepared.silent,
      prepared.tagsJson,
      prepared.clickBehavior,
      prepared.attachmentsJson,
      prepared.conversationId,
      prepared.conversationTargetJson,
      prepared.conversationPrompt,
      prepared.customPrompt,
      prepared.createdAt,
    ) as Record<string, unknown> | undefined;
    return row ? this.toEvent(row) : undefined;
  }

  private countCallerFailed(explicitFlag: 0 | 1, ownerId: string): number {
    const row = this.countCallerFailedStmt.get(explicitFlag, ownerId) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private countGlobalFailed(explicitFlag: 0 | 1): number {
    const row = this.countGlobalFailedStmt.get(explicitFlag) as { cnt: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  private deleteExpiredFailedOneShotInTxn(
    oneShotCutoffIso: string,
    excluded: readonly string[],
  ): number {
    if (excluded.length === 0) {
      return Number(this.purgeFailedOneShotStmt.run(oneShotCutoffIso).changes);
    }
    const placeholders = excluded.map(() => '?').join(', ');
    const oneShotStmt = this.database.prepare(`
      DELETE FROM events
      WHERE explicit_event_key = 0 AND status = 'failed'
        AND accepted_at IS NULL AND opened_at IS NULL AND created_at < ?
        AND id NOT IN (${placeholders})
    `);
    return Number(oneShotStmt.run(oneShotCutoffIso, ...excluded).changes);
  }

  private statement(sql: string): PreparedStatement {
    let cached = this.dynamicStatements.get(sql);
    if (cached) return cached;
    cached = this.database.prepare(sql);
    if (this.dynamicStatements.size < MAX_CACHED_DYNAMIC_STATEMENTS) {
      this.dynamicStatements.set(sql, cached);
    }
    return cached;
  }

  private toConversationSession(
    row: Record<string, unknown>,
    fallbackConversationId: string | null,
  ): ConversationSessionState {
    const rawStatus = row.conversation_status;
    const status: ConversationStatus =
      typeof rawStatus === 'string' && CONVERSATION_STATUS_SET.has(rawStatus)
        ? (rawStatus as ConversationStatus)
        : 'none';
    return {
      eventId: row.event_id as string,
      conversationId: (row.conversation_id as string | null) ?? fallbackConversationId,
      activeTerminalId: (row.active_terminal_id as string | null) ?? null,
      status,
      updatedAt: row.updated_at as string,
    };
  }

  private toEvent(row: Record<string, unknown>): StoredEvent {
    const eventId = row.id as string;
    const conversationId = (row.conversation_id as string | null) ?? null;
    const sessionRow = this.getConversationSessionStmt?.get(eventId) as
      | Record<string, unknown>
      | undefined;
    const rawStatus = sessionRow?.conversation_status;
    const conversationStatus: ConversationStatus =
      typeof rawStatus === 'string' && CONVERSATION_STATUS_SET.has(rawStatus)
        ? (rawStatus as ConversationStatus)
        : conversationId !== null
          ? 'resumable'
          : 'none';
    const activeTerminalId = (sessionRow?.active_terminal_id as string | null) ?? null;

    return {
      id: eventId,
      ownerId: row.owner_id as string,
      idempotencyKey: row.idempotency_key as string,
      explicitEventKey: row.explicit_event_key !== 0,
      source: row.source as string,
      severity: normalizeSeverity(row.severity),
      title: row.title as string,
      body: row.body as string,
      sensitive: row.sensitive === 1,
      silent: row.silent === 1,
      tags: parseStoredTags(row.tags),
      clickBehavior: normalizeClickBehavior(row.click_behavior),
      attachments: parseStoredAttachments(row.attachments),
      conversationId,
      conversationStatus,
      activeTerminalId,
      conversationTarget: parseStoredConversationTarget(row.conversation_target),
      conversationPrompt: typeof row.conversation_prompt === 'string' ? row.conversation_prompt : null,
      customPrompt: row.custom_prompt === 1,
      createdAt: row.created_at as string,
      status: row.status as EventStatus,
      acceptedAt: (row.accepted_at as string | null) ?? null,
      openedAt: (row.opened_at as string | null) ?? null,
      inboxUnread: row.inbox_unread !== 0,
      inboxVersion: Number(row.inbox_version ?? 0),
      inboxAt: typeof row.inbox_at === 'string' ? row.inbox_at : null,
    };
  }

  private ensureConversationSessionsTable(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS conversation_sessions (
        event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
        conversation_id TEXT,
        active_terminal_id TEXT,
        conversation_status TEXT NOT NULL DEFAULT 'none'
          CHECK (conversation_status IN ('none', 'launching', 'active', 'resumable', 'uncertain', 'failed')),
        updated_at TEXT NOT NULL
      )
    `);
  }

  private migrateSchema(): void {
    let currentVersion = this.getSchemaVersionUnchecked();
    if (!Number.isInteger(currentVersion) || currentVersion < 0 || currentVersion > STORE_SCHEMA_VERSION) {
      throw new EventStoreError(
        'STORE_UNSUPPORTED_SCHEMA',
        `Unsupported SQLite schema version: ${currentVersion}`,
      );
    }

    if (currentVersion === 0) {
      this.runMigrationTransaction(0, 1, () => {
        const tableRow = this.database
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
          .get() as { name: string } | undefined;
        if (!tableRow) {
          this.database.exec(v1TableSql('events'));
        }
        this.database.exec('PRAGMA user_version = 1');
      });
      currentVersion = 1;
    }

    if (currentVersion === 1) {
      this.runMigrationTransaction(1, 2, () => {
        this.migrateV1ToV2();
        this.database.exec('PRAGMA user_version = 2');
      });
    }
  }

  private getSchemaVersionUnchecked(): number {
    const row = this.database.prepare('PRAGMA user_version').get() as
      | { user_version: number }
      | undefined;
    return Number(row?.user_version ?? 0);
  }

  private runMigrationTransaction(
    fromVersion: number,
    toVersion: number,
    work: () => void,
  ): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.options.onBeforeMigrationCommit?.({ fromVersion, toVersion });
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private migrateV1ToV2(): void {
    const columns = this.database.prepare('PRAGMA table_info(events)').all() as Array<{
      name: string;
    }>;
    const existingCols = new Set(columns.map((col) => col.name));

    const acceptedAtExpr = existingCols.has('accepted_at') ? 'accepted_at' : 'NULL';
    const openedAtExpr = existingCols.has('opened_at') ? 'opened_at' : 'NULL';
    const statusExpr = existingCols.has('status')
      ? `CASE
          WHEN status = 'opened' OR ${openedAtExpr} IS NOT NULL THEN 'opened'
          WHEN status = 'accepted' OR ${acceptedAtExpr} IS NOT NULL THEN 'accepted'
          ELSE 'failed'
        END`
      : `'failed'`;
    const inboxUnreadFallback = `CASE
      WHEN ${existingCols.has('status') ? "status = 'opened' OR " : ''}${openedAtExpr} IS NOT NULL THEN 0
      ELSE 1
    END`;
    const inboxAtFallback = `CASE
      WHEN ${existingCols.has('status') ? "status IN ('accepted', 'opened') OR " : ''}${acceptedAtExpr} IS NOT NULL OR ${openedAtExpr} IS NOT NULL
        THEN COALESCE(${acceptedAtExpr}, ${openedAtExpr}, created_at)
      ELSE NULL
    END`;

    const selectExprs = [
      'id',
      'owner_id',
      'idempotency_key',
      existingCols.has('explicit_event_key') ? 'COALESCE(explicit_event_key, 1)' : '1',
      'source',
      existingCols.has('severity')
        ? "CASE WHEN severity IN ('info', 'warning', 'error', 'critical') THEN severity ELSE 'info' END"
        : "'info'",
      'title',
      existingCols.has('body') ? "COALESCE(body, '')" : "''",
      existingCols.has('sensitive') ? 'COALESCE(sensitive, 0)' : '0',
      existingCols.has('silent') ? 'COALESCE(silent, 0)' : '0',
      existingCols.has('tags') ? "COALESCE(tags, '[]')" : "'[]'",
      existingCols.has('click_behavior')
        ? "CASE WHEN click_behavior = 'conversation' THEN 'conversation' ELSE 'details' END"
        : "'details'",
      existingCols.has('attachments') ? "COALESCE(attachments, '[]')" : "'[]'",
      existingCols.has('conversation_id') ? 'conversation_id' : 'NULL',
      existingCols.has('conversation_target') ? 'conversation_target' : 'NULL',
      existingCols.has('conversation_prompt') ? 'conversation_prompt' : 'NULL',
      existingCols.has('custom_prompt') ? 'COALESCE(custom_prompt, 0)' : '0',
      'created_at',
      statusExpr,
      acceptedAtExpr,
      openedAtExpr,
      existingCols.has('inbox_unread')
        ? `COALESCE(inbox_unread, ${inboxUnreadFallback})`
        : inboxUnreadFallback,
      existingCols.has('inbox_version') ? 'COALESCE(inbox_version, 0)' : '0',
      existingCols.has('inbox_at') ? `COALESCE(inbox_at, ${inboxAtFallback})` : inboxAtFallback,
    ];

    this.database.exec(`
      ${v2TableSql('events_v2')};
      INSERT INTO events_v2 (${V2_EVENT_COLUMNS})
      SELECT ${selectExprs.join(', ')}
      FROM events;
      DROP TABLE events;
      ALTER TABLE events_v2 RENAME TO events;
      ${V2_INDEXES_SQL}
    `);
  }
}
