export const PLUGIN_METADATA = Object.freeze({
  id: 'notify-inbox',
  name: 'Orca Notify Inbox',
  version: '0.1.0',
});

export function getPluginMetadata(): Readonly<{
  id: string;
  name: string;
  version: string;
}> {
  return PLUGIN_METADATA;
}

export {
  MIN_ORCA_VERSION,
  OPTIONAL_WORKER_METHODS,
  REQUIRED_CAPABILITIES,
  REQUIRED_WORKER_METHODS,
  diagnoseRuntime,
} from './worker/diagnostics.ts';
export {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  STATUS_BAR_ITEM_ID,
  WorkerLifecycleManager,
  type WorkerLifecycleOptions,
} from './worker/lifecycle.ts';
export { activateWorker, default as activate, getActiveWorkerManager } from './worker/main.ts';
export type {
  Disposable,
  LifecyclePhase,
  ManagedListener,
  OrcaHostApiVersion,
  OrcaWorkerContext,
  RuntimeDiagnostic,
  RuntimeStatusSnapshot,
  StatusBarTone,
} from './worker/types.ts';

export {
  ATTACHMENT_MAX_BODY_BYTES,
  CallerAuthenticator,
  MAPPING_MAX_BODY_BYTES,
  STANDARD_MAX_BODY_BYTES,
  STRUCTURED_TOKEN_RE,
  canAccessCallerData,
  deriveCallerOwnerId,
  extractSingleBearerToken,
  hashSubmissionToken,
  parseStructuredToken,
  resolveCallerPolicy,
} from './auth/caller-auth.ts';
export type {
  AuthFailure,
  AuthResult,
  AuthSuccess,
  AuthenticateInput,
  AuthenticatedCaller,
  CallerIdentity,
  ParsedStructuredToken,
  ResolvedCallerConversationPolicy,
  ResolvedCallerPolicy,
} from './auth/types.ts';

export {
  DEFAULT_RETENTION_DAYS,
  MAX_CALLERS,
  MAX_CONFIG_FILE_BYTES,
  MAX_KEYS_PER_CALLER,
  MAX_PROMPT_LENGTH,
  MAX_RETENTION_DAYS,
  MAX_TAG_LENGTH,
  MAX_TAGS,
  MIN_RETENTION_DAYS,
  assertSecureDirectory,
  countUsableSubmissionKeys,
  hasUsableSubmissionCredentials,
  isKeyUsable,
  loadConfig,
  readSecureJsonFile,
} from './config/loader.ts';
export {
  DEFAULT_LISTEN_HOST,
  DEFAULT_LISTEN_PORT,
  normalizeRemoteAddress,
  parsePrivateListenHost,
  type ParsedListenHost,
} from './config/listen-address.ts';
export { StrictJsonError, parseStrictJson } from './config/strict-json.ts';
export {
  ATTACHMENT_TYPE_VALUES,
  CURRENT_SCHEMA_VERSION,
  ConfigError,
  SEVERITY_VALUES,
  type AttachmentType,
  type CallerConfig,
  type CallerConversationPolicy,
  type CallerDefaults,
  type CallerDefaultsConversation,
  type CallerKeyConfig,
  type CallerPolicy,
  type ClickBehavior,
  type ConfigErrorCode,
  type ConversationOverridesConfig,
  type GlobalConversationConfig,
  type ListenConfig,
  type LoadedConfigResult,
  type ModelOverrideConfig,
  type NotifyConfig,
  type Severity,
} from './config/types.ts';

