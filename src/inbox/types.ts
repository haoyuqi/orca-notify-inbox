import type { ClickBehavior, Severity } from '../config/types.ts';
import type { ConversationTarget, InboxCursor, InboxStats } from '../store/types.ts';
import type { Disposable } from '../worker/types.ts';

export const INBOX_PLUGIN_ID = 'notify-inbox' as const;
export const INBOX_PANEL_ID = 'inbox' as const;

export const INBOX_ACCESS_ACTIONS = [
  'inbox.list',
  'inbox.stats',
  'inbox.detail',
  'inbox.mark_read',
  'inbox.mark_unread',
  'inbox.mark_all_read',
  'inbox.subscribe',
  'inbox.unsubscribe',
  'inbox.sync',
  'attachment.read',
  'conversation.open',
] as const;

export type InboxAccessAction = (typeof INBOX_ACCESS_ACTIONS)[number];

export type InboxAccessErrorCode =
  | 'http_token_forbidden'
  | 'wrong_host'
  | 'unauthorized_device'
  | 'revoked_device'
  | 'unauthorized_panel';

export interface InboxAccessContext {
  readonly authKind?: 'orca_device' | 'http_token' | (string & {});
  readonly hostId?: string;
  readonly deviceId?: string;
  readonly sessionId?: string;
  readonly paired?: boolean;
  readonly revoked?: boolean;
  readonly pluginId?: string;
  readonly panelId?: string;
  readonly surface?: string;
  readonly bearerToken?: string;
  readonly callerToken?: string;
  readonly authorizationHeader?: string;
  readonly callerId?: string;
}

export interface InboxAccessGuardOptions {
  readonly hostId: string;
  readonly pluginId?: string;
  readonly panelId?: string;
  readonly authorizedHostSurfaces?: readonly string[];
  readonly pairedDeviceIds?: readonly string[];
  readonly revokedDeviceIds?: readonly string[];
  readonly revokedSessionIds?: readonly string[];
  readonly isDevicePaired?: (deviceId: string) => boolean;
  readonly isDeviceRevoked?: (deviceId: string, sessionId?: string) => boolean;
}

export interface AuthorizedInboxPrincipal {
  readonly hostId: string;
  readonly deviceId: string;
  readonly sessionId: string | null;
  readonly pluginId: string;
  readonly panelId: string | null;
  readonly surface: string | null;
  readonly action: InboxAccessAction;
}

export type InboxAccessCheckResult =
  | { readonly ok: true; readonly principal: AuthorizedInboxPrincipal }
  | { readonly ok: false; readonly status: 403; readonly error: InboxAccessErrorCode };

export type InboxServiceErrorCode = 'not_found' | 'invalid_argument' | 'invalid_cursor';

