# Architecture, Authorization & Privacy Guide

[English](architecture-and-privacy.md) | [简体中文](architecture-and-privacy.zh-CN.md)

This document explains how **Orca Notify Inbox** (`v0.1.0`) processes notifications on the Orca host, enforces authorization and privacy boundaries across HTTP callers, paired Orca clients, attachments, and Agent launches, and cleans up retained data.

---

## 1. Host-Resident `trusted-worker` Architecture

Orca Notify Inbox runs locally inside the Orca host as a `trusted-worker` plugin (`orca-plugin.json` manifest format 2, `pluginApi: 1`). All event storage, HTTP ingestion, attachment validation, PDF rendering, and Agent handoff logic execute on your own host — there is **no** external SaaS gateway, third-party relay account, or cloud database.

### Data Flow Overview

```mermaid
flowchart LR
  Sender["Local Script / CI / Webhook"] -->|"POST /v1/notifications\n(Bearer pn_keyId.secret)"| Http["SubmitHttpServer\n(Private IPv4/IPv6 + IngressLimiter)"]
  Http -->|"Auth + Validate + Policy"| Sub["SubmissionService\n(Dual-Bucket RateLimiter)"]
  Sub -->|"Worker Thread Validation"| Att["Image & PDF Workers\n-> AttachmentStore (0600)"]
  Sub -->|"Pre-Delivery Persist"| Db["EventStore\n(node:sqlite WAL, 0600)"]
  Sub -->|"Non-Silent Only\n(Redacted if Sensitive)"| Push["Orca notifications.show\n(Desktop + Mobile Relay)"]
  Client["Paired Orca Desktop / Mobile\n(Notify Inbox Panel)"] -->|"InboxAccessGuard\n(Host + Device + Panel)"| Inbox["InboxService &\nInboxRealtimeHub"]
  Inbox --> Db
  Client -->|"On-Demand Preview"| Prev["AttachmentPreviewService\n(PdfPageRenderer -> RGB PNG)"]
  Prev --> Att
  Client -->|"Explicit Confirm Only"| Agent["AgentLauncher\n(Secondary Re-Auth -> agent.launch/resume)"]
  Agent --> Db
```

---

## 2. Pre-Install Local-Code Permission Disclosure

Before enabling **Orca Notify Inbox**, review its manifest declarations in [`orca-plugin.json`](../orca-plugin.json):

- **Execution model**: `trusted-worker` — runs local Node.js code inside the Orca host process context under your OS user account.
- **Declared capabilities**:
  - `notifications:show`: Triggers native Orca desktop notifications and mobile push relay for non-silent events.
  - `storage:own`: Persists plugin configuration, `events.sqlite`, and validated attachments inside the plugin's owner-only state directory.
  - `workspace:read`: Reads workspace/project metadata when resolving Agent targets.
  - `agent:read`: Inspects existing Agent conversations (`conversationId`) so subsequent opens focus or resume instead of duplicating sessions.
  - `agent:launch`: Launches or resumes an Orca Agent conversation **only after** explicit user confirmation in the handoff dialog.

---

## 3. Two Distinct Trust Boundaries

Orca Notify Inbox strictly separates **HTTP event submission** from **Orca Inbox reading and Agent control**:

1. **HTTP Submission Boundary (`CallerAuthenticator`)**:
   - Bearer tokens (`pn_<keyId>.<secret>`) are permitted **only** on `POST /v1/notifications` and `GET /v1/notifications/<uuid>`.
   - Tokens cannot list inbox events, read notification bodies, download attachments, mutate read state, subscribe to live updates, or launch Agents.
   - `GET /v1/notifications/<uuid>` returns only `{ id, status, acceptedAt, openedAt, rateLimit }` and checks active caller/key ownership (`canAccessCallerData`).

2. **Device & Panel Access Boundary (`InboxAccessGuard`)**:
   - Every inbox read, search, read-state mutation, attachment preview, live subscription/sync, and Agent handoff call is checked by `InboxAccessGuard`.
   - Requests carrying HTTP token markers are rejected (`http_token_forbidden`).
   - Requests must come from the matching Orca host (`wrong_host`), a server-verified paired and non-revoked device (`unauthorized_device`, `revoked_device`), and an authorized `notify-inbox` / `inbox` panel or host surface (`unauthorized_panel`). Client-supplied `paired: true` flags are never trusted.

---

## 4. Sensitive Event Redaction & Safe Rendering

- **Push notification redaction**:
  - Standard events truncate push notification bodies UTF-16-safely to `120` code units and never pass attachment metadata, host paths, tags, or source fields to `notifications.show`.
  - Events with `sensitive: true` (or from a caller with `policy.requireSensitive: true`) replace push copy entirely with generic lock-screen text: title `"Orca Notify Inbox"` and body `"Open Orca to view this notification."`.
