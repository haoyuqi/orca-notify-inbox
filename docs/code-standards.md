# Code standards

## Resident worker and lifecycle

- Declare `manifestVersion: 2`, `execution: "trusted-worker"`, and `contributes.statusBarItems` in `orca-plugin.json` so Orca starts the worker on host startup/enable and keeps it resident without opening a panel.
- Export the worker entrypoint as the default export (`export default async function activate(orca)`) and return an idempotent `{ dispose() }` handle.
- Serialize activation and disposal so repeated enables or hot-reloads tear down the prior instance before starting a new one, preventing duplicate listeners, timers, or subscriptions.
- Diagnose Host API version, required methods, and granted capabilities on startup. Fail closed without opening listeners on unsupported runtimes (such as standalone `orcad`) and surface sanitized diagnostics via logs, status bar, and `runtime.status`.
- Never rely on OS keyring `secrets.set` on headless Linux hosts where `secrets.protection` reports `unavailable`; keep sensitive data out of status bar text, logs, and test fixtures.

## Configuration and storage boundaries

- Store global `config.json` and per-caller `callers/<callerId>.json` inside an owner-only `0700` directory. Open config files with `O_NOFOLLOW` and `fstatSync` on the descriptor, enforcing current-user ownership, mode `0600` or `0400`, maximum file size `64 KiB`, and at most `128` callers.
- Parse configuration JSON strictly, rejecting duplicate keys, `__proto__`, unknown fields, and non-`schemaVersion: 2` files with sanitized error codes.
- Bind HTTP submission strictly to private IPv4 or IPv6 literals (`127.0.0.1:6766` by default); reject wildcards (`0.0.0.0`, `::`), hostnames, link-local, multicast, and public IPs.
- Reject dangerous directory paths (relative paths, `.` / `..` segments, control characters, or filesystem root `/`) in `conversation.cwd` and `conversationOverrides.projects`.
- Require globally unique key IDs and `sha256:` token hashes across all callers, reject `mapping` combined with `policy.conversation.allowPrompt: true`, and start the HTTP listener only when at least one enabled caller has a non-revoked, non-expired key.

## Caller authentication, rotation, and ownership

- Require a single `Authorization: Bearer <token>` header (case-insensitive scheme, single space, no extra tokens, whitespace, or comma-joined duplicates). Return an identical `{ ok: false, status: 401, error: 'unauthorized' }` result for every failure mode (missing/duplicate/malformed header, unknown key, wrong secret, disabled caller, revoked key, or expired key).
- Use `pn_<keyId>.<secret>` (`^pn_([A-Za-z0-9_-]{4,32})\.([A-Za-z0-9_-]{32,128})$`) for structured tokens indexed by `keyId`; index unstructured tokens only when `legacy: true` is explicitly set on the key, and compare SHA-256 digests with `crypto.timingSafeEqual` (including a dummy digest compare when no key matches).
- Support parallel key rotation with up to 5 keys per caller and immediate revocation via `revokedAt`.
- Bind caller record ownership (`ownerId`) to `(callerId, keyId, tokenHash)` and verify active caller/key status via `canAccessCallerData` so deleting a caller or revoking/replacing keys prevents reuse of a deleted caller's identity against historical records.

## Event store, migrations, and retention

- Persist events to `stateDir/events.sqlite` via Node's built-in `node:sqlite` (`DatabaseSync`) with zero native npm dependencies, enforcing owner-only `0700` `stateDir`, `0600` DB permissions, symlink rejection, `PRAGMA journal_mode = WAL`, and `PRAGMA foreign_keys = ON`.
- Persist every submitted event as `'failed'` BEFORE host delivery, keyed uniquely on `(owner_id, idempotency_key)`, and keep delivery lifecycle (`status`, `accepted_at`, `opened_at`) strictly separate from inbox read state (`inbox_unread`, `inbox_version`, `inbox_at`). Toggling `inbox_unread` must never alter `status`, `accepted_at`, `opened_at`, or retention timestamps.
- Run schema migrations (`PRAGMA user_version` `0 -> 1 -> 2`) inside `BEGIN IMMEDIATE` transactions with atomic `ROLLBACK` on failure, converting legacy `'queued'` rows to `'failed'` while preserving timestamps, attachments, and conversation associations.
- Sweep expired events using configured `retentionDays` (`1..365`, default `30`), removing `accepted` / `opened` rows past `accepted_at` cutoff, `opened` one-shot rows with null `accepted_at` past `opened_at` cutoff (without fabricating `accepted_at`), and unaccepted one-shot `'failed'` rows older than 5 minutes unless listed in `inFlightEventIds`, while preserving explicit-key `'failed'` rows.
- Delete expired and orphaned attachment files strictly within `stateDir/attachments` without following symlinks or touching files outside `stateDir`.
