import {
  SUPPORTED_CONVERSATION_LOCALES,
  type ConversationLocale,
} from '../conversation/types.ts';

export const SUPPORTED_UI_LOCALES = SUPPORTED_CONVERSATION_LOCALES;
export type UiLocale = ConversationLocale;

export type TextDirection = 'ltr' | 'rtl';

export const UI_THEMES = ['light', 'dark', 'system'] as const;
export type UiTheme = (typeof UI_THEMES)[number];

export interface LayoutAttributes {
  readonly lang: UiLocale;
  readonly dir: TextDirection;
  readonly theme: UiTheme;
}

export const UI_MESSAGE_KEYS = [
  'inbox.title',
  'badge.unread',
  'badge.critical',
  'banner.critical',
  'filter.unread',
  'filter.all',
  'filter.source',
  'filter.sourceAll',
  'filter.severity',
  'filter.severityAll',
  'filter.searchLabel',
  'filter.searchPlaceholder',
  'filter.clear',
  'severity.info',
  'severity.warning',
  'severity.error',
  'severity.critical',
  'state.empty',
  'state.emptyFiltered',
  'state.loading',
  'state.loadingMore',
  'state.error',
  'state.retry',
  'state.loadMore',
  'state.refresh',
  'detail.back',
  'detail.markRead',
  'detail.markUnread',
  'detail.markAllRead',
  'detail.sensitiveNotice',
  'detail.sensitiveBadge',
  'detail.offlineNotice',
  'detail.expiredNotice',
  'detail.unauthorizedNotice',
  'detail.plainTextNotice',
  'detail.source',
  'detail.severity',
  'detail.timestamp',
  'detail.tags',
  'detail.readStatus',
  'detail.unreadStatus',
  'detail.openExternalLink',
  'detail.imageBlocked',
  'attachment.sectionTitle',
  'attachment.open',
  'attachment.preview',
  'attachment.pdfPreview',
  'attachment.pdfOpenExternal',
  'attachment.previewUnavailable',
  'attachment.sizeBytes',
  'attachment.count',
  'attachment.empty',
  'agent.investigate',
  'agent.openConversation',
  'agent.confirmTitle',
  'agent.confirmBody',
  'agent.confirmStart',
  'agent.confirmCancel',
  'agent.shareAttachmentsLabel',
  'agent.reusingConversation',
  'agent.targetProject',
  'agent.targetModel',
  'agent.launching',
  'agent.launchFailed',
  'a11y.themeLight',
  'a11y.themeDark',
  'a11y.themeSystem',
  'a11y.unreadIndicator',
  'a11y.criticalIndicator',
] as const;

export type UiMessageKey = (typeof UI_MESSAGE_KEYS)[number];

export type UiMessageCatalog = Readonly<Record<UiMessageKey, string>>;

export type UiTranslationParams = Readonly<Record<string, string | number | boolean>>;

export interface UiTranslator {
  readonly locale: UiLocale;
  readonly dir: TextDirection;
  t(key: UiMessageKey, params?: UiTranslationParams): string;
}