export { EventStore } from './store/event-store.ts';
export {
  DEFAULT_RETENTION_INTERVAL_MS,
  ONE_SHOT_FAILED_RETENTION_MS,
  RetentionManager,
  assertValidRetentionDays,
  sweepExpiredEvents,
  type RetentionManagerOptions,
} from './store/retention.ts';
export {
  CONVERSATION_STATUS_VALUES,
  EVENT_STATUS_VALUES,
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
  type EventStoreErrorCode,
  type EventStoreOptions,
  type FailedBacklogCounts,
  type InboxCounts,
  type InboxCursor,
  type InboxFilters,
  type InboxListItem,
  type InboxListQuery,
  type InboxListResult,
  type InboxStats,
  type InboxUnreadBySeverity,
  type MigrationHookInfo,
  type StoredEvent,
  type SweepExpiredEventsOptions,
  type SweepResult,
  type UpdateConversationSessionInput,
} from './store/types.ts';

export {
  DEFAULT_AUTH_FAILURE_ENTRY_TTL_MS,
  DEFAULT_AUTH_FAILURE_WINDOW_MS,
  DEFAULT_MAX_AUTH_FAILURES_PER_MINUTE,
  DEFAULT_MAX_CONCURRENT_BODY_READS,
  DEFAULT_MAX_CONCURRENT_BODY_READS_PER_CALLER,
  DEFAULT_MAX_CONNECTIONS_PER_IP,
  DEFAULT_MAX_GLOBAL_CONNECTIONS,
  DEFAULT_MAX_TRACKED_IPS,
  IngressLimiter,
} from './http/ingress-limiter.ts';
export {
  DEFAULT_BODY_READ_TIMEOUT_MS,
  DEFAULT_CLOSE_TIMEOUT_MS,
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_MAX_HEADER_SIZE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  SubmitHttpServer,
  SubmitServerError,
  createSubmitServer,
  type SubmitServerErrorCode,
} from './http/submit-server.ts';
export type {
  AuthThrottleStatus,
  GetNotificationStatusHandler,
  HttpJsonResponse,
  HttpRequestMetadata,
  IngressLimiterOptions,
  IngressLimiterSnapshot,
  SubmitNotificationHandler,
  SubmitServerAddress,
  SubmitServerOptions,
} from './http/types.ts';

export { SEVERITY_RANK, authorizeEvent } from './events/authorization.ts';
export {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BASE64_LENGTH,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_FILENAME_LENGTH,
  MAX_BODY_LENGTH,
  MAX_EVENT_KEY_LENGTH,
  MAX_SOURCE_LENGTH,
  MAX_TITLE_LENGTH,
  applyCallerDefaults,
  validateStandardWireEvent,
} from './events/event-input.ts';
export {
  MAX_MAPPING_ARRAY_INDEX,
  MAX_MAPPING_FALLBACK_PATHS,
  MAX_MAPPING_PATH_LENGTH,
  MAX_MAPPING_PATH_SEGMENTS,
  MAX_MAPPING_TAG_KEYS,
  MAX_MAPPING_TAG_RULES,
  MAX_MAPPING_TEMPLATE_LENGTH,
  MAX_MAPPING_TEMPLATE_REFS,
  MAX_MAPPING_TOTAL_PATH_REFS,
  MAX_MAPPING_TRAVERSAL_OPS,
  MAX_MAPPING_VALUE_MAP_ENTRIES,
  MAX_MAPPING_VALUE_MAP_KEY_LENGTH,
  MappingCompileError,
  MappingInputError,
  compileCallerMapping,
  compileMappingPath,
  executeCompiledMapping,
  mapAndAuthorizeWebhookEvent,
  truncateUtf16Safe,
  type CompiledCallerMapping,
  type CompiledMappingPath,
  type MappingPathOp,
} from './events/event-mapper.ts';
export {
  EventPolicyError,
  EventValidationError,
  type AuthorizeEventResult,
  type AuthorizedEvent,
  type CanonicalEvent,
  type EventPolicyErrorCode,
  type EventValidationErrorCode,
  type StandardWireEvent,
  type WireAttachment,
  type WireConversationOverride,
} from './events/types.ts';

