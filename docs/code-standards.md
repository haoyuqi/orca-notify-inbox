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

## Standard event validation and policy enforcement

- Validate standard wire payloads strictly against the allowed field set, rejecting unknown fields and any forged identity fields (`callerId`, `ownerId`, `caller`, `keyId`) with HTTP `400` `EventValidationError` (`invalid_event`); derive caller identity solely from `AuthenticatedCaller`.
- Enforce bounded single-line `title` (`1..160`), multiline `body` (`1..32768`, allowing `\t`, `\n`, `\r`), optional `eventKey` (`1..128`, defaulting to a generated UUID with `explicitEventKey: false`), timezone-aware ISO-8601 `timestamp`, 4-level `severity`, `tags` (`0..16`), `clickBehavior`, strict `conversation` overrides, `prompt` (`1..4096`), and basic `attachments` schema (`<= 2` items).
- Merge caller `defaults` in `applyCallerDefaults` with wire precedence (`source` falling back to `caller.callerId`, `severity` to `'info'`, `clickBehavior` to `'details'`), track `customPrompt: true` only when the request supplied `prompt`, and monotonically upgrade `sensitive = true` when `caller.policy.requireSensitive` is enabled.
- Enforce caller authorization policies in `authorizeEvent` with HTTP `403` `EventPolicyError`: `allowedSources`, `maxSeverity`, `allowSilentCritical`, `allowAttachments` / `allowedAttachmentTypes`, `conversation.enabled`, `conversation.allowPrompt` (for `customPrompt`), `allowedProjects` / `allowedModels` / `allowedModeIds`, and `globalConfig.conversation` / `conversationOverrides` allowlists when provided.

## Declarative webhook mapping

- Compile caller mapping rules via `compileCallerMapping`, strictly allowing only event-data fields (`title`, `body`, `source`, `severity`, `timestamp`, `eventKey`, `sensitive`, `silent`, `tags`) and explicitly rejecting `conversation`, `prompt`, `attachments`, `clickBehavior`, forged identity keys, and unknown fields with `MappingCompileError`.
- Bound mapping complexity at compile time: reject prototype-chain segments (`__proto__`, `constructor`, `prototype`), paths deeper than `8` dot segments or `16` traversal ops, negative or out-of-range array indices (`0..99`), candidate fallback arrays larger than `8`, templates over `4,096` chars or `32` placeholders, `128` total path references, `64` `valueMap` entries, and `16` tag rules/keys.
- Permit opt-in UTF-16-safe truncation (`truncate` / `maxLength`) exclusively on `title` and `body` without ever splitting surrogate pairs.
- Evaluate mappings via `executeCompiledMapping` without mutating payloads or reading inherited properties (`Object.hasOwn` on plain objects), throwing HTTP `400` `MappingInputError` (`invalid_mapping_input`) when required mapped values are missing/empty or values fail rule evaluation, and route mapped events through `mapAndAuthorizeWebhookEvent` (`validateStandardWireEvent` -> `applyCallerDefaults` -> `authorizeEvent`) so caller defaults and least-privilege policies are enforced uniformly.

## Event store, migrations, and retention

- Persist events to `stateDir/events.sqlite` via Node's built-in `node:sqlite` (`DatabaseSync`) with zero native npm dependencies, enforcing owner-only `0700` `stateDir`, `0600` DB permissions, symlink rejection, `PRAGMA journal_mode = WAL`, and `PRAGMA foreign_keys = ON`.
- Persist every submitted event as `'failed'` BEFORE host delivery, keyed uniquely on `(owner_id, idempotency_key)`, and keep delivery lifecycle (`status`, `accepted_at`, `opened_at`) strictly separate from inbox read state (`inbox_unread`, `inbox_version`, `inbox_at`). Toggling `inbox_unread` must never alter `status`, `accepted_at`, `opened_at`, or retention timestamps.
- Run schema migrations (`PRAGMA user_version` `0 -> 1 -> 2`) inside `BEGIN IMMEDIATE` transactions with atomic `ROLLBACK` on failure, converting legacy `'queued'` rows to `'failed'` while preserving timestamps, attachments, and conversation associations.
- Sweep expired events using configured `retentionDays` (`1..365`, default `30`), removing `accepted` / `opened` rows past `accepted_at` cutoff, `opened` one-shot rows with null `accepted_at` past `opened_at` cutoff (without fabricating `accepted_at`), and unaccepted one-shot `'failed'` rows older than 5 minutes unless listed in `inFlightEventIds`, while preserving explicit-key `'failed'` rows.
- Delete expired and orphaned attachment files strictly within `stateDir/attachments` without following symlinks or touching files outside `stateDir`.

## Conversation target resolution, prompts, and re-authorization

