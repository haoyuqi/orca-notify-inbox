import type { ClickBehavior, Severity } from '../config/types.ts';
import type { ConversationTarget } from '../store/types.ts';

export interface WireAttachment {
  readonly filename: string;
  readonly mimeType: string;
  readonly contentBase64: string;
}

export interface WireConversationOverride {
  readonly project?: string;
  readonly provider?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
}

export interface StandardWireEvent {
  readonly title: string;
  readonly body: string;
  readonly source?: string;
  readonly severity?: Severity;
  readonly timestamp?: string;
  readonly eventKey?: string;
  readonly sensitive?: boolean;
  readonly silent?: boolean;
  readonly tags?: readonly string[];
  readonly clickBehavior?: ClickBehavior;
  readonly conversation?: WireConversationOverride;
  readonly prompt?: string;
  readonly attachments?: readonly WireAttachment[];
}

export interface CanonicalEvent {
  readonly callerId: string;
  readonly keyId: string;
  readonly ownerId: string;
  readonly eventKey: string;
  readonly explicitEventKey: boolean;
  readonly source: string;
  readonly title: string;
  readonly body: string;
  readonly severity: Severity;
  readonly timestamp: string;
  readonly sensitive: boolean;
  readonly silent: boolean;
  readonly tags: readonly string[];
  readonly clickBehavior: ClickBehavior;
  readonly conversation?: WireConversationOverride;
  readonly prompt?: string;
  readonly customPrompt: boolean;
  readonly attachments: readonly WireAttachment[];
}

export interface AuthorizedEvent extends CanonicalEvent {
  readonly conversationTarget?: ConversationTarget;
}

export interface AuthorizeEventResult {
  readonly ok: true;
  readonly event: AuthorizedEvent;
}

export type EventValidationErrorCode = 'invalid_event';

export class EventValidationError extends Error {
  readonly status = 400 as const;
  readonly code: EventValidationErrorCode;

  constructor(message: string, code: EventValidationErrorCode = 'invalid_event') {
    super(message);
    this.name = 'EventValidationError';
    this.code = code;
  }
}

export type EventPolicyErrorCode =
  | 'policy_denied'
  | 'forbidden_source'
  | 'forbidden_severity'
  | 'forbidden_silent_critical'
  | 'forbidden_attachment'
  | 'forbidden_conversation';

export class EventPolicyError extends Error {
  readonly status = 403 as const;
  readonly code: EventPolicyErrorCode;

  constructor(code: EventPolicyErrorCode, message: string) {
    super(message);
    this.name = 'EventPolicyError';
    this.code = code;
  }
}