export { AttachmentStore } from './attachments/attachment-store.ts';
export { decodeStrictBase64, sanitizeDisplayFilename } from './attachments/base64.ts';
export {
  validateAndDecodeAttachment,
  validateAndDecodeAttachments,
  validateImageInWorker,
} from './attachments/image-validator.ts';
export { PdfPageRenderer } from './attachments/pdf-renderer.ts';
export {
  AttachmentPreviewError,
  AttachmentPreviewService,
  type AttachmentPreviewErrorCode,
  type AttachmentPreviewServiceOptions,
  type ImageAttachmentPreview,
  type PdfPagePreview,
  type PdfPagePreviewOptions,
} from './attachments/preview-service.ts';
export { resolvePdfWorkerUrl, validatePdfInWorker } from './attachments/pdf-validator.ts';
export {
  AttachmentStoreError,
  AttachmentValidationError,
  DEFAULT_IMAGE_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_IMAGE_WORKER_MAX_YOUNG_GEN_MB,
  DEFAULT_IMAGE_WORKER_STACK_MB,
  DEFAULT_IMAGE_WORKER_TIMEOUT_MS,
  DEFAULT_PDF_RENDER_HEIGHT,
  DEFAULT_PDF_RENDER_WIDTH,
  DEFAULT_PDF_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_PDF_WORKER_MAX_YOUNG_GEN_MB,
  DEFAULT_PDF_WORKER_STACK_MB,
  DEFAULT_PDF_WORKER_TIMEOUT_MS,
  EXTENSION_TO_MIME,
  MAX_IMAGE_HEIGHT,
  MAX_IMAGE_PIXELS,
  MAX_IMAGE_WIDTH,
  MAX_PDF_DECOMPRESSION_RATIO,
  MAX_PDF_INFLATED_STREAM_BYTES,
  MAX_PDF_OBJECTS,
  MAX_PDF_PAGES,
  MAX_PDF_RENDER_HEIGHT,
  MAX_PDF_RENDER_WIDTH,
  MAX_PDF_TOTAL_INFLATED_BYTES,
  MIME_TO_EXTENSION,
  SUPPORTED_ATTACHMENT_MIME_TYPES,
  SUPPORTED_IMAGE_MIME_TYPES,
  SUPPORTED_PDF_MIME_TYPE,
  type AttachmentStoreErrorCode,
  type AttachmentValidationErrorCode,
  type ReadAttachmentResult,
  type RenderPdfPageOptions,
  type RenderedPdfPage,
  type SupportedAttachmentMimeType,
  type SupportedImageMimeType,
  type SupportedPdfMimeType,
  type ValidateAttachmentOptions,
  type ValidateImageOptions,
  type ValidatePdfOptions,
  type ValidatedAttachment,
  type ValidatedImageMetadata,
  type ValidatedPdfMetadata,
} from './attachments/types.ts';

export {
  DEFAULT_CALLER_DELIVERY_CAPACITY,
  DEFAULT_CALLER_REFILL_INTERVAL_MS,
  DEFAULT_GLOBAL_DELIVERY_CAPACITY,
  DEFAULT_GLOBAL_REFILL_INTERVAL_MS,
  DEFAULT_MAX_TRACKED_RATE_LIMIT_CALLERS,
  RateLimiter,
} from './delivery/rate-limiter.ts';
export {
  DEFAULT_HOST_CALL_TIMEOUT_MS,
  GENERIC_SENSITIVE_PUSH_BODY,
  GENERIC_SENSITIVE_PUSH_TITLE,
  MAX_PUSH_BODY_PREVIEW_CHARS,
  buildNativeNotificationPayload,
  createOrcaDeliveryAdapter,
  type NativeNotificationPayload,
  type OrcaDeliveryOptions,
} from './delivery/orca-delivery.ts';
export {
  DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL,
  DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER,
  DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL,
  DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER,
  SubmissionService,
} from './delivery/submission-service.ts';
export type {
  DeliveryAdapter,
  DeliveryOutcome,
  DeliveryResult,
  MobileReceiptStatus,
  NotificationStatusDto,
  RateLimitConsumeResult,
  RateLimitSnapshot,
  RateLimiterOptions,
  SubmissionServiceOptions,
} from './delivery/types.ts';

