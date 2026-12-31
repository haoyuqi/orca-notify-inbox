import type { ClickBehavior, Severity } from '../config/types.ts';

export const STORE_SCHEMA_VERSION = 2 as const;

export const EVENT_STATUS_VALUES = ['failed', 'accepted', 'opened'] as const;
export type EventStatus = (typeof EVENT_STATUS_VALUES)[number];

export const CONVERSATION_STATUS_VALUES = [
  'none',
  'launching',
  'active',
  'resumable',
  'uncertain',
  'failed',
] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUS_VALUES)[number];

export interface ConversationSessionState {
  readonly eventId: string;
  readonly conversationId: string | null;
  readonly activeTerminalId: string | null;
  readonly status: ConversationStatus;
  readonly updatedAt: string;
}

export interface UpdateConversationSessionInput {
  readonly conversationId?: string | null;
  readonly activeTerminalId?: string | null;
  readonly status: ConversationStatus;
  readonly updatedAt?: string | Date;
  readonly allowReplaceConversationId?: boolean;
}

export interface AttachmentMetadata {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly storedPath: string;
  readonly width?: number;
  readonly height?: number;
  readonly pageCount?: number;
}

export interface ConversationTarget {
  readonly cwd?: string;
  readonly project?: string;
  readonly provider?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
}

export interface CreateEventInput {
  readonly id?: string;
  readonly ownerId: string;
  readonly idempotencyKey: string;
  readonly explicitEventKey?: boolean;
  readonly source: string;
  readonly severity: Severity;
  readonly title: string;
  readonly body: string;
  readonly sensitive?: boolean;
  readonly silent?: boolean;
  readonly tags?: readonly string[];
  readonly clickBehavior?: ClickBehavior;
  readonly attachments?: readonly AttachmentMetadata[];
  readonly conversationId?: string | null;
  readonly conversationTarget?: ConversationTarget | null;
  readonly conversationPrompt?: string | null;
  readonly customPrompt?: boolean;
  readonly createdAt?: string | Date;
}

export interface StoredEvent {
  readonly id: string;
  readonly ownerId: string;
  readonly idempotencyKey: string;
  readonly explicitEventKey: boolean;
  readonly source: string;
  readonly severity: Severity;
  readonly title: string;
  readonly body: string;
  readonly sensitive: boolean;
  readonly silent: boolean;
  readonly tags: readonly string[];
  readonly clickBehavior: ClickBehavior;
  readonly attachments: readonly AttachmentMetadata[];
  readonly conversationId: string | null;
  readonly conversationStatus?: ConversationStatus;
  readonly activeTerminalId?: string | null;
  readonly conversationTarget: ConversationTarget | null;
  readonly conversationPrompt: string | null;
  readonly customPrompt: boolean;
  readonly createdAt: string;
  readonly status: EventStatus;
  readonly acceptedAt: string | null;
  readonly openedAt: string | null;
  readonly inboxUnread: boolean;
  readonly inboxVersion: number;
  readonly inboxAt: string | null;
}

export interface CreateEventResult {
  readonly created: boolean;
  readonly event: StoredEvent;
}

export interface AdmitEventOptions {
  readonly maxExplicitFailedPerCaller?: number;
  readonly maxExplicitFailedGlobal?: number;
  readonly maxOneShotFailedPerCaller?: number;
  readonly maxOneShotFailedGlobal?: number;
  readonly oneShotCutoffIso?: string;
  readonly inFlightEventIds?: ReadonlySet<string>;
}

export type AdmitEventResult =
  | { readonly status: 'created'; readonly event: StoredEvent }
  | { readonly status: 'existing'; readonly event: StoredEvent }
  | { readonly status: 'capacity_reached'; readonly scope: 'explicit' | 'one_shot' };

export interface FailedBacklogCounts {
  readonly explicitGlobal: number;
  readonly oneShotGlobal: number;
  readonly explicitCaller?: number;
  readonly oneShotCaller?: number;
}

export interface InboxCursor {
  readonly inboxAt: string;
  readonly id: string;
}

export interface InboxFilters {
  readonly filter?: 'all' | 'unread';
  readonly severity?: Severity;
  readonly source?: string;
  readonly ownerId?: string;
  readonly query?: string;
  readonly asOfInboxAt?: string;
}

export interface InboxListQuery extends InboxFilters {
  readonly limit?: number;
  readonly cursor?: InboxCursor;
  readonly includeSources?: boolean;
}

export interface InboxListItem {
  readonly id: string;
  readonly ownerId: string;
  readonly source: string;
  readonly title: string;
  readonly bodyPreview: string;
  readonly severity: Severity;
  readonly createdAt: string;
  readonly acceptedAt: string | null;
  readonly openedAt: string | null;
  readonly inboxAt: string;
  readonly status: 'accepted' | 'opened';
  readonly inboxUnread: boolean;
  readonly inboxVersion: number;
  readonly sensitive: boolean;
  readonly silent: boolean;
  readonly tags: readonly string[];
  readonly clickBehavior: ClickBehavior;
  readonly conversationId: string | null;
  readonly attachmentCount: number;
}

export interface InboxListResult {
  readonly items: readonly InboxListItem[];
  readonly nextCursor: InboxCursor | null;
  readonly sources?: readonly string[];
}

export interface InboxCounts {
  readonly unreadCount: number;
  readonly hasCriticalUnread: boolean;
}

export interface InboxUnreadBySeverity {
  readonly info: number;
  readonly warning: number;
  readonly error: number;
  readonly critical: number;
}

export interface InboxStats {
  readonly totalCount: number;
  readonly unreadCount: number;
  readonly unreadBySeverity: InboxUnreadBySeverity;
  readonly criticalUnread: number;
  readonly hasCriticalUnread: boolean;
  readonly sources: readonly string[];
}

export interface MigrationHookInfo {
  readonly fromVersion: number;
  readonly toVersion: number;
}

export interface EventStoreOptions {
  readonly onBeforeMigrationCommit?: (info: MigrationHookInfo) => void;
}

export type EventStoreErrorCode =
  | 'STORE_SYMLINK_REJECTED'
  | 'STORE_INSECURE_PERMISSIONS'
  | 'STORE_INVALID_PATH'
  | 'STORE_INVALID_VALUE'
  | 'STORE_UNSUPPORTED_SCHEMA'
  | 'STORE_CONVERSATION_CONFLICT'
  | 'STORE_CLOSED';

export class EventStoreError extends Error {
  readonly code: EventStoreErrorCode;

  constructor(code: EventStoreErrorCode, message: string) {
    super(message);
    this.name = 'EventStoreError';
    this.code = code;
  }
}

export interface SweepExpiredEventsOptions {
  readonly retentionDays?: number;
  readonly now?: Date | number | string;
  readonly inFlightEventIds?: ReadonlySet<string>;
}

export interface SweepResult {
  readonly deletedVisibleCount: number;
  readonly deletedOneShotFailedCount: number;
  readonly deletedAttachmentFiles: number;
  readonly skippedSymlinks: number;
  readonly cutoffIso: string;
  readonly oneShotCutoffIso: string;
}