- Merge effective conversation targets in strict precedence order (`globalConfig.conversation` -> `caller.defaults.conversation` -> `event.conversation`), resetting inherited `modeId`/`thinkingOptionId` when a higher-precedence tier switches `provider`, and return a frozen immutable `ConversationTargetSnapshot`.
- Validate target directories canonically via `lstatSync`/`realpathSync` (supporting injectable `fsHooks` for deterministic tests): reject relative paths, `.`/`..` segments, control characters, backslashes, filesystem root `/`, missing or non-directory paths, and symlinks that escape the explicit directory allowlist (or any leaf symlink when no allowlist is supplied).
- Enforce both global (`conversation` / `conversationOverrides`) and caller (`policy.conversation.enabled`, `allowedProjects`, `allowedModels`, `allowedModeIds`, `allowPrompt`) allowlists, and reject any attempt by a caller with `mapping` configured to supply a request-level `prompt` or `conversation` override (`mapping_bypass_rejected`).
- Enforce prompt precedence (`request` > `caller_default` > `builtin`), cap custom prompts at `4,096` UTF-16 code units (counting surrogate pairs as 2 units), support all 9 client locales (`en`, `zh-CN`, `ar`, `ru`, `es`, `fr`, `ja`, `ko`, `pt-BR`) with deterministic fallback to `en`, wrap all event metadata/title/body inside explicit untrusted-external-event delimiters (neutralizing closing-tag breakouts), and leave attachment sharing disabled by default (when explicitly enabled, include only validated host-local paths and supported MIME types).
- Before initial Agent launch and before any failed-launch retry, run `reauthorizeConversationLaunch` against live config, active caller/key ownership (`canAccessCallerData`), `conversation.enabled`, `allowPrompt`, mapping status, canonical directory equality (catching directory/symlink swap attacks), and model/mode/thinking allowlists; return sanitized `{ ok: false, code, status, reason }` results without leaking host paths or secrets.

## Attachments, image validation, and raw storage

- Disable attachments by default (`policy.allowAttachments` defaults to `false`), enforce caller `allowedAttachmentTypes` MIME allowlists (explicit `allowAttachments: false` overrides any listed types), and re-check current attachment permissions on retries of stored failed events (`403 forbidden_attachment`).
- Enforce at most `2` attachments per event and `4 MiB` (`4 * 1024 * 1024` bytes) decoded size per attachment using `decodeStrictBase64`, rejecting malformed characters, whitespace, non-canonical padding bits, and oversized payloads (pre- and post-decode, HTTP `413`).
- Sanitize caller-supplied `filename` strictly for display (`sanitizeDisplayFilename`, stripping separators, `..`, null bytes, and control chars); never use it to construct filesystem paths.
- Validate PNG and JPEG payloads inside an isolated `node:worker_threads` worker (`image-worker.ts`, resolving both `.ts` source and compiled `.js` paths) with bounded timeout and V8 resource limits: verify magic bytes match declared MIME, enforce `1..4096` width/height and `<= 16,777,216` pixels, verify PNG chunk lengths/CRC-32/IHDR/IDAT/IEND and JPEG markers/SOF/SOS/EOI, and reject truncated streams or trailing bytes after IEND/EOI.
- Persist validated raw files strictly inside `stateDir/attachments/<eventId>/<attachmentId>.<ext>` using UUIDs and MIME-derived extensions with `0700` directories, `0600` files, `O_NOFOLLOW` symlink rejection, and atomic temp-file + rename writes.
- Decode, validate, and clean up attachments so invalid/malformed/spoofed/oversized payloads never consume delivery rate-limit quota and failed writes, capacity rejections, or rate-limited one-shot events leave zero orphan files on disk.
- Keep attachment metadata, raw bytes, and filesystem paths out of `GET /v1/notifications/<uuid>`; expose raw reads only through `AttachmentStore.readAttachment(eventId, attachmentId)`.

## Delivery quotas, idempotency, and status queries

- Enforce dual-bucket delivery rate limits atomically (`10` global capacity / `+1` per `6s`; `3` per-caller capacity / `+1` per `12s`): deny with `429 rate_limited` and `Retry-After` without consuming from the other bucket when either is empty, and expose only the smaller remaining balance under `scope: 'plugin'` in `RateLimitSnapshot`.
- Enforce failed-event backlog admission caps atomically in `EventStore.admitEvent` before admitting new events: `200` per caller / `1,000` global for explicit-key `'failed'` rows, and `50` per caller / `200` global for one-shot `'failed'` rows (reclaiming expired 5-minute one-shot rows first while excluding in-flight IDs). Reject full NEW submissions with `503 storage_capacity_reached` while still allowing explicit retries of already-stored `'failed'` events.
- Deduplicate explicit-key submissions by `(ownerId, eventKey)`, share a single in-flight delivery promise for concurrent same-key requests so host delivery runs at most once, replay `accepted`/`opened` rows with `200` without consuming quota or re-delivering, and retry `'failed'` rows against the stored original snapshot re-authorized under the caller's current policy.
- Count `silent: true` submissions against delivery quota and mark them `'accepted'` directly without calling host push delivery; immediately delete one-shot rows rejected with `429 rate_limited` (whether from plugin quota or host `rate_limited` outcome) so they do not occupy backlog capacity.
- Build native `notifications.show` payloads exclusively via `buildNativeNotificationPayload`: replace `sensitive: true` events with generic copy (`'Orca Notify Inbox'` / `'Open Orca to view this notification.'`), truncate standard push bodies UTF-16-safely to `120` code units (`truncateUtf16Safe`), and never pass attachment metadata, host paths, tags, or source fields to host push APIs.
- Treat any non-throwing resolution of `orca.host.call('notifications.show', ...)` (including `{ delivered: false }` on headless Electron Serve) as `outcome: 'sent'` (`hostAccepted: true`) with `mobileReceipt: 'unconfirmed'` so Orca's remote push relay is never duplicated by blind retries; never equate `delivered: true` with mobile receipt.
- Bound `notifications.show` host calls with timeout/`AbortSignal` support (`outcomeUncertain: true` on timeout) and map host `'rate_limited'` / `'failed'` outcomes in `SubmissionService` to HTTP `429` (`rate_limited`) and `503` (`delivery_failed`) without automatic retries.
- Restrict `GET /v1/notifications/<uuid>` to an allowlisted DTO (`{ id, status, acceptedAt, openedAt, rateLimit }`, never exposing `title`, `body`, `attachments`, or `inboxUnread`), verify active caller ownership via `canAccessCallerData`, and return identical `404 { error: 'not_found' }` for unknown, cross-caller, or revoked records.

