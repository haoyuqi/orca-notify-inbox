# Code map

## Plugin manifest, panel, and resident worker

| Path | Responsibility |
| --- | --- |
| `orca-plugin.json` | Format 2 Orca plugin manifest (`trusted-worker`, `engines.orca >= 1.4.248`, `pluginApi: 1`, `statusBarItems`, `commands` including `inbox.open`, `panels`, and `dist/worker/main.js` entrypoint). |
| `panel/index.html` | Self-contained vanilla HTML/CSS/JS Inbox sidebar panel using `window.orca.host` (`plugin.request`) and DOM/`textContent` rendering (zero `innerHTML`) with responsive split/narrow layout (Back button + scroll restoration), unread/critical header alerts, Unread/All + source/severity/literal-search filters, clear filters, sensitive body redaction, read-after-detail-load with retained row stability, single Mark Read/Unread, snapshot-bounded Bulk Mark All Read, offline/reconnect click recovery notices, attachment preview cards (on-demand original image preview, collapsed-by-default PDF page pagination with bounded LRU cache and host-switch/revocation/deletion invalidation), empty/error/Retry states, keyset "Load more" pagination, and live delta subscription. |
| `src/worker/main.ts` | Default worker entrypoint (`export default async function activate(orca)`) enforcing single-instance activation and serialized teardown across hot-reloads or repeated enables. |
| `src/worker/lifecycle.ts` | `WorkerLifecycleManager` owning managed listeners, timers, panel/event subscriptions, `inbox.open` command/entry handler, optional `inbox.*` RPC handlers (`list`, `stats`, `detail`, `markRead`, `markUnread`, `markAllRead`, `subscribe`, `unsubscribe`, `sync`, `attachment.image`, `attachment.pdfPage`, `conversation.preview`, `conversation.launch`, `conversation.check`), real-time status bar unread/critical badge updates via `observeStats`, and idempotent `dispose()` tearing down active subscriptions and active PDF renders. |
| `src/worker/diagnostics.ts` | Orca Host API version, required/optional method, and capability diagnostics (`supported`, `degraded`, `unsupported`). |
| `src/worker/types.ts` | Shared TypeScript interfaces for the Orca worker context, diagnostics, and lifecycle snapshots. |

## Configuration loading, authentication, and HTTP ingress

| Path | Responsibility |
| --- | --- |
| `src/config/loader.ts` | Loads `schemaVersion: 2` global `config.json` and `callers/<callerId>.json` files with `0700`/`0600`/`0400` ownership/mode checks, `O_NOFOLLOW` symlink rejection, 64 KiB file size cap, 128 caller cap, dangerous path checks, global key/hash uniqueness, and usable-credential gating (`shouldListen`). |
| `src/config/strict-json.ts` | Strict JSON parser rejecting duplicate keys, `__proto__`, and excessive nesting depth. |
| `src/config/listen-address.ts` | Strictly validates private IPv4/IPv6 listen literals (`127.0.0.1:6766` default) and normalizes socket `remoteAddress`. |
| `src/config/types.ts` | Typed configuration models and sanitized `ConfigError` codes. |
| `src/auth/caller-auth.ts` | Strict single-Bearer extraction, `pn_<keyId>.<secret>` token parsing, SHA-256 constant-time `CallerAuthenticator`, legacy key indexing, key rotation/revocation checks, and `canAccessCallerData` ownership verifier. |
| `src/auth/types.ts` | Typed authentication inputs, uniform `401` failure result, caller identity, and resolved policy interfaces. |
| `src/http/ingress-limiter.ts` | `IngressLimiter` enforcing global (`64`) and per-IP (`16`) connection caps, bounded-LRU (`1,024` IPs / 5-minute TTL) pre-auth failure throttling (`20`/min), and concurrent body-read caps (`8` global / `2` per caller). |
| `src/http/submit-server.ts` | `SubmitHttpServer` serving HTTP/1.1 strictly on validated private IPv4/IPv6 literals with exact routing, framing checks, security headers, strict JSON body parsing, injectable submit/status handlers, and bounded graceful shutdown. |
| `src/http/types.ts` | Typed ingress limiter snapshots/options, HTTP request metadata, handler callbacks, and submit server options. |

## Event validation and policy enforcement