export {
  AgentLauncher,
  AgentLauncherError,
  DEFAULT_AGENT_LAUNCH_TIMEOUT_MS,
  DEFAULT_AGENT_READ_TIMEOUT_MS,
  createOrcaAgentHostAdapter,
  type AgentHandoffResult,
  type AgentLaunchParams,
  type AgentLaunchResponse,
  type AgentLauncherErrorCode,
  type AgentLauncherOptions,
  type AgentReadResult,
  type AgentResumeParams,
  type AgentResumeResponse,
  type ConfirmAndLaunchInput,
  type HandoffExistingConversation,
  type HandoffPreview,
  type HandoffPreviewAttachment,
  type HandoffPreviewTarget,
  type HandoffRecoveryAction,
  type OrcaAgentHostAdapter,
  type PreviewHandoffOptions,
} from './conversation/agent-launcher.ts';
export {
  HandoffController,
  type HandoffControllerOptions,
  type HandoffControllerState,
  type HandoffDataClient,
} from './conversation/handoff-controller.ts';
export {
  buildConversationPrompt,
  normalizeConversationLocale,
} from './conversation/prompt-builder.ts';
export { reauthorizeConversationLaunch } from './conversation/reauthorization.ts';
export {
  DEFAULT_CONVERSATION_FS_HOOKS,
  normalizeSafeAbsoluteDirectoryPath,
  resolveCanonicalTargetDirectory,
  resolveConversationTarget,
  validateCustomPromptText,
  verifyModelAndOptionsAgainstConfig,
} from './conversation/target-resolver.ts';
export {
  ConversationAuthError,
  MAX_CONVERSATION_PROMPT_LENGTH,
  SUPPORTED_CONVERSATION_LOCALES,
  type BuildConversationPromptInput,
  type BuiltConversationPrompt,
  type ConversationAttachmentRef,
  type ConversationAuthErrorCode,
  type ConversationEventContent,
  type ConversationFsHooks,
  type ConversationFsStats,
  type ConversationLocale,
  type ConversationTargetOverrideInput,
  type ConversationTargetSnapshot,
  type PromptSource,
  type ReauthorizationResult,
  type ReauthorizeConversationLaunchInput,
  type ResolveConversationTargetInput,
} from './conversation/types.ts';