## Device access protection and real-time inbox API

- Guard every inbox list, detail, read-state mutation, attachment, subscription, sync, and conversation action with `InboxAccessGuard`, failing closed with sanitized `403` error codes (`http_token_forbidden`, `wrong_host`, `unauthorized_device`, `revoked_device`, `unauthorized_panel`). Never trust client-supplied `paired: true` flags; verify pairing and revocation against server-side registries/callbacks.
- Restrict HTTP caller tokens strictly to `POST /v1/notifications` and `GET /v1/notifications/<uuid>` (`isHttpSubmissionRouteAllowed`); reject any request carrying HTTP token markers against inbox APIs.
- Authorize panels strictly by `pluginId === 'notify-inbox'` and `panelId === 'inbox'` (or an explicitly configured server-side `authorizedHostSurfaces` entry with no conflicting `panelId`).
- Keep `bodyPreview` empty (`''`) and exclude `body` from `search` for `sensitive: true` rows in list/snapshot responses while preserving `title`; return full `body` only from guarded `getDetail` without mutating read state or delivery timestamps, and strip host filesystem paths (`storedPath`, `cwd`) from DTOs.
- Paginate inbox listings with immutable `(inbox_at, id)` keyset cursors so concurrent inserts or deletes never duplicate or skip surviving rows.
- Keep `markRead` / `markUnread` / `markAllRead` isolated from delivery `status`, `acceptedAt`, `openedAt`, and retention timestamps; handle duplicate target-state updates idempotently and return `{ updated: false, conflict: true, event }` on optimistic `expectedVersion` mismatches.
- Track a unique per-boot `hostEpoch`, monotonic `changeSeq`, and per-event `inboxVersion` in `InboxRealtimeHub`; isolate subscriber callback errors, release all subscriptions on panel close/unsubscribe/revocation/worker `dispose()`, trigger snapshot resync on `hostEpoch` mismatch, expired sequence windows, or `knownVersions` drift, and converge client state deterministically with `shouldApplyEventVersion` / `reconcileInboxUpdate` / `reconcileInboxSync` (never letting stale versions overwrite newer state or resurrect deleted items).

## HTTP ingress and resource protection

- Validate private IPv4/IPv6 listen literals via `parsePrivateListenHost` and port ranges before calling `listen()`, rejecting public IPs, wildcards (`0.0.0.0`, `::`), hostnames, link-local, and multicast addresses.
- Enforce `IngressLimiter` caps at the socket and request boundaries: `64` global / `16` per-IP TCP connections (normalized via `normalizeRemoteAddress`), `20`/min per-IP pre-auth failure throttling in a `1,024`-IP bounded LRU with 5-minute TTL (`429 ingress_rate_limited`), and `8` global / `2` per-caller concurrent body reads (`429 ingress_rate_limited`) with idempotent slot release on close/abort/error.
- Enforce strict HTTP/1.1 framing and routing: exact paths (`POST /v1/notifications` and `GET /v1/notifications/<uuid>`), `404` on unknown routes, query strings, traversal, or invalid UUIDs, `405` with `Allow` on unsupported methods, `417` on any `Expect` header, `415` unless `Content-Type` is `application/json` (optional `; charset=utf-8`), `411` on missing `Content-Length` or any `Transfer-Encoding` on `POST`, `400` on duplicate framing headers, `401` on duplicate/invalid `Authorization`, and `413` when `Content-Length` or streamed bytes exceed the caller's tiered `maxBodyBytes` (`256 KiB` standard, `512 KiB` mapping, `12 MiB` attachments).
- Apply `X-Content-Type-Options: nosniff` and `Cache-Control: no-store` to all HTTP responses, add `Connection: close` on early rejections (`400`, `401`, `408`, `411`, `413`, `415`, `417`, `429`, `500`, `503`), parse bodies via `parseStrictJson` under bounded header/body/request timeouts, and close idle/keep-alive connections cleanly in bounded `close()`.
