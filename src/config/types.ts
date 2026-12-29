export const CURRENT_SCHEMA_VERSION = 2 as const;

export const SEVERITY_VALUES = ['info', 'warning', 'error', 'critical'] as const;
export type Severity = (typeof SEVERITY_VALUES)[number];

export const ATTACHMENT_TYPE_VALUES = ['image/png', 'image/jpeg', 'application/pdf'] as const;
export type AttachmentType = (typeof ATTACHMENT_TYPE_VALUES)[number];

export type ClickBehavior = 'details' | 'conversation';

export interface ListenConfig {
  readonly host: string;
  readonly port: number;
  readonly family: 4 | 6;
}

export interface GlobalConversationConfig {
  readonly cwd: string;
  readonly provider: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
}

export interface ModelOverrideConfig {
  readonly modeIds?: readonly string[];
  readonly thinkingOptionIds?: readonly string[];
}

export interface ConversationOverridesConfig {
  readonly projects?: Readonly<Record<string, string>>;
  readonly models?: Readonly<Record<string, ModelOverrideConfig>>;
}

export interface CallerKeyConfig {
  readonly id: string;
  readonly tokenHash: string;
  readonly legacy?: true;
  readonly expiresAt?: string;
  readonly revokedAt?: string;
}

export interface CallerConversationPolicy {
  readonly enabled: boolean;
  readonly allowPrompt?: boolean;
  readonly allowedProjects?: readonly string[];
  readonly allowedModels?: readonly string[];
  readonly allowedModeIds?: readonly string[];
}

export interface CallerPolicy {
  readonly allowedSources?: readonly string[];
  readonly allowAttachments?: boolean;
  readonly allowedAttachmentTypes?: readonly AttachmentType[];
  readonly maxSeverity?: Severity;
  readonly requireSensitive?: boolean;
  readonly allowSilentCritical?: boolean;
  readonly conversation?: CallerConversationPolicy;
}

export interface CallerDefaultsConversation {
  readonly project?: string;
  readonly provider?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
}

export interface CallerDefaults {
  readonly source?: string;
  readonly severity?: Severity;
  readonly sensitive?: boolean;
  readonly silent?: boolean;
  readonly tags?: readonly string[];
  readonly clickBehavior?: ClickBehavior;
  readonly conversation?: CallerDefaultsConversation;
  readonly prompt?: string;
}

export interface CallerConfig {
  readonly schemaVersion: typeof CURRENT_SCHEMA_VERSION;
  readonly enabled: boolean;
  readonly keys: readonly CallerKeyConfig[];
  readonly policy?: CallerPolicy;
  readonly defaults?: CallerDefaults;
  readonly mapping?: Readonly<Record<string, unknown>>;
}

export interface NotifyConfig {
  readonly schemaVersion: typeof CURRENT_SCHEMA_VERSION;
  readonly listen: ListenConfig;
  readonly retentionDays: number;
  readonly conversation?: GlobalConversationConfig;
  readonly conversationOverrides?: ConversationOverridesConfig;
  readonly callers: Readonly<Record<string, CallerConfig>>;
}

export interface LoadedConfigResult {
  readonly config: NotifyConfig;
  readonly shouldListen: boolean;
  readonly usableKeyCount: number;
  readonly callerCount: number;
}

export type ConfigErrorCode =
  | 'CONFIG_NOT_FOUND'
  | 'CONFIG_INSECURE_PERMISSIONS'
  | 'CONFIG_SYMLINK_REJECTED'
  | 'CONFIG_FILE_TOO_LARGE'
  | 'CONFIG_TOO_MANY_CALLERS'
  | 'CONFIG_INVALID_JSON'
  | 'CONFIG_DUPLICATE_FIELD'
  | 'CONFIG_FORBIDDEN_KEY'
  | 'CONFIG_INVALID_VERSION'
  | 'CONFIG_UNKNOWN_FIELD'
  | 'CONFIG_INVALID_VALUE'
  | 'CONFIG_DANGEROUS_PATH'
  | 'CONFIG_DUPLICATE_KEY_ID'
  | 'CONFIG_DUPLICATE_TOKEN_HASH';

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;

  constructor(code: ConfigErrorCode, message: string) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}
