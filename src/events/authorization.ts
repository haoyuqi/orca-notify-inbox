import type { AuthenticatedCaller, ResolvedCallerPolicy } from '../auth/types.ts';
import type { NotifyConfig, Severity } from '../config/types.ts';
import type { ConversationTarget } from '../store/types.ts';
import {
  EventPolicyError,
  type AuthorizeEventResult,
  type AuthorizedEvent,
  type CanonicalEvent,
} from './types.ts';

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = Object.freeze({
  info: 0,
  warning: 1,
  error: 2,
  critical: 3,
});

function areAttachmentsAllowed(
  policy: ResolvedCallerPolicy,
  attachments: CanonicalEvent['attachments'],
): boolean {
  if (attachments.length === 0) {
    return true;
  }
  if (!policy.allowAttachments || policy.allowedAttachmentTypes.length === 0) {
    return false;
  }
  return attachments.every((attachment) =>
    (policy.allowedAttachmentTypes as readonly string[]).includes(attachment.mimeType),
  );
}

function resolveAndAuthorizeConversation(
  event: CanonicalEvent,
  policy: ResolvedCallerPolicy,
  globalConfig?: NotifyConfig,
): ConversationTarget | undefined {
  const convPolicy = policy.conversation;
  const hasConversationRequest =
    event.clickBehavior === 'conversation' ||
    event.conversation !== undefined ||
    event.prompt !== undefined ||
    event.customPrompt;

  if (!hasConversationRequest) {
    return undefined;
  }

  if (!convPolicy.enabled) {
    throw new EventPolicyError('forbidden_conversation', 'Conversation handoff is not enabled for this caller');
  }

  if (event.customPrompt && convPolicy.allowPrompt !== true) {
    throw new EventPolicyError('forbidden_conversation', 'Custom prompt is not allowed for this caller');
  }

  const requested = event.conversation;
  const effectiveProject = requested?.project;
  const globalConv = globalConfig?.conversation;
  const effectiveProvider = requested?.provider ?? globalConv?.provider;
  const providerChangedFromGlobal = Boolean(
    globalConv?.provider !== undefined &&
      effectiveProvider !== undefined &&
      effectiveProvider !== globalConv.provider,
  );
  const effectiveModeId = requested?.modeId ?? (providerChangedFromGlobal ? undefined : globalConv?.modeId);
  const effectiveThinkingOptionId =
    requested?.thinkingOptionId ?? (providerChangedFromGlobal ? undefined : globalConv?.thinkingOptionId);

  if (convPolicy.allowedProjects !== undefined) {
    if (effectiveProject === undefined || !convPolicy.allowedProjects.includes(effectiveProject)) {
      throw new EventPolicyError('forbidden_conversation', 'Requested conversation project is not allowed');
    }
  }

  if (convPolicy.allowedModels !== undefined) {
    if (effectiveProvider === undefined || !convPolicy.allowedModels.includes(effectiveProvider)) {
      throw new EventPolicyError('forbidden_conversation', 'Requested conversation model is not allowed');
    }
  }

  if (convPolicy.allowedModeIds !== undefined) {
    if (effectiveModeId === undefined || !convPolicy.allowedModeIds.includes(effectiveModeId)) {
      throw new EventPolicyError('forbidden_conversation', 'Requested conversation modeId is not allowed');
    }
  }

  if (!globalConfig) {
    return undefined;
  }

  const projects = globalConfig.conversationOverrides?.projects;
  let resolvedCwd: string | undefined;
  if (effectiveProject !== undefined) {
    if (!projects || !Object.hasOwn(projects, effectiveProject)) {
      throw new EventPolicyError('forbidden_conversation', 'Requested project is not configured on host');
    }
    resolvedCwd = projects[effectiveProject];
  } else {
    resolvedCwd = globalConv?.cwd;
  }

  if (!resolvedCwd) {
    throw new EventPolicyError('forbidden_conversation', 'No host conversation working directory is configured');
  }

  if (effectiveProvider === undefined) {
    throw new EventPolicyError('forbidden_conversation', 'No host conversation provider is configured');
  }

  const modelOverrides = globalConfig.conversationOverrides?.models;
  const isGlobalDefaultProvider = effectiveProvider === globalConv?.provider;
  const modelSpec =
    modelOverrides && Object.hasOwn(modelOverrides, effectiveProvider)
      ? modelOverrides[effectiveProvider]
      : undefined;

  if (!isGlobalDefaultProvider && !modelSpec) {
    throw new EventPolicyError('forbidden_conversation', 'Requested provider is not configured on host');
  }

  if (requested?.modeId !== undefined) {
    const allowedByDefault = isGlobalDefaultProvider && requested.modeId === globalConv?.modeId;
    const allowedByOverride = modelSpec?.modeIds?.includes(requested.modeId) === true;
    if (!allowedByDefault && !allowedByOverride) {
      throw new EventPolicyError('forbidden_conversation', 'Requested modeId is not allowed for provider');
    }
  }

  if (requested?.thinkingOptionId !== undefined) {
    const allowedByDefault = isGlobalDefaultProvider && requested.thinkingOptionId === globalConv?.thinkingOptionId;
    const allowedByOverride = modelSpec?.thinkingOptionIds?.includes(requested.thinkingOptionId) === true;
    if (!allowedByDefault && !allowedByOverride) {
      throw new EventPolicyError('forbidden_conversation', 'Requested thinkingOptionId is not allowed for provider');
    }
  }

  return {
    cwd: resolvedCwd,
    ...(effectiveProject !== undefined ? { project: effectiveProject } : {}),
    provider: effectiveProvider,
    ...(effectiveModeId !== undefined ? { modeId: effectiveModeId } : {}),
    ...(effectiveThinkingOptionId !== undefined ? { thinkingOptionId: effectiveThinkingOptionId } : {}),
  };
}

export function authorizeEvent(
  canonicalEvent: CanonicalEvent,
  caller: AuthenticatedCaller,
  globalConfig?: NotifyConfig,
): AuthorizeEventResult {
  const { policy } = caller;

  if (!policy.allowedSources.includes(canonicalEvent.source)) {
    throw new EventPolicyError('forbidden_source', 'Event source is not allowed for this caller');
  }

  if (SEVERITY_RANK[canonicalEvent.severity] > SEVERITY_RANK[policy.maxSeverity]) {
    throw new EventPolicyError('forbidden_severity', 'Event severity exceeds caller policy limit');
  }

  if (canonicalEvent.silent && canonicalEvent.severity === 'critical' && !policy.allowSilentCritical) {
    throw new EventPolicyError(
      'forbidden_silent_critical',
      'Silent critical notifications are not allowed for this caller',
    );
  }

  if (!areAttachmentsAllowed(policy, canonicalEvent.attachments)) {
    throw new EventPolicyError(
      'forbidden_attachment',
      'Attachments or attachment MIME type are not allowed for this caller',
    );
  }

  const conversationTarget = resolveAndAuthorizeConversation(canonicalEvent, policy, globalConfig);

  // Monotonic upgrade: policy.requireSensitive can force sensitive=true, never downgrade.
  const sensitive = policy.requireSensitive || canonicalEvent.sensitive;

  const authorizedEvent: AuthorizedEvent = {
    ...canonicalEvent,
    sensitive,
    ...(conversationTarget !== undefined ? { conversationTarget } : {}),
  };

  return {
    ok: true,
    event: authorizedEvent,
  };
}