| Path | Responsibility |
| --- | --- |
| `src/events/event-input.ts` | Strict standard wire event validator (`validateStandardWireEvent`) rejecting unknown/forged identity fields (`400` `EventValidationError`) and `applyCallerDefaults` merging caller defaults, generating one-shot UUIDs, tracking `customPrompt`, and monotonically upgrading `sensitive`. |
| `src/events/event-mapper.ts` | Declarative webhook mapping compiler (`compileCallerMapping`), runtime evaluator (`executeCompiledMapping`), UTF-16-safe truncation (`truncateUtf16Safe`), and authorized pipeline helper (`mapAndAuthorizeWebhookEvent`) throwing `MappingCompileError` or `400` `MappingInputError` (`invalid_mapping_input`). |
| `src/events/authorization.ts` | Caller and host policy enforcement (`authorizeEvent`) returning `AuthorizedEvent` or throwing `403` `EventPolicyError` for disallowed sources, severity, silent criticals, attachment MIME types, and conversation/prompt/project/model/modeId overrides. |
| `src/events/types.ts` | Typed wire/canonical/authorized event interfaces and sanitized `EventValidationError` (`400`) / `EventPolicyError` (`403`) classes. |

## Attachments, isolated validation, and raw storage

| Path | Responsibility |
| --- | --- |
| `src/attachments/types.ts` | Attachment limits (`2` per event, `4 MiB` decoded, `4096x4096` / `16,777,216` px, PDF max `50` pages / `2,000` objects / `8 MiB` stream / `16 MiB` total inflated / `100x` ratio / `1600px` render cap), MIME-to-extension maps, worker resource limit defaults, and typed `AttachmentValidationError` (`400`/`413`) / `AttachmentStoreError`. |
| `src/attachments/base64.ts` | Strict RFC 4648 canonical Base64 decoder (`decodeStrictBase64`, pre/post-decode size enforcement) and display-only `sanitizeDisplayFilename`. |
| `src/attachments/image-validator.ts` | Spawns isolated `node:worker_threads` validation (`validateImageInWorker`, resolving `.ts` source and compiled `.js` worker paths) with bounded timeout and V8 resource limits, plus `validateAndDecodeAttachment` / `validateAndDecodeAttachments` routing `image/png`, `image/jpeg`, and `application/pdf`. |
| `src/attachments/image-worker.ts` | Worker-thread strict binary parser for PNG (signature, chunk lengths, CRC-32, IHDR/PLTE/IDAT/IEND ordering, no trailing bytes) and JPEG (SOI, markers, SOF dimensions, SOS entropy scan, EOI, no trailing bytes), verifying real format matches declared MIME. |
| `src/attachments/pdf-validator.ts` | Spawns isolated `node:worker_threads` PDF inspection (`validatePdfInWorker`, `resolvePdfWorkerUrl` for `.ts` source and compiled `.js` builds) with bounded timeout and V8 memory resource limits. |
| `src/attachments/pdf-renderer.ts` | `PdfPageRenderer` providing bounded on-demand PDF page rendering inside isolated workers with per-`requestKey` stale-request cancellation (`pdf_render_cancelled`), `AbortSignal` support, timeout isolation, and `dispose()`. |
| `src/attachments/pdf-worker.ts` | Worker-thread PDF inspector and on-demand page renderer: validates `%PDF-1.x`/`2.0` header, `%%EOF`, cross-reference structure, object/page limits, regular and compressed `/ObjStm` streams with bounded `zlib` inflation, rejects scripts/active actions/embedded files/encryption (including hex-escaped names), and renders requested pages to self-contained RGB PNGs with a built-in 5x7 bitmap font. |
| `src/attachments/attachment-store.ts` | Isolated raw file storage strictly under `stateDir/attachments/<eventId>/<attachmentId>.<ext>` (`png`, `jpg`, `pdf`; `0700` dirs, `0600` files, `O_NOFOLLOW` symlink rejection, atomic temp+rename writes, integrity-checked `readAttachment`, and `deleteEventAttachments` cleanup). |
| `src/attachments/preview-service.ts` | Guarded host-side `AttachmentPreviewService` serving original validated PNG/JPEG previews (`getImagePreview`) and bounded on-demand PDF page PNG renders (`getPdfPagePreview`) through `InboxAccessGuard` (`attachment.read`) with per-caller/attachment render cancellation, sanitized `AttachmentPreviewError`, and `dispose()` cleanup without exposing host paths. |

## Delivery quota, idempotent retry, native delivery, and status query