export interface InboxListItemDto {
  readonly id: string;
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

export interface InboxAttachmentDto {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly width?: number;
  readonly height?: number;
  readonly pageCount?: number;
}

export interface InboxEventDetail {
  readonly id: string;
  readonly source: string;
  readonly title: string;
  readonly body: string;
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
  readonly conversationTarget: Omit<ConversationTarget, 'cwd'> | null;
  readonly conversationPrompt: string | null;
  readonly customPrompt: boolean;
  readonly attachments: readonly InboxAttachmentDto[];
}

export interface InboxQuery {
  readonly filter?: 'all' | 'unread';
  readonly source?: string;
  readonly severity?: Severity;
  readonly search?: string;
  readonly limit?: number;
  readonly cursor?: InboxCursor | null;
}

export interface InboxListPage {
  readonly items: readonly InboxListItemDto[];
  readonly nextCursor: InboxCursor | null;
  readonly hostEpoch: string;
  readonly currentSeq: number;
}

export interface InboxMarkAllReadFilter {
  readonly source?: string;
  readonly severity?: Severity;
  readonly search?: string;
  readonly asOfInboxAt?: string;
}

export interface InboxMutationResult {
  readonly updated: boolean;
  readonly conflict: boolean;
  readonly event: InboxEventDetail;
  readonly hostEpoch: string;
  readonly changeSeq: number | null;
  readonly stats: InboxStats;
}

export interface InboxMarkAllReadResult {
  readonly updatedCount: number;
  readonly updatedIds: readonly string[];
  readonly hostEpoch: string;
  readonly changeSeq: number | null;
  readonly stats: InboxStats;
}

export type InboxDeltaType =
  | 'event_created'
  | 'event_updated'
  | 'read_state_changed'
  | 'event_deleted'
  | 'stats_changed'
  | 'resync_required';

export type InboxResyncReason =
  | 'epoch_changed'
  | 'sequence_expired'
  | 'invalid_sequence'
  | 'version_drift'
  | 'history_overflow'
  | 'hub_reset';

export interface InboxDeltaBase {
  readonly type: InboxDeltaType;
  readonly hostEpoch: string;
  readonly seq: number;
  readonly timestamp: string;
}

export interface InboxEventCreatedDelta extends InboxDeltaBase {
  readonly type: 'event_created';
  readonly eventId: string;
  readonly inboxVersion: number;
  readonly item: InboxListItemDto;
}

export interface InboxEventUpdatedDelta extends InboxDeltaBase {
  readonly type: 'event_updated';
  readonly eventId: string;
  readonly inboxVersion: number;
  readonly item: InboxListItemDto;
}

export interface InboxReadStateChangedDelta extends InboxDeltaBase {
  readonly type: 'read_state_changed';
  readonly eventId: string;
  readonly inboxVersion: number;
  readonly inboxUnread: boolean;
  readonly item?: InboxListItemDto;
}

export interface InboxEventDeletedDelta extends InboxDeltaBase {
  readonly type: 'event_deleted';
  readonly eventId: string;
  readonly inboxVersion: number;
}

export interface InboxStatsChangedDelta extends InboxDeltaBase {
  readonly type: 'stats_changed';
  readonly stats: InboxStats;
}

export interface InboxResyncRequiredDelta extends InboxDeltaBase {
  readonly type: 'resync_required';
  readonly reason: InboxResyncReason;
  readonly stats?: InboxStats;
}

export type InboxDelta =
  | InboxEventCreatedDelta
  | InboxEventUpdatedDelta
  | InboxReadStateChangedDelta
  | InboxEventDeletedDelta
  | InboxStatsChangedDelta
  | InboxResyncRequiredDelta;

export type InboxDeltaListener = (delta: InboxDelta) => void | Promise<void>;

export interface InboxSubscriptionHandle extends Disposable {
  readonly subscriptionId: string;
  readonly hostEpoch: string;
  readonly currentSeq: number;
  dispose(): void;
}

export interface InboxSyncRequest {
  readonly hostEpoch?: string;
  readonly sinceSeq?: number;
  readonly knownVersions?: Readonly<Record<string, number>>;
}

export type InboxSyncResponse =
  | {
      readonly resyncRequired: false;
      readonly hostEpoch: string;
      readonly currentSeq: number;
      readonly deltas: readonly InboxDelta[];
      readonly stats: InboxStats;
    }
  | {
      readonly resyncRequired: true;
      readonly reason: Exclude<InboxResyncReason, 'history_overflow' | 'hub_reset'>;
      readonly hostEpoch: string;
      readonly currentSeq: number;
      readonly stats: InboxStats;
      readonly snapshot: readonly InboxListItemDto[];
    };

export interface InboxVersionedRef {
  readonly hostEpoch: string;
  readonly inboxVersion: number;
}

export interface InboxClientState {
  readonly hostEpoch: string | null;
  readonly lastSeq: number;
  readonly items: Readonly<Record<string, InboxListItemDto>>;
  readonly versions: Readonly<Record<string, number>>;
  readonly deletedVersions: Readonly<Record<string, number>>;
  readonly stats: InboxStats | null;
  readonly needsResync: boolean;
}
