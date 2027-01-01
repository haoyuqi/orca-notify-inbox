export const PLUGIN_METADATA = Object.freeze({
    id: 'notify-inbox',
    name: 'Orca Notify Inbox',
    version: '0.1.0',
});
export function getPluginMetadata() {
    return PLUGIN_METADATA;
}
export { MIN_ORCA_VERSION, OPTIONAL_WORKER_METHODS, REQUIRED_CAPABILITIES, REQUIRED_WORKER_METHODS, diagnoseRuntime, } from "./worker/diagnostics.js";
export { DEFAULT_HEARTBEAT_INTERVAL_MS, STATUS_BAR_ITEM_ID, WorkerLifecycleManager, } from "./worker/lifecycle.js";
export { activateWorker, default as activate, getActiveWorkerManager } from "./worker/main.js";
export { ATTACHMENT_MAX_BODY_BYTES, CallerAuthenticator, MAPPING_MAX_BODY_BYTES, STANDARD_MAX_BODY_BYTES, STRUCTURED_TOKEN_RE, canAccessCallerData, deriveCallerOwnerId, extractSingleBearerToken, hashSubmissionToken, parseStructuredToken, resolveCallerPolicy, } from "./auth/caller-auth.js";
export { DEFAULT_RETENTION_DAYS, MAX_CALLERS, MAX_CONFIG_FILE_BYTES, MAX_KEYS_PER_CALLER, MAX_PROMPT_LENGTH, MAX_RETENTION_DAYS, MAX_TAG_LENGTH, MAX_TAGS, MIN_RETENTION_DAYS, assertSecureDirectory, countUsableSubmissionKeys, hasUsableSubmissionCredentials, isKeyUsable, loadConfig, readSecureJsonFile, } from "./config/loader.js";
export { DEFAULT_LISTEN_HOST, DEFAULT_LISTEN_PORT, normalizeRemoteAddress, parsePrivateListenHost, } from "./config/listen-address.js";
export { StrictJsonError, parseStrictJson } from "./config/strict-json.js";
export { ATTACHMENT_TYPE_VALUES, CURRENT_SCHEMA_VERSION, ConfigError, SEVERITY_VALUES, } from "./config/types.js";
export { EventStore } from "./store/event-store.js";
export { DEFAULT_RETENTION_INTERVAL_MS, ONE_SHOT_FAILED_RETENTION_MS, RetentionManager, assertValidRetentionDays, sweepExpiredEvents, } from "./store/retention.js";
export { CONVERSATION_STATUS_VALUES, EVENT_STATUS_VALUES, EventStoreError, STORE_SCHEMA_VERSION, } from "./store/types.js";
export { DEFAULT_AUTH_FAILURE_ENTRY_TTL_MS, DEFAULT_AUTH_FAILURE_WINDOW_MS, DEFAULT_MAX_AUTH_FAILURES_PER_MINUTE, DEFAULT_MAX_CONCURRENT_BODY_READS, DEFAULT_MAX_CONCURRENT_BODY_READS_PER_CALLER, DEFAULT_MAX_CONNECTIONS_PER_IP, DEFAULT_MAX_GLOBAL_CONNECTIONS, DEFAULT_MAX_TRACKED_IPS, IngressLimiter, } from "./http/ingress-limiter.js";
export { DEFAULT_BODY_READ_TIMEOUT_MS, DEFAULT_CLOSE_TIMEOUT_MS, DEFAULT_HEADERS_TIMEOUT_MS, DEFAULT_KEEP_ALIVE_TIMEOUT_MS, DEFAULT_MAX_HEADER_SIZE_BYTES, DEFAULT_REQUEST_TIMEOUT_MS, SubmitHttpServer, SubmitServerError, createSubmitServer, } from "./http/submit-server.js";
export { SEVERITY_RANK, authorizeEvent } from "./events/authorization.js";
export { MAX_ATTACHMENTS, MAX_ATTACHMENT_BASE64_LENGTH, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_FILENAME_LENGTH, MAX_BODY_LENGTH, MAX_EVENT_KEY_LENGTH, MAX_SOURCE_LENGTH, MAX_TITLE_LENGTH, applyCallerDefaults, validateStandardWireEvent, } from "./events/event-input.js";
export { MAX_MAPPING_ARRAY_INDEX, MAX_MAPPING_FALLBACK_PATHS, MAX_MAPPING_PATH_LENGTH, MAX_MAPPING_PATH_SEGMENTS, MAX_MAPPING_TAG_KEYS, MAX_MAPPING_TAG_RULES, MAX_MAPPING_TEMPLATE_LENGTH, MAX_MAPPING_TEMPLATE_REFS, MAX_MAPPING_TOTAL_PATH_REFS, MAX_MAPPING_TRAVERSAL_OPS, MAX_MAPPING_VALUE_MAP_ENTRIES, MAX_MAPPING_VALUE_MAP_KEY_LENGTH, MappingCompileError, MappingInputError, compileCallerMapping, compileMappingPath, executeCompiledMapping, mapAndAuthorizeWebhookEvent, truncateUtf16Safe, } from "./events/event-mapper.js";
export { EventPolicyError, EventValidationError, } from "./events/types.js";
export { AttachmentStore } from "./attachments/attachment-store.js";
export { decodeStrictBase64, sanitizeDisplayFilename } from "./attachments/base64.js";
export { validateAndDecodeAttachment, validateAndDecodeAttachments, validateImageInWorker, } from "./attachments/image-validator.js";
export { PdfPageRenderer } from "./attachments/pdf-renderer.js";
export { AttachmentPreviewError, AttachmentPreviewService, } from "./attachments/preview-service.js";
export { resolvePdfWorkerUrl, validatePdfInWorker } from "./attachments/pdf-validator.js";
export { AttachmentStoreError, AttachmentValidationError, DEFAULT_IMAGE_WORKER_MAX_OLD_GEN_MB, DEFAULT_IMAGE_WORKER_MAX_YOUNG_GEN_MB, DEFAULT_IMAGE_WORKER_STACK_MB, DEFAULT_IMAGE_WORKER_TIMEOUT_MS, DEFAULT_PDF_RENDER_HEIGHT, DEFAULT_PDF_RENDER_WIDTH, DEFAULT_PDF_WORKER_MAX_OLD_GEN_MB, DEFAULT_PDF_WORKER_MAX_YOUNG_GEN_MB, DEFAULT_PDF_WORKER_STACK_MB, DEFAULT_PDF_WORKER_TIMEOUT_MS, EXTENSION_TO_MIME, MAX_IMAGE_HEIGHT, MAX_IMAGE_PIXELS, MAX_IMAGE_WIDTH, MAX_PDF_DECOMPRESSION_RATIO, MAX_PDF_INFLATED_STREAM_BYTES, MAX_PDF_OBJECTS, MAX_PDF_PAGES, MAX_PDF_RENDER_HEIGHT, MAX_PDF_RENDER_WIDTH, MAX_PDF_TOTAL_INFLATED_BYTES, MIME_TO_EXTENSION, SUPPORTED_ATTACHMENT_MIME_TYPES, SUPPORTED_IMAGE_MIME_TYPES, SUPPORTED_PDF_MIME_TYPE, } from "./attachments/types.js";
export { DEFAULT_CALLER_DELIVERY_CAPACITY, DEFAULT_CALLER_REFILL_INTERVAL_MS, DEFAULT_GLOBAL_DELIVERY_CAPACITY, DEFAULT_GLOBAL_REFILL_INTERVAL_MS, DEFAULT_MAX_TRACKED_RATE_LIMIT_CALLERS, RateLimiter, } from "./delivery/rate-limiter.js";
export { DEFAULT_HOST_CALL_TIMEOUT_MS, GENERIC_SENSITIVE_PUSH_BODY, GENERIC_SENSITIVE_PUSH_TITLE, MAX_PUSH_BODY_PREVIEW_CHARS, buildNativeNotificationPayload, createOrcaDeliveryAdapter, } from "./delivery/orca-delivery.js";
export { DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL, DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER, DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL, DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER, SubmissionService, } from "./delivery/submission-service.js";
export { AgentLauncher, AgentLauncherError, DEFAULT_AGENT_LAUNCH_TIMEOUT_MS, DEFAULT_AGENT_READ_TIMEOUT_MS, createOrcaAgentHostAdapter, } from "./conversation/agent-launcher.js";
export { HandoffController, } from "./conversation/handoff-controller.js";
export { buildConversationPrompt, normalizeConversationLocale, } from "./conversation/prompt-builder.js";
export { reauthorizeConversationLaunch } from "./conversation/reauthorization.js";
export { DEFAULT_CONVERSATION_FS_HOOKS, normalizeSafeAbsoluteDirectoryPath, resolveCanonicalTargetDirectory, resolveConversationTarget, validateCustomPromptText, verifyModelAndOptionsAgainstConfig, } from "./conversation/target-resolver.js";
export { ConversationAuthError, MAX_CONVERSATION_PROMPT_LENGTH, SUPPORTED_CONVERSATION_LOCALES, } from "./conversation/types.js";
export { InboxAccessError, InboxAccessGuard, isHttpSubmissionRouteAllowed, } from "./inbox/access-guard.js";
export { AttachmentPreviewController, DEFAULT_PREVIEW_CACHE_MAX_BYTES, DEFAULT_PREVIEW_CACHE_MAX_ENTRIES, } from "./inbox/attachment-preview-controller.js";
export { DEFAULT_SPLIT_BREAKPOINT_PX, InboxDetailController, classifyInboxError, } from "./inbox/detail-controller.js";
export { InboxService, InboxServiceError, toInboxEventDetail, toInboxListItemDto, } from "./inbox/inbox-service.js";
export { DEFAULT_INBOX_PAGE_SIZE, InboxListController, matchesLiteralSearch, } from "./inbox/list-controller.js";
export { DEFAULT_REALTIME_HISTORY_SIZE, InboxRealtimeHub, createEmptyInboxClientState, reconcileInboxSync, reconcileInboxUpdate, shouldApplyEventVersion, } from "./inbox/realtime-hub.js";
export { INBOX_OPEN_COMMAND_ID, StatusBadgeTracker, formatInboxStatusBar, } from "./inbox/status-badge.js";
export { INBOX_ACCESS_ACTIONS, INBOX_PANEL_ID, INBOX_PLUGIN_ID, } from "./inbox/types.js";
export { SAFE_MARKDOWN_CSS, escapeHtml, escapeHtmlAttribute, parseSafeMarkdown, renderPlainTextFallback, renderSafeMarkdownHtml, sanitizeMarkdownUrl, } from "./markdown/safe-markdown.js";
export { ALLOWED_MARKDOWN_PROTOCOLS, DEFAULT_MAX_MARKDOWN_BLOCKS, DEFAULT_MAX_MARKDOWN_INPUT_CHARS, DEFAULT_MAX_MARKDOWN_INLINE_NODES, DEFAULT_MAX_MARKDOWN_NESTING_DEPTH, DEFAULT_MAX_MARKDOWN_URL_LENGTH, } from "./markdown/types.js";
export { UI_MESSAGES, UI_THEME_AND_LAYOUT_CSS, createTranslator, getLayoutAttributes, getLocaleDirection, normalizeUiLocale, normalizeUiTheme, } from "./i18n/messages.js";
export { SUPPORTED_UI_LOCALES, UI_MESSAGE_KEYS, UI_THEMES, } from "./i18n/types.js";
