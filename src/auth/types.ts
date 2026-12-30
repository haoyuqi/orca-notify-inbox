import type {
  AttachmentType,
  CallerDefaults,
  Severity,
} from '../config/types.ts';

export interface ParsedStructuredToken {
  readonly keyId: string;
  readonly secret: string;
}

export interface ResolvedCallerConversationPolicy {
  readonly enabled: boolean;
  readonly allowPrompt?: boolean;
  readonly allowedProjects?: readonly string[];
  readonly allowedModels?: readonly string[];
  readonly allowedModeIds?: readonly string[];
}

export interface ResolvedCallerPolicy {
  readonly allowedSources: readonly string[];
  readonly allowAttachments: boolean;
  readonly allowedAttachmentTypes: readonly AttachmentType[];
  readonly maxSeverity: Severity;
  readonly requireSensitive: boolean;
  readonly allowSilentCritical: boolean;
  readonly conversation: ResolvedCallerConversationPolicy;
}

export interface CallerIdentity {
  readonly callerId: string;
  readonly keyId: string;
  readonly ownerId: string;
}

export interface AuthenticatedCaller extends CallerIdentity {
  readonly policy: ResolvedCallerPolicy;
  readonly defaults?: CallerDefaults;
  readonly mapping?: Readonly<Record<string, unknown>>;
  readonly maxBodyBytes: number;
}

export interface AuthenticateInput {
  readonly authorizationHeader: string | string[] | undefined;
  readonly nowMs?: number;
}

export interface AuthSuccess {
  readonly ok: true;
  readonly callerId: string;
  readonly keyId: string;
  readonly ownerId: string;
  readonly caller: AuthenticatedCaller;
}

export interface AuthFailure {
  readonly ok: false;
  readonly status: 401;
  readonly error: 'unauthorized';
}

export type AuthResult = AuthSuccess | AuthFailure;
