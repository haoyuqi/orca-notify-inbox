import type { AuthenticatedCaller, CallerIdentity } from '../auth/types.ts';
import type { NotifyConfig, Severity } from '../config/types.ts';

export const MAX_CONVERSATION_PROMPT_LENGTH = 4_096;

export const SUPPORTED_CONVERSATION_LOCALES = [
  'en',
  'zh-CN',
  'ar',
  'ru',
  'es',
  'fr',
  'ja',
  'ko',
  'pt-BR',
] as const;

export type ConversationLocale = (typeof SUPPORTED_CONVERSATION_LOCALES)[number];

export type PromptSource = 'request' | 'caller_default' | 'builtin';

export type ConversationAuthErrorCode =
  | 'invalid_target_path'
  | 'target_not_found'
  | 'target_not_directory'
  | 'symlink_escape'
  | 'target_path_changed'
  | 'target_not_configured'
  | 'conversation_disabled'
  | 'caller_unauthorized'
  | 'project_not_allowed'
  | 'model_not_allowed'
  | 'mode_not_allowed'
  | 'thinking_option_not_allowed'
  | 'prompt_not_allowed'
  | 'mapping_bypass_rejected'
  | 'prompt_too_long'
  | 'invalid_prompt'
  | 'invalid_target_option';

export class ConversationAuthError extends Error {
  readonly code: ConversationAuthErrorCode;
  readonly status: 400 | 403;

  constructor(code: ConversationAuthErrorCode, message: string, status?: 400 | 403) {
    super(message);
    this.name = 'ConversationAuthError';
    this.code = code;
    this.status =
      status ??
      (code === 'invalid_target_path' ||
      code === 'prompt_too_long' ||
      code === 'invalid_prompt' ||
      code === 'invalid_target_option'
        ? 400
        : 403);
  }
}

export interface ConversationFsStats {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

export interface ConversationFsHooks {
  readonly lstatSync: (targetPath: string) => ConversationFsStats;
  readonly realpathSync: (targetPath: string) => string;
}

export interface ConversationTargetOverrideInput {
  readonly project?: string;
  readonly cwd?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
}

export interface ConversationTargetSnapshot {
  readonly cwd: string;
  readonly realCwd: string;
  readonly project?: string;
  readonly provider: string;
  readonly model: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly promptSource: PromptSource;
  readonly customPromptText?: string;
  readonly callerId: string;
  readonly ownerId: string;
  readonly snapshottedAt: string;
}

export interface ResolveConversationTargetInput {
  readonly globalConfig: NotifyConfig;
  readonly caller: AuthenticatedCaller;
  readonly event?: {
    readonly conversation?: ConversationTargetOverrideInput;
    readonly prompt?: string;
    readonly customPrompt?: boolean;
  };
  readonly allowedRoots?: readonly string[];
  readonly fsHooks?: ConversationFsHooks;
  readonly nowMs?: number;
}

export interface ConversationEventContent {
  readonly title: string;
  readonly body: string;
  readonly source: string;
  readonly severity: Severity;
  readonly timestamp: string;
  readonly tags?: readonly string[];
}

export interface ConversationAttachmentRef {
  readonly storedPath: string;
  readonly mimeType: string;
}

export interface BuildConversationPromptInput {
  readonly event: ConversationEventContent;
  readonly promptSource: PromptSource;
  readonly customPromptText?: string;
  readonly locale?: string;
  readonly shareAttachments?: boolean;
  readonly attachments?: readonly ConversationAttachmentRef[];
}

export interface BuiltConversationPrompt {
  readonly prompt: string;
  readonly locale: ConversationLocale;
  readonly promptSource: PromptSource;
  readonly sharedAttachmentCount: number;
}

export interface ReauthorizeConversationLaunchInput {
  readonly snapshot: ConversationTargetSnapshot;
  readonly caller: CallerIdentity;
  readonly activeConfig: NotifyConfig;
  readonly event: ConversationEventContent;
  readonly locale?: string;
  readonly shareAttachments?: boolean;
  readonly attachments?: readonly ConversationAttachmentRef[];
  readonly allowedRoots?: readonly string[];
  readonly fsHooks?: ConversationFsHooks;
  readonly nowMs?: number;
}

export type ReauthorizationResult =
  | {
      readonly ok: true;
      readonly target: ConversationTargetSnapshot;
      readonly prompt: string;
      readonly locale: ConversationLocale;
      readonly sharedAttachmentCount: number;
    }
  | {
      readonly ok: false;
      readonly code: ConversationAuthErrorCode;
      readonly status: 400 | 403;
      readonly reason: string;
    };