| Path | Responsibility |
| --- | --- |
| `src/delivery/orca-delivery.ts` | Native Orca `notifications.show` delivery adapter (`createOrcaDeliveryAdapter`), UTF-16-safe 120-char push preview & sensitive push redaction (`buildNativeNotificationPayload`), bounded host-call timeouts (`Promise.race` / `AbortSignal`), sanitized outcome hooks, and `{ delivered: false }` remote-relay acceptance semantics. |
| `src/delivery/rate-limiter.ts` | Dual-bucket in-memory `RateLimiter` enforcing global (`10` capacity, +1 per `6s`) and per-caller (`3` capacity, +1 per `12s`) delivery quotas atomically while exposing only the smaller remaining balance under `scope: 'plugin'`. |
| `src/delivery/submission-service.ts` | `SubmissionService` coordinating validation, `(ownerId, eventKey)` deduplication, concurrent in-flight delivery sharing, failed-event retry re-authorization against stored snapshots, backlog admission caps, silent acceptance, host rate-limit/failure HTTP mapping (`429`/`503`), immediate cleanup of rate-limited one-shot rows, and allowlisted status queries (`GET /v1/notifications/<uuid>`). |
| `src/delivery/types.ts` | Typed rate-limit snapshots, delivery outcomes/adapter signature (`DeliveryResult`, `DeliveryAdapter`), status DTO, and submission service options. |

## Conversation target resolution, prompts, handoff, and re-authorization

| Path | Responsibility |
| --- | --- |
| `src/conversation/agent-launcher.ts` | Guarded `AgentLauncher` and `createOrcaAgentHostAdapter` enforcing explicit user confirmation (never auto-launching on preview or `details` mode), per-`eventId` single-flight launch concurrency control, persistent `conversationId` vs ephemeral `activeTerminalId` reuse/post-restart resume, secondary re-authorization before launch/retry, default-off validated host-local attachment path sharing, bounded host timeouts, and safe recovery actions (`check_existing`, `retry_after_check`, `start_new_after_confirm`). |
| `src/conversation/handoff-controller.ts` | Headless `HandoffController` managing confirmation dialog preview state, default-off `shareAttachments` opt-in toggle, clean cancellation, double-submit prevention, uncertain-launch check/retry, and explicit replacement after `session_lost`. |
| `src/conversation/target-resolver.ts` | Three-tier conversation target merging (`globalConfig.conversation` -> `caller.defaults.conversation` -> `event.conversation`), canonical `lstatSync`/`realpathSync` path validation with injectable `fsHooks`, global/caller allowlist enforcement, mapping-bypass rejection, and frozen `ConversationTargetSnapshot` creation. |
| `src/conversation/prompt-builder.ts` | Prompt precedence (`request` > `caller_default` > `builtin`), exact `4096` UTF-16 code unit custom prompt cap, 9-locale normalization (`en`, `zh-CN`, `ar`, `ru`, `es`, `fr`, `ja`, `ko`, `pt-BR` with `en` fallback), untrusted external event wrapping, and default-off attachment sharing (host-local path and validated MIME type only). |
| `src/conversation/reauthorization.ts` | Secondary `reauthorizeConversationLaunch(...)` verifier re-checking live config, caller/key ownership (`canAccessCallerData`), `conversation.enabled`, `allowPrompt`, mapping bypass, canonical directory swap detection, and model/mode/thinking allowlists before initial launch and failed-launch retries. |
| `src/conversation/types.ts` | Shared types, locale/limit constants, and sanitized `ConversationAuthError` class/codes. |

## Persistence and retention

| Path | Responsibility |
| --- | --- |
| `src/store/event-store.ts` | Host-isolated `node:sqlite` (`DatabaseSync`) event store (`stateDir/events.sqlite`, `0600` file mode, WAL, foreign keys), pre-delivery `'failed'` persistence with `(owner_id, idempotency_key)` idempotency, transactional backlog cap admission (`admitEvent`), immediate one-shot rate-limit cleanup (`deleteFailedOneShot`), separate delivery lifecycle vs inbox read state, persistent `conversation_sessions` tracking (`conversationId`, `activeTerminalId`, `conversationStatus`), keyset inbox listing, `getInboxStats`, snapshot-bounded `markAllInboxRead` (`asOfInboxAt`), and transactional `PRAGMA user_version` (`0 -> 1 -> 2`) migrations. |
| `src/store/retention.ts` | `sweepExpiredEvents` and `RetentionManager` enforcing 1–365 day retention (30-day default), 5-minute unaccepted one-shot cleanup with in-flight exclusions, explicit-key `'failed'` preservation, and symlink-safe attachment cleanup inside `stateDir/attachments`. |
| `src/store/types.ts` | Shared TypeScript interfaces for stored events, attachments, backlog admission results, inbox queries/cursors/stats, migration hooks, retention results, and `EventStoreError`. |

