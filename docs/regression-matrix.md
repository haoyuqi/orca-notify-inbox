# Compatibility and Security Regression Matrix (v0.1.0)

This matrix maps Orca Notify Inbox v0.1.0 compatibility, security, reliability, and privacy requirements to their automated verification suites and clearly separates automated coverage from manual acceptance checks that require real host/client environments.

## Traceable Case Matrix

| Area | Case ID | Scenario & Verification Objective | Automated Test Coverage | Status |
| --- | --- | --- | --- | --- |
| HTTP black-box & ingress protection | `REG-HTTP-01` | Strict private IPv4/IPv6 listen validation; rejects wildcards (`0.0.0.0`, `::`), hostnames, public/link-local/multicast IPs | `test/unit/config.test.ts`, `test/unit/http-ingress.test.ts` | Automated |
| HTTP black-box & ingress protection | `REG-HTTP-02` | Exact routing (`/v1/notifications`, `/v1/notifications/<uuid>`), query string & traversal rejection (`404`), unsupported methods (`405` + `Allow`), security headers (`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`) | `test/unit/http-ingress.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| HTTP black-box & ingress protection | `REG-HTTP-03` | Framing & parser hardening: invalid JSON, duplicate JSON keys, `__proto__` (`400`), missing `Content-Length` / `Transfer-Encoding: chunked` (`411`), bad `Content-Type` (`415`), `Expect: 100-continue` (`417`), tiered body-size caps (`413`) | `test/unit/http-ingress.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| HTTP black-box & ingress protection | `REG-HTTP-04` | Connection caps (`64` global / `16` per IP), concurrent body-read caps (`8` global / `2` per caller), and pre-auth failure throttling (`429` + `Retry-After`) | `test/unit/http-ingress.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Caller auth, rotation, revocation & ownership | `REG-AUTH-01` | Single-Bearer parsing, `pn_<keyId>.<secret>` SHA-256 constant-time matching, uniform `401` across all failure modes | `test/unit/auth.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Caller auth, rotation, revocation & ownership | `REG-AUTH-02` | Dual-caller isolation (`caller-a`, `caller-b`), cross-caller `GET /v1/notifications/<uuid>` returning uniform `404` | `test/unit/auth.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Caller auth, rotation, revocation & ownership | `REG-AUTH-03` | Parallel key rotation (up to 5 keys), immediate `revokedAt` revocation (`401` on submit, `404` on status), and `ownerId` isolation across deleted/rotated keys | `test/unit/auth.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Caller auth, rotation, revocation & ownership | `REG-AUTH-04` | Config file security: `0700` dir, `0600`/`0400` files, `O_NOFOLLOW` symlink rejection, `64 KiB` cap, `128` caller cap, global key/hash uniqueness, `shouldListen` gating | `test/unit/config.test.ts` | Automated |
| Declarative webhook mapping & policy enforcement | `REG-MAP-01` | Standard wire validation rejecting forged `callerId`/`ownerId` (`400`) and policy enforcement (`allowedSources`, `maxSeverity`, `silent: true` + `critical` -> `403`) | `test/unit/events.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Declarative webhook mapping & policy enforcement | `REG-MAP-02` | Declarative webhook mapping compile/runtime bounds, UTF-16-safe truncation, prototype-chain rejection, and compile-time rejection of `prompt`, `conversation`, and `attachments` | `test/unit/event-mapper.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Declarative webhook mapping & policy enforcement | `REG-MAP-03` | Live policy changes between failed delivery and retry (revoking `allowAttachments`, lowering `maxSeverity`, revoking key) enforced on retry (`403`/`401`) | `test/unit/delivery-quota.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| SQLite persistence, migrations, retention & orphan cleanup | `REG-STORE-01` | Host-isolated `events.sqlite` (`0700` dir, `0600` DB, WAL, foreign keys, symlink rejection) and restart persistence across close/reopen | `test/unit/store.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| SQLite persistence, migrations, retention & orphan cleanup | `REG-STORE-02` | Transactional `PRAGMA user_version` (`0 -> 1 -> 2`) migrations with atomic rollback on mid-migration failure | `test/unit/store.test.ts` | Automated |
| SQLite persistence, migrations, retention & orphan cleanup | `REG-STORE-03` | Retention sweep (`1..365` days), 5-minute unaccepted one-shot cleanup respecting in-flight exclusions, explicit-key `'failed'` preservation, and symlink-safe orphan attachment cleanup | `test/unit/store.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Delivery quota, idempotency, native push & redaction | `REG-DELIV-01` | Atomic dual-bucket rate limiting (`10` global / `3` caller), failed-backlog admission caps (`503 storage_capacity_reached`), and immediate cleanup of rate-limited one-shot rows | `test/unit/delivery-quota.test.ts`, `test/host/host-regression.test.ts` | Automated |
| Delivery quota, idempotency, native push & redaction | `REG-DELIV-02` | `(ownerId, eventKey)` deduplication, concurrent in-flight promise sharing (single delivery), and `200` idempotent replay before and after restart | `test/unit/delivery-quota.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Delivery quota, idempotency, native push & redaction | `REG-DELIV-03` | `silent: true` accepted without push while consuming quota; `sensitive: true` redacted to generic push copy; headless `{ delivered: false }` treated as `hostAccepted: true` with `mobileReceipt: 'unconfirmed'` | `test/unit/native-delivery.test.ts`, `test/host/host-regression.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Device access guard & real-time inbox sync | `REG-INBOX-01` | `InboxAccessGuard` fail-closed `403` boundaries (`http_token_forbidden`, `wrong_host`, `unauthorized_device`, `revoked_device`, `unauthorized_panel`) and HTTP route boundary | `test/unit/inbox-api.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Device access guard & real-time inbox sync | `REG-INBOX-02` | Keyset pagination, default-unread filter, literal search excluding sensitive bodies, optimistic version conflict convergence, snapshot-bounded `markAllRead` (`asOfInboxAt`), and multi-device real-time delta/sync | `test/unit/inbox-api.test.ts`, `test/unit/inbox-ui-state.test.ts`, `test/unit/inbox-detail-sync.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Device access guard & real-time inbox sync | `REG-INBOX-03` | Offline notification click deferral without marking read and single-target recovery on reconnect; retained row stability & narrow-view scroll restoration | `test/unit/inbox-detail-sync.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Safe Markdown & 9-locale / RTL UI | `REG-UI-01` | Safe Markdown escaping of `<script>`, `<img onerror>`, `<svg onload>`, `<iframe>`; remote image placeholder downgrade; strict URL protocol allowlist (`https:`, `http:`, `mailto:`); plain-text fallback on overflow | `test/unit/markdown-i18n.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Safe Markdown & 9-locale / RTL UI | `REG-UI-02` | Complete 9-locale catalog parity (`en`, `zh-CN`, `ar`, `ru`, `es`, `fr`, `ja`, `ko`, `pt-BR`), deterministic fallback to `en`, Arabic `dir="rtl"`, and light/dark theme layout attributes | `test/unit/markdown-i18n.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Panel DOM & state safety | `REG-DOM-01` | `panel/index.html` static audit: zero `innerHTML`/`outerHTML`/`document.write`/`eval`, zero remote URLs, zero embedded credentials | `test/unit/attachment-preview.test.ts`, `test/unit/inbox-ui-state.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Image & PDF worker validation, limits & previews | `REG-ATT-01` | Isolated image worker validation: strict Base64 (`4 MiB` cap / `413`), magic-byte/MIME match, PNG CRC/chunk order & JPEG SOF/SOS/EOI checks, `4096x4096` dimension cap, zero quota consumed and zero orphan files on rejection | `test/unit/attachments.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Image & PDF worker validation, limits & previews | `REG-ATT-02` | Isolated PDF worker inspection: rejects `/JavaScript`, `/OpenAction`, `/EmbeddedFile`, `/Encrypt`, hex-escaped `/J#53`, `/ObjStm` hidden payloads, and `zlib` flate bombs before quota deduction with zero orphan files | `test/unit/pdf-attachments.test.ts`, `test/e2e/http-security-regression.test.ts` | Automated |
| Image & PDF worker validation, limits & previews | `REG-ATT-03` | Guarded cross-client image & PDF page previews: collapsed-by-default PDFs, stale-request cancellation, bounded LRU cache (`16` entries / `16 MiB`), and immediate cache invalidation on host switch, device revocation/`403`, and event deletion | `test/unit/attachment-preview.test.ts`, `test/host/host-regression.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Confirmed Agent launch, reuse & re-authorization | `REG-AGENT-01` | Explicit confirmation enforcement (never auto-launching on preview, cancel, detail open, or `confirmed !== true`) and default-off host-local attachment path sharing | `test/unit/agent-handoff.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Confirmed Agent launch, reuse & re-authorization | `REG-AGENT-02` | Single-flight per-`eventId` mutex preventing duplicate launches on double-click or concurrent two-device confirmation; persistent `conversationId` vs ephemeral `activeTerminalId` reuse/resume across restart | `test/unit/agent-handoff.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Confirmed Agent launch, reuse & re-authorization | `REG-AGENT-03` | Bounded launch timeout -> `'uncertain'` with explicit `check_existing` / `retry_after_check` recovery; `'session_lost'` confirmation; secondary re-authorization catching live policy revocation and canonical directory/symlink swaps | `test/unit/conversation-auth.test.ts`, `test/unit/agent-handoff.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |
| Host lifecycle, restart & unsupported runtime | `REG-HOST-01` | Clean install/activate -> idle -> disable -> re-enable -> hot-reload/restart with zero duplicate workers, timers, subscriptions, or listeners | `test/unit/lifecycle.test.ts`, `test/host/host-boundary.test.ts`, `test/host/host-regression.test.ts` | Automated |
| Host lifecycle, restart & unsupported runtime | `REG-HOST-02` | Standalone `orcad` / unsupported API / missing capabilities fail closed without opening listeners; degraded capability diagnostics; sanitized status bar text | `test/unit/lifecycle.test.ts`, `test/host/host-regression.test.ts` | Automated |
| Host lifecycle, restart & unsupported runtime | `REG-HOST-03` | Host failure recovery: `EADDRINUSE` listen failure and recovery, `notifications.show` timeout / `rate_limited` / `failed` recovery, and host-switch / device revocation cleanup | `test/host/host-regression.test.ts` | Automated |
| Privacy, leakage & release artifact audit | `REG-PRIV-01` | Allowlisted status DTO, redacted sensitive list/push payloads, numeric-only status bar badges, sanitized errors, and release dry-run allowlist/blocklist verification (`orca-plugin.json`, `LICENSE`, `dist/`, `panel/`, zero `.env`/`.sqlite`/secrets) | `scripts/release-dry-run.test.mjs`, `test/e2e/pipeline-smoke.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts` | Automated |