- **Inbox list redaction**:
  - In list and snapshot DTOs, `sensitive: true` rows return an empty `bodyPreview` (`""`) and exclude `body` from literal search matching while keeping `title` visible.
  - Full `body` content is returned only through guarded `getDetail` without mutating read state or delivery timestamps.
- **Safe Markdown & zero `innerHTML`**:
  - Notification bodies are rendered through `src/markdown/safe-markdown.ts`: all raw HTML is escaped as literal text, Markdown images (`![alt](url)`) render as plain-text placeholders (`[image: alt]`) with zero auto-fetched remote URLs, and links are restricted strictly to `https:`, `http:`, and `mailto:` with `target="_blank" rel="noopener noreferrer"`.
  - The Inbox panel renders all UI text via `textContent` and supports 9 locales (`en`, `zh-CN`, `ar`, `ru`, `es`, `fr`, `ja`, `ko`, `pt-BR`), Arabic RTL, and light/dark themes.

---

## 5. Attachment Isolation & On-Demand PDF Rendering

- **Opt-in & strict validation**: Attachments are disabled by default (`policy.allowAttachments: false`). When enabled, payloads (`<= 2` per event, `<= 4 MiB` decoded) are decoded with strict canonical Base64 and validated inside isolated `node:worker_threads` with V8 memory limits and timeouts **before** writing files or deducting rate-limit quota.
  - **PNG / JPEG**: Verifies magic bytes match declared MIME, dimensions `1..4096` (`<= 16,777,216` pixels), chunk/marker structure, and no trailing bytes.
  - **PDF**: Verifies header, `%%EOF`, xref structure, `<= 50` pages, `<= 2,000` objects, and bounded `zlib` inflation (`<= 8 MiB` stream, `<= 16 MiB` total, `<= 100x` ratio); rejects scripts, active actions, embedded files, and encryption (after `#XX` name unescaping).
- **Host-local storage**: Stored strictly under `stateDir/attachments/<eventId>/<attachmentId>.<ext>` (`0700` dirs, `0600` files, `O_NOFOLLOW`, atomic rename). Caller filenames are sanitized for display only and never used in paths.
- **On-demand previews**: PDF cards start **collapsed by default**; opening event details never triggers PDF rendering. Requested pages render in isolated workers to self-contained RGB PNGs (`<= 1600x1600`), cancelling superseded in-flight renders. Client preview caches are bounded (`16` entries / `16 MiB` LRU) and immediately cleared on host switch, access revocation / `403`, or event deletion.

---

## 6. Agent Handoff, Secondary Re-Authorization & Session Reuse

- **Never auto-launched**: Clicking a notification or opening event details never launches an Agent — even when `clickBehavior: "conversation"`.
- **Confirmation preview**: The user reviews the resolved project directory, provider/model, mode/thinking options, and an explicit **default-off** toggle for sharing validated host-local attachment paths.
- **Untrusted event wrapping**: Prompts wrap external event metadata, title, and body inside explicit untrusted-event delimiters (neutralizing closing-tag breakouts) and cap custom prompts at `4,096` UTF-16 code units.
- **Secondary re-authorization**: Right before calling `agent.launch` (and before any failed-launch retry), `reauthorizeConversationLaunch` re-verifies live configuration, active caller/key ownership (`canAccessCallerData`), `policy.conversation.enabled`, `allowPrompt`, mapping-bypass rules, canonical directory equality via `lstatSync`/`realpathSync` (defending against symlink swaps), and model/mode/thinking allowlists.
- **Single-flight & session reuse**: A per-`eventId` single-flight lock prevents duplicate launches from double-clicks or multi-device confirmations. Persisted `conversationId` records are queried via `agent.read` to focus active terminals or resume exited sessions; timed-out launches enter `uncertain` status with explicit check/retry actions instead of silent auto-retries.

---

## 7. Retention & Cleanup Lifecycle

- **Configured retention (`retentionDays`, `1..365`, default `30`)**:
  - `accepted` and `opened` events expire after `retentionDays` past `accepted_at` (or `opened_at` for legacy one-shot opened rows with null `accepted_at`).
  - Unaccepted one-shot `'failed'` rows expire after **5 minutes** (excluding in-flight event IDs); rate-limited one-shot rows are deleted immediately.
  - Explicit-key `'failed'` rows are preserved for idempotent retry within backlog admission caps.
- **Delivery vs read-state isolation**: Toggling `inbox_unread` never modifies delivery `status`, `accepted_at`, `opened_at`, or retention cutoffs.
- **Symlink-safe attachment cleanup**: Expired and orphaned attachment files are deleted strictly within `stateDir/attachments` without following symlinks.

---

## Related Documentation

- [Code Map](code-map.md) — module-by-module source inventory.
- [Code Standards](code-standards.md) — implementation, privacy, and testing invariants.
- [Security Policy](../SECURITY.md) — vulnerability reporting and security design principles.
- [Contributing Guide](../CONTRIBUTING.md) — branching, review, and release workflows.