## Device access protection and real-time inbox API

| Path | Responsibility |
| --- | --- |
| `src/inbox/access-guard.ts` | `InboxAccessGuard` restricting inbox listing, detail reading, read-state mutation, attachment access, subscriptions, and conversation handoff to authorized Orca host + paired device + authorized panel/surface contexts with sanitized error codes (`http_token_forbidden`, `wrong_host`, `unauthorized_device`, `revoked_device`, `unauthorized_panel`), plus `isHttpSubmissionRouteAllowed` verifying the HTTP token route boundary. |
| `src/inbox/inbox-service.ts` | `InboxService` providing guarded keyset-paginated listing (redacting `bodyPreview` for `sensitive: true` rows), `getStats`, non-mutating `getDetail` (stripping host paths), optimistic/idempotent `markRead` / `markUnread`, filtered snapshot-bounded `markAllRead` (`asOfInboxAt`), and DTO/delta emission helpers. |
| `src/inbox/realtime-hub.ts` | `InboxRealtimeHub` managing per-boot `hostEpoch`, monotonic `changeSeq`, bounded delta history, isolated subscriptions with idempotent unsubscribe/dispose, sanitized host-internal `observeStats` status badge observer, reconnect `sync` with epoch/sequence/version-drift resync snapshots, and pure client convergence helpers (`shouldApplyEventVersion`, `reconcileInboxUpdate`, `reconcileInboxSync`). |
| `src/inbox/status-badge.ts` | `formatInboxStatusBar`, `StatusBadgeTracker`, and `INBOX_OPEN_COMMAND_ID` formatting status bar unread/critical badges strictly from numeric counts and runtime phase without exposing event content. |
| `src/inbox/list-controller.ts` | Headless `InboxListController` and `matchesLiteralSearch` driving default-unread inbox state, keyset pagination, combined filters, literal substring search, sanitized errors + retry recovery, sensitive preview redaction, and version-convergent real-time deltas/sync without marking events read. |
| `src/inbox/detail-controller.ts` | Headless `InboxDetailController` and `classifyInboxError` coordinating read-after-detail-load, retained-row stability under `filter: 'unread'`, optimistic single read/unread conflict convergence, snapshot-bounded bulk `markAllRead` (`asOfInboxAt`), responsive `split`/`narrow` navigation with exact `scrollTop` restoration, and offline/reconnect notification click recovery without ever launching an Agent. |
| `src/inbox/attachment-preview-controller.ts` | Headless `AttachmentPreviewController` managing on-demand image previews, collapsed-by-default PDF pagination with strict bounds and stale-request cancellation, bounded LRU preview cache (`16` entries / `16 MiB`), safe validated `data:` URLs, retry recovery, and immediate cache invalidation on host switch, access revocation / `403` auth errors, and event deletion. |
| `src/inbox/types.ts` | Shared TypeScript interfaces for inbox access contexts, DTOs, queries, deltas, subscription handles, sync responses, and client convergence state. |
| `src/markdown/safe-markdown.ts` | Pure TypeScript safe Markdown parser/renderer (`parseSafeMarkdown`, `renderSafeMarkdownHtml`, `renderPlainTextFallback`), strict URL sanitizer (`sanitizeMarkdownUrl`), HTML escapers (`escapeHtml`, `escapeHtmlAttribute`), and wrapping-safe logical-property stylesheet (`SAFE_MARKDOWN_CSS`). |
| `src/markdown/types.ts` | Safe Markdown AST block/inline types, render mode/fallback reasons, and default complexity limits. |
| `src/i18n/messages.ts` | Complete 9-locale UI message catalog (`UI_MESSAGES`), locale normalization (`normalizeUiLocale`), RTL direction helper (`getLocaleDirection`), safe `{param}` interpolating translator (`createTranslator`), layout/theme attributes (`getLayoutAttributes`, `normalizeUiTheme`), and accessible theme/RTL/focus stylesheet (`UI_THEME_AND_LAYOUT_CSS`). |
| `src/i18n/types.ts` | Shared TypeScript interfaces for supported UI locales, complete message key union (`UI_MESSAGE_KEYS`), themes, directions, and translator contracts. |
| `src/index.ts` | Public metadata, worker lifecycle/diagnostic, config loader, auth, HTTP ingress, event validation/authorization, attachment validation/storage, conversation target/prompt/re-authorization, delivery/rate-limiter, event store/retention, inbox access/service/realtime, safe Markdown, and i18n/theme exports compiled to `dist/`. |