## Coverage Gaps & Manual Acceptance Blockers

The automated suites above exercise real HTTP sockets (`127.0.0.1:0`), real SQLite databases (`node:sqlite`), real isolated `node:worker_threads` image/PDF workers, and the full service/controller/panel contract inside isolated temporary directories. The following acceptance checks remain **manual / environment-blocked** because they require live Orca host runtimes, OS push services, or physical client devices not available in CI or headless test containers:

| Blocker ID | Manual Check Required | Why Automated Verification Cannot Cover It |
| --- | --- | --- |
| `MAN-01` | Real remote Linux Orca Electron Serve host startup, clean Git-ref `orca plugin validate .` (without running build), plugin install, enable/disable, and `orcad` vs Electron Serve runtime detection | Requires an installed Orca `>= 1.4.248` CLI/Electron Serve binary and live plugin host IPC transport; automated gates verify `scripts/release-dry-run.mjs` without build and `dist/` freshness, while unit/host suites mock `OrcaWorkerContext`. |
| `MAN-02` | Real macOS Desktop & iOS native push relay and lock-screen delivery (including verifying sensitive push redaction on locked screens) | Requires Apple APNs / Orca remote push relay credentials and paired physical Mac and iOS devices; host delivery tests verify the exact payload passed to `notifications.show` but cannot assert remote relay receipt. |
| `MAN-03` | Cold-start OS notification click opening the Orca Inbox panel to the target event | Requires OS notification center activation and Orca desktop/mobile app deep-link routing from a terminated or backgrounded client process. |
| `MAN-04` | Real external reverse-proxy / Tailscale / LAN network boundary behavior and OS firewall isolation | Automated tests bind strictly to `127.0.0.1` loopback; verifying external network exposure boundaries requires host firewall and private-interface testing on the target host. |
| `MAN-05` | Real Orca interactive Agent terminal focus/resume UI and visual inspection of dark/light themes, RTL (`ar`) layout, and narrow mobile viewports in Orca WebView | Headless controller and CSS/HTML assertions verify DOM safety and layout attributes, but pixel-level rendering and live terminal focus require real Orca Desktop and iOS WebView sessions. |

## Failure Reproduction & Execution Guide

Run all verification commands from the repository root (Node.js `>= 22.18.0`):

```bash
# Type-check and compile dist/
npm run check
npm run build

# Full automated regression suites
npm test
npm run test:host
npm run test:e2e

# Code coverage across src/ and scripts/
npm run test:coverage

# Offline release artifact and manifest validation
npm run release:dry-run
```

### Targeted Failure Reproduction

Run a single regression file or filter by test name with Node's native test runner:

```bash
# Host lifecycle, unsupported runtime, and failure recovery
node --test test/host/host-regression.test.ts

# HTTP black-box, auth/policy, destructive framing, attachment limits, restart persistence
node --test test/e2e/http-security-regression.test.ts

# End-to-end Inbox UI, realtime sync, previews, Agent handoff, Markdown/i18n, and privacy audit
node --test test/e2e/inbox-ui-privacy-regression.test.ts

# Filter to a specific case by name pattern
node --test --test-name-pattern="malicious PDFs" test/e2e/http-security-regression.test.ts
```

Every test creates isolated `0700` temporary directories under the system temp directory using synthetic fixtures only and removes them automatically in `afterEach`/`finally` hooks.