export {
  InboxAccessError,
  InboxAccessGuard,
  isHttpSubmissionRouteAllowed,
} from './inbox/access-guard.ts';
export {
  AttachmentPreviewController,
  DEFAULT_PREVIEW_CACHE_MAX_BYTES,
  DEFAULT_PREVIEW_CACHE_MAX_ENTRIES,
  type AttachmentCardState,
  type AttachmentPreviewClient,
  type AttachmentPreviewControllerOptions,
  type AttachmentPreviewControllerState,
  type AttachmentPreviewKind,
  type AttachmentPreviewStatus,
  type PreviewCacheStats,
} from './inbox/attachment-preview-controller.ts';
export {
  DEFAULT_SPLIT_BREAKPOINT_PX,
  InboxDetailController,
  classifyInboxError,
  type ClassifiedInboxError,
  type InboxActiveView,
  type InboxDetailControllerOptions,
  type InboxDetailDataClient,
  type InboxDetailErrorCode,
  type InboxDetailState,
  type InboxViewportMode,
  type NotificationClickTarget,
  type OpenEventOptions,
} from './inbox/detail-controller.ts';
export {
  InboxService,
  InboxServiceError,
  toInboxEventDetail,
  toInboxListItemDto,
  type InboxServiceOptions,
} from './inbox/inbox-service.ts';
export {
  DEFAULT_INBOX_PAGE_SIZE,
  InboxListController,
  matchesLiteralSearch,
  type InboxListControllerOptions,
  type InboxListDataClient,
  type InboxListFilter,
  type InboxListState,
} from './inbox/list-controller.ts';
export {
  DEFAULT_REALTIME_HISTORY_SIZE,
  InboxRealtimeHub,
  createEmptyInboxClientState,
  reconcileInboxSync,
  reconcileInboxUpdate,
  shouldApplyEventVersion,
  type InboxRealtimeHubOptions,
  type InboxStatusEventSummary,
  type InboxStatusObserver,
} from './inbox/realtime-hub.ts';
export {
  INBOX_OPEN_COMMAND_ID,
  StatusBadgeTracker,
  formatInboxStatusBar,
  type FormatInboxStatusBarInput,
  type StatusBarPresentation,
} from './inbox/status-badge.ts';
export {
  INBOX_ACCESS_ACTIONS,
  INBOX_PANEL_ID,
  INBOX_PLUGIN_ID,
  type AuthorizedInboxPrincipal,
  type InboxAccessAction,
  type InboxAccessCheckResult,
  type InboxAccessContext,
  type InboxAccessErrorCode,
  type InboxAccessGuardOptions,
  type InboxAttachmentDto,
  type InboxClientState,
  type InboxDelta,
  type InboxDeltaBase,
  type InboxDeltaListener,
  type InboxDeltaType,
  type InboxEventCreatedDelta,
  type InboxEventDeletedDelta,
  type InboxEventDetail,
  type InboxEventUpdatedDelta,
  type InboxListItemDto,
  type InboxListPage,
  type InboxMarkAllReadFilter,
  type InboxMarkAllReadResult,
  type InboxMutationResult,
  type InboxQuery,
  type InboxReadStateChangedDelta,
  type InboxResyncReason,
  type InboxResyncRequiredDelta,
  type InboxServiceErrorCode,
  type InboxStatsChangedDelta,
  type InboxSubscriptionHandle,
  type InboxSyncRequest,
  type InboxSyncResponse,
  type InboxVersionedRef,
} from './inbox/types.ts';

export {
  SAFE_MARKDOWN_CSS,
  escapeHtml,
  escapeHtmlAttribute,
  parseSafeMarkdown,
  renderPlainTextFallback,
  renderSafeMarkdownHtml,
  sanitizeMarkdownUrl,
} from './markdown/safe-markdown.ts';
export {
  ALLOWED_MARKDOWN_PROTOCOLS,
  DEFAULT_MAX_MARKDOWN_BLOCKS,
  DEFAULT_MAX_MARKDOWN_INPUT_CHARS,
  DEFAULT_MAX_MARKDOWN_INLINE_NODES,
  DEFAULT_MAX_MARKDOWN_NESTING_DEPTH,
  DEFAULT_MAX_MARKDOWN_URL_LENGTH,
  type MarkdownBlock,
  type MarkdownFallbackReason,
  type MarkdownInline,
  type MarkdownListItem,
  type MarkdownParseOptions,
  type MarkdownParseResult,
  type MarkdownRenderMode,
  type MarkdownRenderOptions,
} from './markdown/types.ts';

export {
  UI_MESSAGES,
  UI_THEME_AND_LAYOUT_CSS,
  createTranslator,
  getLayoutAttributes,
  getLocaleDirection,
  normalizeUiLocale,
  normalizeUiTheme,
} from './i18n/messages.ts';
export {
  SUPPORTED_UI_LOCALES,
  UI_MESSAGE_KEYS,
  UI_THEMES,
  type LayoutAttributes,
  type TextDirection,
  type UiLocale,
  type UiMessageCatalog,
  type UiMessageKey,
  type UiTheme,
  type UiTranslationParams,
  type UiTranslator,
} from './i18n/types.ts';
