import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MAX_TAGS, assertSecureDirectory } from "../config/loader.js";
import { SEVERITY_VALUES } from "../config/types.js";
import { CONVERSATION_STATUS_VALUES, EventStoreError, STORE_SCHEMA_VERSION, } from "./types.js";
const MAX_CACHED_DYNAMIC_STATEMENTS = 64;
const DEFAULT_INBOX_LIMIT = 50;
const MAX_INBOX_LIMIT = 100;
const DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER = 200;
const DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL = 1_000;
const DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER = 50;
const DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL = 200;
const ONE_SHOT_RETENTION_MS = 5 * 60_000;
const SEVERITY_SET = new Set(SEVERITY_VALUES);
const CONVERSATION_STATUS_SET = new Set(CONVERSATION_STATUS_VALUES);
const CASED_TARGET_CHAR = /[\p{Lowercase}\u0307]/u;
const NON_ASCII_CASED_TARGET_CHAR = new RegExp('[\\u0080-\\u{10ffff}]', 'u');
function v1TableSql(tableName, ifNotExists = false) {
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
function v2TableSql(tableName, ifNotExists = false) {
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
function toUtcIso(value, fieldName) {
    if (value === undefined) {
        return new Date().toISOString();
    }
    const parsed = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(parsed.getTime())) {
        throw new EventStoreError('STORE_INVALID_VALUE', `${fieldName} must be a valid timestamp`);
    }
    return parsed.toISOString();
}
function assertNonEmptyString(value, fieldName) {
    if (typeof value !== 'string' || value.length === 0) {
        throw new EventStoreError('STORE_INVALID_VALUE', `${fieldName} must be a non-empty string`);
    }
    return value;
}
function normalizeSeverity(raw) {
    return typeof raw === 'string' && SEVERITY_SET.has(raw) ? raw : 'info';
}
function normalizeClickBehavior(raw) {
    return raw === 'conversation' ? 'conversation' : 'details';
}
function parseStoredTags(raw) {
    if (typeof raw !== 'string' || raw === '[]')
        return [];
    try {
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed))
            return [];
        const tags = [];
        for (const item of parsed) {
            if (typeof item === 'string' && item.length > 0) {
                tags.push(item);
                if (tags.length >= MAX_TAGS)
                    break;
            }
        }
        return tags;
    }
    catch {
        return [];
    }
}
function parseStoredAttachments(raw) {
    if (typeof raw !== 'string' || raw === '[]')
        return [];
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
function parseStoredConversationTarget(raw) {
    if (typeof raw !== 'string' || raw.length === 0)
        return null;
    try {
        const parsed = JSON.parse(raw);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
        return null;
    }
    catch {
        return null;
    }
}
function hasNonAsciiCasedTarget(needle) {
    if (!NON_ASCII_CASED_TARGET_CHAR.test(needle))
        return false;
    for (const ch of needle) {
        if (ch.charCodeAt(0) >= 0x80 && CASED_TARGET_CHAR.test(ch)) {
            return true;
        }
    }
    return false;
}
function buildInboxPredicate(filters) {
    const conditions = ["status IN ('accepted', 'opened')"];
    const params = [];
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
                    conditions.push("(title LIKE ? ESCAPE '!' OR (sensitive = 0 AND body LIKE ? ESCAPE '!'))");
                    params.push(pattern, pattern);
                }
                else {
                    conditions.push("(title LIKE ? ESCAPE '!' OR (sensitive = 0 AND body LIKE ? ESCAPE '!')"
                        + " OR ((instr(title, 'K') > 0 OR instr(title, 'İ') > 0) AND inbox_lower(title) LIKE ? ESCAPE '!')"
                        + " OR (sensitive = 0 AND (instr(body, 'K') > 0 OR instr(body, 'İ') > 0) AND inbox_lower(body) LIKE ? ESCAPE '!'))");
                    params.push(pattern, pattern, pattern, pattern);
                }
            }
            else {
                conditions.push("((octet_length(title) != length(title) AND inbox_lower(title) LIKE ? ESCAPE '!')"
                    + " OR (sensitive = 0 AND octet_length(body) != length(body) AND inbox_lower(body) LIKE ? ESCAPE '!'))");
                params.push(pattern, pattern);
            }
        }
    }
    return { conditions, params };
}
function assertSafeDbFile(filePath, label) {
    if (!existsSync(filePath))
        return;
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
    stateDir;
    dbPath;
    database;
    options;
    dynamicStatements = new Map();
    closed = false;
    insertEventStmt;
    getByIdStmt;
    getByOwnerAndKeyStmt;
    markAcceptedStmt;
    markOpenedVersionedStmt;
    markOpenedUnversionedStmt;
    setInboxUnreadStmt;
    setInboxUnreadVersionedStmt;
    getConversationSessionStmt;
    upsertConversationSessionStmt;
    setEventConversationIdStmt;
    distinctSourcesStmt;
    inboxCountsStmt;
    inboxStatsStmt;
    attachmentRowsStmt;
    purgeExpiredStmt;
    purgeFailedOneShotStmt;
    countCallerFailedStmt;
    countGlobalFailedStmt;
    deleteFailedOneShotStmt;
    constructor(stateDir, options = {}) {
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
            this.database.function('inbox_lower', { deterministic: true }, (value) => typeof value === 'string' ? value.toLowerCase() : '');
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
            this.getByOwnerAndKeyStmt = this.database.prepare('SELECT * FROM events WHERE owner_id = ? AND idempotency_key = ?');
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
            this.attachmentRowsStmt = this.database.prepare("SELECT attachments FROM events WHERE attachments != '[]'");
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
        }
        catch (error) {
            this.closed = true;
            this.database.close();
            throw error;
        }
    }
    getSchemaVersion() {
        this.assertOpen();
        const row = this.database.prepare('PRAGMA user_version').get();
        return Number(row?.user_version ?? 0);
    }
    /**
     * Persist an initial `'failed'` event row before host delivery, or return the existing
     * event when `(ownerId, idempotencyKey)` already exists.
     */
    createEvent(input) {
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
    admitEvent(input, options = {}) {
        this.assertOpen();
        const prepared = this.prepareEventInsert(input);
        const isExplicit = prepared.explicitEventKey === 1;
        const callerCap = isExplicit
            ? (options.maxExplicitFailedPerCaller ?? DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER)
            : (options.maxOneShotFailedPerCaller ?? DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER);
        const globalCap = isExplicit
            ? (options.maxExplicitFailedGlobal ?? DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL)
            : (options.maxOneShotFailedGlobal ?? DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL);
        const oneShotCutoffIso = options.oneShotCutoffIso !== undefined
            ? toUtcIso(options.oneShotCutoffIso, 'oneShotCutoffIso')
            : new Date(Date.parse(prepared.createdAt) - ONE_SHOT_RETENTION_MS).toISOString();
        const excluded = options.inFlightEventIds && options.inFlightEventIds.size > 0
            ? [...options.inFlightEventIds]
            : [];
        this.database.exec('BEGIN IMMEDIATE');
        try {
            if (isExplicit) {
                const existingRow = this.getByOwnerAndKeyStmt.get(prepared.ownerId, prepared.idempotencyKey);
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
        }
        catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }
    /**
     * Immediately remove an unaccepted one-shot `'failed'` row (for example when definitively
     * rate-limited) so it does not occupy failed backlog capacity.
     */
    deleteFailedOneShot(id) {
        this.assertOpen();
        return Number(this.deleteFailedOneShotStmt.run(id).changes) > 0;
    }
    getFailedBacklogCounts(ownerId) {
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
    markAccepted(id, acceptedAt) {
        this.assertOpen();
        const ts = toUtcIso(acceptedAt, 'acceptedAt');
        const row = this.markAcceptedStmt.get(ts, ts, id);
        return row ? this.toEvent(row) : undefined;
    }
    markOpened(id, openedAt, expectedInboxVersion) {
        this.assertOpen();
        const ts = toUtcIso(openedAt, 'openedAt');
        const row = (expectedInboxVersion !== undefined
            ? this.markOpenedVersionedStmt.get(ts, ts, expectedInboxVersion, expectedInboxVersion, id)
            : this.markOpenedUnversionedStmt.get(ts, ts, id));
        return row ? this.toEvent(row) : undefined;
    }
    /**
     * Toggle inbox read state without altering delivery `status`, `acceptedAt`, `openedAt`,
     * or retention-relevant `inboxAt` / `createdAt`.
     */
    setInboxUnread(id, unread, expectedInboxVersion) {
        this.assertOpen();
        const unreadFlag = unread ? 1 : 0;
        const row = (expectedInboxVersion !== undefined
            ? this.setInboxUnreadVersionedStmt.get(unreadFlag, id, expectedInboxVersion)
            : this.setInboxUnreadStmt.get(unreadFlag, id));
        return row ? this.toEvent(row) : undefined;
    }
    associateConversation(id, conversationId) {
        this.assertOpen();
        const convId = assertNonEmptyString(conversationId, 'conversationId');
        const updated = this.updateConversationSession(id, {
            conversationId: convId,
            status: 'active',
        });
        if (!updated)
            return undefined;
        return this.getById(id);
    }
    /**
     * Returns persistent session identity, ephemeral active terminal ID, and
     * conversation launch status for `eventId`.
     */
    getConversationSession(eventId) {
        this.assertOpen();
        const eventRow = this.getByIdStmt.get(eventId);
        if (!eventRow)
            return undefined;
        const sessionRow = this.getConversationSessionStmt.get(eventId);
        const eventConvId = eventRow.conversation_id ?? null;
        if (!sessionRow) {
            return {
                eventId,
                conversationId: eventConvId,
                activeTerminalId: null,
                status: eventConvId !== null ? 'resumable' : 'none',
                updatedAt: eventRow.created_at ?? new Date().toISOString(),
            };
        }
        return this.toConversationSession(sessionRow, eventConvId);
    }
    /**
     * Atomically updates persistent `conversation_id`, ephemeral `active_terminal_id`,
     * and `conversation_status` for an event. Refuses to overwrite an existing
     * different `conversation_id` unless `allowReplaceConversationId` is `true`.
     */
    updateConversationSession(eventId, input) {
        this.assertOpen();
        if (!CONVERSATION_STATUS_SET.has(input.status)) {
            throw new EventStoreError('STORE_INVALID_VALUE', `Invalid conversation status "${String(input.status)}"`);
        }
        const updatedAt = toUtcIso(input.updatedAt, 'updatedAt');
        this.database.exec('BEGIN IMMEDIATE');
        try {
            const eventRow = this.getByIdStmt.get(eventId);
            if (!eventRow) {
                this.database.exec('COMMIT');
                return undefined;
            }
            const existingSession = this.getConversationSessionStmt.get(eventId);
            const existingConvId = eventRow.conversation_id ??
                (existingSession?.conversation_id ?? null);
            const existingTerminalId = existingSession?.active_terminal_id ?? null;
            let nextConvId = existingConvId;
            if (input.conversationId !== undefined) {
                if (input.conversationId === null) {
                    if (existingConvId !== null && input.allowReplaceConversationId !== true) {
                        throw new EventStoreError('STORE_CONVERSATION_CONFLICT', 'Cannot clear existing associated conversation without explicit replacement');
                    }
                    nextConvId = null;
                }
                else {
                    const requestedConvId = assertNonEmptyString(input.conversationId, 'conversationId');
                    if (existingConvId !== null &&
                        existingConvId !== requestedConvId &&
                        input.allowReplaceConversationId !== true) {
                        throw new EventStoreError('STORE_CONVERSATION_CONFLICT', 'Event already has a different associated conversation');
                    }
                    nextConvId = requestedConvId;
                }
            }
            let nextTerminalId = existingTerminalId;
            if (input.activeTerminalId !== undefined) {
                nextTerminalId =
                    input.activeTerminalId === null
                        ? null
                        : assertNonEmptyString(input.activeTerminalId, 'activeTerminalId');
            }
            if (nextConvId !== (eventRow.conversation_id ?? null)) {
                this.setEventConversationIdStmt.run(nextConvId, eventId);
            }
            const savedRow = this.upsertConversationSessionStmt.get(eventId, nextConvId, nextTerminalId, input.status, updatedAt);
            this.database.exec('COMMIT');
            return this.toConversationSession(savedRow, nextConvId);
        }
        catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }
    getById(id) {
        this.assertOpen();
        const row = this.getByIdStmt.get(id);
        return row ? this.toEvent(row) : undefined;
    }
    getByOwnerAndKey(ownerId, idempotencyKey) {
        this.assertOpen();
        const row = this.getByOwnerAndKeyStmt.get(ownerId, idempotencyKey);
        return row ? this.toEvent(row) : undefined;
    }
    listVisibleInbox(query = {}) {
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
    `).all(...params);
        const hasMore = rows.length > limit;
        const pageRows = hasMore ? rows.slice(0, limit) : rows;
        const items = pageRows.map((row) => ({
            id: row.id,
            ownerId: row.owner_id,
            source: row.source,
            title: row.title,
            bodyPreview: row.body_preview ?? '',
            severity: normalizeSeverity(row.severity),
            createdAt: row.created_at,
            acceptedAt: row.accepted_at ?? null,
            openedAt: row.opened_at ?? null,
            inboxAt: row.inbox_at,
            status: row.status,
            inboxUnread: row.inbox_unread === 1,
            inboxVersion: Number(row.inbox_version ?? 0),
            sensitive: row.sensitive === 1,
            silent: row.silent === 1,
            tags: parseStoredTags(row.tags),
            clickBehavior: normalizeClickBehavior(row.click_behavior),
            conversationId: row.conversation_id ?? null,
            attachmentCount: Number(row.attachment_count ?? 0),
        }));
        const last = items.at(-1);
        const sources = query.includeSources
            ? this.distinctSourcesStmt.all().map((row) => row.source)
            : undefined;
        return {
            items,
            nextCursor: hasMore && last ? { inboxAt: last.inboxAt, id: last.id } : null,
            ...(sources !== undefined ? { sources } : {}),
        };
    }
    getInboxCounts() {
        this.assertOpen();
        const row = this.inboxCountsStmt.get();
        return {
            unreadCount: Number(row?.unread_count ?? 0),
            hasCriticalUnread: Number(row?.has_critical ?? 0) > 0,
        };
    }
    getInboxStats() {
        this.assertOpen();
        const row = this.inboxStatsStmt.get();
        const sources = this.distinctSourcesStmt.all().map((entry) => entry.source);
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
    markAllInboxRead(filters = {}) {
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
    `).all(...params);
        return rows.map((row) => this.toEvent(row));
    }
    /**
     * Purge expired accepted/opened events and unaccepted one-shot failed rows atomically.
     * Preserves explicit-key `'failed'` rows and any event IDs in `inFlightEventIds`.
     */
    purgeExpiredEvents(cutoffIso, oneShotCutoffIso, inFlightEventIds) {
        this.assertOpen();
        const excluded = inFlightEventIds && inFlightEventIds.size > 0 ? [...inFlightEventIds] : [];
        this.database.exec('BEGIN IMMEDIATE');
        try {
            let deletedVisibleCount = 0;
            let deletedOneShotFailedCount = 0;
            if (excluded.length === 0) {
                deletedVisibleCount = Number(this.purgeExpiredStmt.run(cutoffIso, cutoffIso).changes);
            }
            else {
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
        }
        catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }
    /** Collect all attachment metadata objects still referenced by retained rows. */
    listReferencedAttachments() {
        this.assertOpen();
        const rows = this.attachmentRowsStmt.all();
        const result = [];
        for (const row of rows) {
            for (const att of parseStoredAttachments(row.attachments)) {
                result.push(att);
            }
        }
        return result;
    }
    close() {
        if (this.closed)
            return;
        this.closed = true;
        this.dynamicStatements.clear();
        this.database.close();
    }
    assertOpen() {
        if (this.closed) {
            throw new EventStoreError('STORE_CLOSED', 'EventStore is closed');
        }
    }
    prepareEventInsert(input) {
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
    insertPreparedEvent(prepared) {
        const row = this.insertEventStmt.get(prepared.id, prepared.ownerId, prepared.idempotencyKey, prepared.explicitEventKey, prepared.source, prepared.severity, prepared.title, prepared.body, prepared.sensitive, prepared.silent, prepared.tagsJson, prepared.clickBehavior, prepared.attachmentsJson, prepared.conversationId, prepared.conversationTargetJson, prepared.conversationPrompt, prepared.customPrompt, prepared.createdAt);
        return row ? this.toEvent(row) : undefined;
    }
    countCallerFailed(explicitFlag, ownerId) {
        const row = this.countCallerFailedStmt.get(explicitFlag, ownerId);
        return Number(row?.cnt ?? 0);
    }
    countGlobalFailed(explicitFlag) {
        const row = this.countGlobalFailedStmt.get(explicitFlag);
        return Number(row?.cnt ?? 0);
    }
    deleteExpiredFailedOneShotInTxn(oneShotCutoffIso, excluded) {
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
    statement(sql) {
        let cached = this.dynamicStatements.get(sql);
        if (cached)
            return cached;
        cached = this.database.prepare(sql);
        if (this.dynamicStatements.size < MAX_CACHED_DYNAMIC_STATEMENTS) {
            this.dynamicStatements.set(sql, cached);
        }
        return cached;
    }
    toConversationSession(row, fallbackConversationId) {
        const rawStatus = row.conversation_status;
        const status = typeof rawStatus === 'string' && CONVERSATION_STATUS_SET.has(rawStatus)
            ? rawStatus
            : 'none';
        return {
            eventId: row.event_id,
            conversationId: row.conversation_id ?? fallbackConversationId,
            activeTerminalId: row.active_terminal_id ?? null,
            status,
            updatedAt: row.updated_at,
        };
    }
    toEvent(row) {
        const eventId = row.id;
        const conversationId = row.conversation_id ?? null;
        const sessionRow = this.getConversationSessionStmt?.get(eventId);
        const rawStatus = sessionRow?.conversation_status;
        const conversationStatus = typeof rawStatus === 'string' && CONVERSATION_STATUS_SET.has(rawStatus)
            ? rawStatus
            : conversationId !== null
                ? 'resumable'
                : 'none';
        const activeTerminalId = sessionRow?.active_terminal_id ?? null;
        return {
            id: eventId,
            ownerId: row.owner_id,
            idempotencyKey: row.idempotency_key,
            explicitEventKey: row.explicit_event_key !== 0,
            source: row.source,
            severity: normalizeSeverity(row.severity),
            title: row.title,
            body: row.body,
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
            createdAt: row.created_at,
            status: row.status,
            acceptedAt: row.accepted_at ?? null,
            openedAt: row.opened_at ?? null,
            inboxUnread: row.inbox_unread !== 0,
            inboxVersion: Number(row.inbox_version ?? 0),
            inboxAt: typeof row.inbox_at === 'string' ? row.inbox_at : null,
        };
    }
    ensureConversationSessionsTable() {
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
    migrateSchema() {
        let currentVersion = this.getSchemaVersionUnchecked();
        if (!Number.isInteger(currentVersion) || currentVersion < 0 || currentVersion > STORE_SCHEMA_VERSION) {
            throw new EventStoreError('STORE_UNSUPPORTED_SCHEMA', `Unsupported SQLite schema version: ${currentVersion}`);
        }
        if (currentVersion === 0) {
            this.runMigrationTransaction(0, 1, () => {
                const tableRow = this.database
                    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
                    .get();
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
    getSchemaVersionUnchecked() {
        const row = this.database.prepare('PRAGMA user_version').get();
        return Number(row?.user_version ?? 0);
    }
    runMigrationTransaction(fromVersion, toVersion, work) {
        this.database.exec('BEGIN IMMEDIATE');
        try {
            work();
            this.options.onBeforeMigrationCommit?.({ fromVersion, toVersion });
            this.database.exec('COMMIT');
        }
        catch (error) {
            this.database.exec('ROLLBACK');
            throw error;
        }
    }
    migrateV1ToV2() {
        const columns = this.database.prepare('PRAGMA table_info(events)').all();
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