## Build and quality pipeline

| Path | Responsibility |
| --- | --- |
| `package.json`, `package-lock.json` | Pins npm dependencies, Node engine (`>=22.18.0`), release file allowlist, and build/test/release scripts. |
| `tsconfig.json`, `tsconfig.build.json` | Strict TypeScript type-checking (`npm run check`) and deterministic ESM `.js` build output committed to `dist/` (`npm run build`) for direct Git-ref installation by Orca. |
| `scripts/release-dry-run.mjs` | Offline release dry-run validator checking SemVer tag, `package.json` / `orca-plugin.json` version alignment, Orca manifest format 2 rules, manifest `main` and panel `entry` presence in a clean checkout (without building), MIT `LICENSE`, and release file allowlist/blocklist without writing to external services. |
| `scripts/release-dry-run.test.mjs` | Unit tests covering valid and invalid release dry-run scenarios in isolated temporary directories. |
| `test/unit/`, `test/host/`, `test/e2e/` | Unit, host-boundary/regression (`test/host/host-boundary.test.ts`, `test/host/host-regression.test.ts`), and end-to-end smoke/security/UI/privacy regression suites (`test/e2e/pipeline-smoke.test.ts`, `test/e2e/http-security-regression.test.ts`, `test/e2e/inbox-ui-privacy-regression.test.ts`) run via Node's native test runner. |
| `docs/regression-matrix.md` | Traceable compatibility, security, reliability, and privacy regression matrix mapping requirements to automated suites, manual acceptance blockers, and reproduction commands. |
| `.github/workflows/ci.yml` | Read-only CI workflow running the no-build clean-checkout release gate, typecheck, build + committed `dist/` freshness check, unit/coverage, host tests, e2e tests, and the `CI result` gate job. |
| `.github/workflows/daily-full-test.yml` | Scheduled daily (and manual dispatch) full verification workflow invoking `ci.yml`. |
| `.github/workflows/release.yml` | Tag-triggered and manual dry-run release workflow isolated from PRs; verifies the raw checked-out Git ref without building first, verifies committed `dist/` freshness, and only the final tag-publish job requests `contents: write`. |

## User documentation and directory assets

| Path | Responsibility |
| --- | --- |
| `README.md`, `README.zh-CN.md` | Bilingual (English and Simplified Chinese) overview, feature summary, runtime requirements, quick start, documentation index, and security summary (`README.md` is included in the release allowlist). |
| `docs/configuration-and-http-guide.md`, `docs/configuration-and-http-guide.zh-CN.md` | Bilingual `schemaVersion: 2` configuration reference (`config.json` and `callers/<callerId>.json`), permission rules, token rotation/revocation, declarative webhook mapping, HTTP/1.1 API contract, rate limits, status codes, and retry patterns. |
| `docs/operations-and-troubleshooting.md`, `docs/operations-and-troubleshooting.zh-CN.md` | Bilingual runtime comparison (full Orca / Electron Serve with virtual display vs unsupported standalone `orcad`), headless push semantics, transport boundaries, install/upgrade/uninstall steps, and troubleshooting matrix. |
| `docs/architecture-and-privacy.md`, `docs/architecture-and-privacy.zh-CN.md` | Bilingual `trusted-worker` architecture, Mermaid data-flow diagram, pre-install permission disclosure, `InboxAccessGuard` boundaries, sensitive redaction, attachment isolation, secondary Agent re-authorization, and retention lifecycle. |
| `docs/directory/listing.en.md`, `docs/directory/listing.zh-CN.md` | Bilingual Orca plugin directory listing copy (tagline, summary, features, capability disclosures, runtime requirements, privacy statement, and community plugin disclaimer). |
| `docs/directory/assets/inbox-split-light.svg`, `docs/directory/assets/inbox-attachments-dark.svg`, `docs/directory/assets/agent-handoff-confirm.svg` | Synthetic, self-contained SVG screenshots for directory listings (desktop split view, dark-mode image & on-demand PDF preview, and Agent handoff confirmation dialog). |
