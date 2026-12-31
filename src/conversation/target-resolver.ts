import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { GlobalConversationConfig, NotifyConfig } from '../config/types.ts';
import {
  ConversationAuthError,
  MAX_CONVERSATION_PROMPT_LENGTH,
  type ConversationFsHooks,
  type ConversationTargetOverrideInput,
  type ConversationTargetSnapshot,
  type PromptSource,
  type ResolveConversationTargetInput,
} from './types.ts';

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const PROMPT_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const OPTION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const PROVIDER_RE = /^[^/\s]+\/[^\s]+$/;
const RESERVED_NAMES = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const MAX_PATH_LENGTH = 4_096;

export const DEFAULT_CONVERSATION_FS_HOOKS: ConversationFsHooks = Object.freeze({
  lstatSync: (targetPath: string) => lstatSync(targetPath),
  realpathSync: (targetPath: string) => realpathSync(targetPath),
});

function getErrorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function normalizeSafeAbsoluteDirectoryPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > MAX_PATH_LENGTH) {
    throw new ConversationAuthError('invalid_target_path', 'Target directory path must be a non-empty string');
  }
  if (CONTROL_CHAR_RE.test(rawPath) || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new ConversationAuthError('invalid_target_path', 'Target directory path contains disallowed characters');
  }
  if (!path.posix.isAbsolute(rawPath)) {
    throw new ConversationAuthError('invalid_target_path', 'Target directory path must be absolute');
  }
  const segments = rawPath.split('/');
  if (segments.includes('.') || segments.includes('..')) {
    throw new ConversationAuthError('invalid_target_path', 'Target directory path must not contain relative segments');
  }
  const normalized = path.posix.normalize(rawPath);
  if (normalized === '/' || normalized.length <= 1) {
    throw new ConversationAuthError('invalid_target_path', 'Target directory path must not be filesystem root');
  }
  return normalized;
}

function normalizeAllowedOptionId(raw: string, label: string): string {
  if (typeof raw !== 'string' || !OPTION_ID_RE.test(raw) || RESERVED_NAMES.has(raw)) {
    throw new ConversationAuthError('invalid_target_option', `Invalid ${label}`);
  }
  return raw;
}

function normalizeAllowedProvider(raw: string, label: string): string {
  if (typeof raw !== 'string' || raw.length > 256 || !PROVIDER_RE.test(raw) || CONTROL_CHAR_RE.test(raw)) {
    throw new ConversationAuthError('invalid_target_option', `Invalid ${label}`);
  }
  return raw;
}

export function validateCustomPromptText(rawPrompt: string): string {
  if (typeof rawPrompt !== 'string') {
    throw new ConversationAuthError('invalid_prompt', 'Prompt must be a string');
  }
  const trimmed = rawPrompt.trim();
  if (trimmed.length === 0) {
    throw new ConversationAuthError('invalid_prompt', 'Prompt must not be empty');
  }
  if (trimmed.length > MAX_CONVERSATION_PROMPT_LENGTH) {
    throw new ConversationAuthError(
      'prompt_too_long',
      `Prompt exceeds maximum length of ${MAX_CONVERSATION_PROMPT_LENGTH} UTF-16 code units`,
    );
  }
  if (PROMPT_CONTROL_CHAR_RE.test(trimmed)) {
    throw new ConversationAuthError('invalid_prompt', 'Prompt contains disallowed control characters');
  }
  return trimmed;
}

function isWithinCanonicalRoot(candidateRealPath: string, rootRealPath: string): boolean {
  if (candidateRealPath === rootRealPath) {
    return true;
  }
  const prefix = rootRealPath.endsWith('/') ? rootRealPath : `${rootRealPath}/`;
  return candidateRealPath.startsWith(prefix);
}

function resolveCanonicalAllowedRoots(
  allowedRoots: readonly string[] | undefined,
  fsHooks: ConversationFsHooks,
): readonly string[] | undefined {
  if (allowedRoots === undefined) {
    return undefined;
  }
  const resolved: string[] = [];
  for (const root of allowedRoots) {
    const normalizedRoot = normalizeSafeAbsoluteDirectoryPath(root);
    try {
      const rootStat = fsHooks.lstatSync(normalizedRoot);
      const realRoot = fsHooks.realpathSync(normalizedRoot);
      const safeRealRoot = normalizeSafeAbsoluteDirectoryPath(realRoot);
      const realStat = rootStat.isSymbolicLink() ? fsHooks.lstatSync(safeRealRoot) : rootStat;
      if (realStat.isDirectory()) {
        resolved.push(safeRealRoot);
      }
    } catch {
      // Skip missing or inaccessible allowlist roots; fail closed when checking containment.
    }
  }
  return resolved;
}

/**
 * Validates and canonically resolves a target directory path, rejecting
 * relative paths, traversal segments, control characters, filesystem root,
 * missing/non-directory paths, and symlinks that escape the allowlist.
 */
export function resolveCanonicalTargetDirectory(
  rawPath: string,
  options: {
    readonly allowedRoots?: readonly string[];
    readonly fsHooks?: ConversationFsHooks;
  } = {},
): { readonly cwd: string; readonly realCwd: string } {
  const fsHooks = options.fsHooks ?? DEFAULT_CONVERSATION_FS_HOOKS;
  const cwd = normalizeSafeAbsoluteDirectoryPath(rawPath);

  let entryStat;
  try {
    entryStat = fsHooks.lstatSync(cwd);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') {
      throw new ConversationAuthError('target_not_found', 'Target directory does not exist');
    }
    throw new ConversationAuthError('invalid_target_path', 'Target directory cannot be inspected');
  }

  const isLeafSymlink = entryStat.isSymbolicLink();
  if (!isLeafSymlink && !entryStat.isDirectory()) {
    throw new ConversationAuthError('target_not_directory', 'Target path is not a directory');
  }

  const canonicalRoots = resolveCanonicalAllowedRoots(options.allowedRoots, fsHooks);
  if (isLeafSymlink && canonicalRoots === undefined) {
    throw new ConversationAuthError('symlink_escape', 'Target symlink is rejected without an explicit allowlist');
  }

  let realCwdRaw: string;
  try {
    realCwdRaw = fsHooks.realpathSync(cwd);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') {
      throw new ConversationAuthError('target_not_found', 'Target directory does not exist');
    }
    throw new ConversationAuthError('symlink_escape', 'Target directory canonical path could not be resolved');
  }

  const realCwd = normalizeSafeAbsoluteDirectoryPath(realCwdRaw);

  let realStat;
  try {
    realStat = fsHooks.lstatSync(realCwd);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') {
      throw new ConversationAuthError('target_not_found', 'Target directory does not exist');
    }
    throw new ConversationAuthError('symlink_escape', 'Canonical target directory cannot be inspected');
  }

  if (realStat.isSymbolicLink()) {
    throw new ConversationAuthError('symlink_escape', 'Canonical target path must not be a symlink');
  }
  if (!realStat.isDirectory()) {
    throw new ConversationAuthError('target_not_directory', 'Canonical target path is not a directory');
  }

  if (canonicalRoots !== undefined) {
    const contained = canonicalRoots.some((root) => isWithinCanonicalRoot(realCwd, root));
    if (!contained) {
      throw new ConversationAuthError(
        'symlink_escape',
        'Canonical target directory is outside the allowed directory list',
      );
    }
  }

  return { cwd, realCwd };
}

function mergeConversationLayers(
  globalConv: GlobalConversationConfig | undefined,
  callerConv: ConversationTargetOverrideInput | undefined,
  requestConv: ConversationTargetOverrideInput | undefined,
): {
  readonly project?: string;
  readonly cwd?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly modeId?: string;
  readonly thinkingOptionId?: string;
  readonly modeExplicit: boolean;
  readonly thinkingExplicit: boolean;
  readonly cwdFromRequest: boolean;
} {
  const afterCallerProvider = callerConv?.provider ?? globalConv?.provider;
  const callerSwitchedProvider = Boolean(
    callerConv?.provider !== undefined &&
      globalConv?.provider !== undefined &&
      callerConv.provider !== globalConv.provider,
  );
  const afterCallerModel = callerConv?.model ?? (callerSwitchedProvider ? undefined : globalConv?.provider);
  const afterCallerMode = callerConv?.modeId ?? (callerSwitchedProvider ? undefined : globalConv?.modeId);
  const afterCallerThinking =
    callerConv?.thinkingOptionId ?? (callerSwitchedProvider ? undefined : globalConv?.thinkingOptionId);

  const effectiveProvider = requestConv?.provider ?? afterCallerProvider;
  const requestSwitchedProvider = Boolean(
    requestConv?.provider !== undefined &&
      afterCallerProvider !== undefined &&
      requestConv.provider !== afterCallerProvider,
  );
  const effectiveModel = requestConv?.model ?? (requestSwitchedProvider ? effectiveProvider : afterCallerModel ?? effectiveProvider);
  const effectiveModeId = requestConv?.modeId ?? (requestSwitchedProvider ? undefined : afterCallerMode);
  const effectiveThinkingOptionId =
    requestConv?.thinkingOptionId ?? (requestSwitchedProvider ? undefined : afterCallerThinking);

  const effectiveProject = requestConv?.project ?? callerConv?.project;
  const cwdFromRequest = requestConv?.cwd !== undefined;
  const effectiveCwd = requestConv?.cwd ?? callerConv?.cwd ?? globalConv?.cwd;

  const modeExplicit =
    requestConv?.modeId !== undefined || (!requestSwitchedProvider && callerConv?.modeId !== undefined);
  const thinkingExplicit =
    requestConv?.thinkingOptionId !== undefined ||
    (!requestSwitchedProvider && callerConv?.thinkingOptionId !== undefined);

  return {
    ...(effectiveProject !== undefined ? { project: effectiveProject } : {}),
    ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
    ...(effectiveProvider !== undefined ? { provider: effectiveProvider } : {}),
    ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
    ...(effectiveModeId !== undefined ? { modeId: effectiveModeId } : {}),
    ...(effectiveThinkingOptionId !== undefined ? { thinkingOptionId: effectiveThinkingOptionId } : {}),
    modeExplicit,
    thinkingExplicit,
    cwdFromRequest,
  };
}

export function verifyModelAndOptionsAgainstConfig(
  globalConfig: NotifyConfig,
  provider: string,
  model: string,
  modeId: string | undefined,
  thinkingOptionId: string | undefined,
  allowedModels: readonly string[] | undefined,
  allowedModeIds: readonly string[] | undefined,
  requireExplicitOptionMatch: boolean,
  modeExplicit = true,
  thinkingExplicit = true,
): void {
  if (allowedModels !== undefined) {
    if (!allowedModels.includes(provider) || !allowedModels.includes(model)) {
      throw new ConversationAuthError('model_not_allowed', 'Requested model is not allowed for this caller');
    }
  }

  if (allowedModeIds !== undefined) {
    if (modeId === undefined || !allowedModeIds.includes(modeId)) {
      throw new ConversationAuthError('mode_not_allowed', 'Requested modeId is not allowed for this caller');
    }
  }

  const globalConv = globalConfig.conversation;
  const modelOverrides = globalConfig.conversationOverrides?.models;
  const isGlobalDefaultProvider = provider === globalConv?.provider;
  const modelSpec =
    modelOverrides && Object.hasOwn(modelOverrides, provider)
      ? modelOverrides[provider]
      : undefined;

  if (!isGlobalDefaultProvider && !modelSpec) {
    throw new ConversationAuthError('model_not_allowed', 'Requested provider is not configured on host');
  }

  if (model !== provider) {
    const modelAllowedByOverride = modelOverrides && Object.hasOwn(modelOverrides, model);
    if (!modelAllowedByOverride) {
      throw new ConversationAuthError('model_not_allowed', 'Requested model is not configured on host');
    }
  }

  if (modeId !== undefined && (requireExplicitOptionMatch || modeExplicit)) {
    const allowedByDefault = isGlobalDefaultProvider && modeId === globalConv?.modeId;
    const allowedByOverride = modelSpec?.modeIds?.includes(modeId) === true;
    if (!allowedByDefault && !allowedByOverride) {
      throw new ConversationAuthError('mode_not_allowed', 'Requested modeId is not allowed for provider');
    }
  }

  if (thinkingOptionId !== undefined && (requireExplicitOptionMatch || thinkingExplicit)) {
    const allowedByDefault = isGlobalDefaultProvider && thinkingOptionId === globalConv?.thinkingOptionId;
    const allowedByOverride = modelSpec?.thinkingOptionIds?.includes(thinkingOptionId) === true;
    if (!allowedByDefault && !allowedByOverride) {
      throw new ConversationAuthError(
        'thinking_option_not_allowed',
        'Requested thinkingOptionId is not allowed for provider',
      );
    }
  }
}

/**
 * Merges `globalConfig.conversation` -> `caller.defaults.conversation` -> `event.conversation`,
 * enforces global and caller-level allowlists (including mapping-bypass prevention),
 * validates canonical target paths, and returns a frozen `ConversationTargetSnapshot`.
 */
export function resolveConversationTarget(
  input: ResolveConversationTargetInput,
): ConversationTargetSnapshot {
  const { globalConfig, caller, event, allowedRoots, fsHooks } = input;
  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new ConversationAuthError('invalid_target_option', 'nowMs must be a finite timestamp');
  }

  const convPolicy = caller.policy.conversation;
  if (!convPolicy.enabled) {
    throw new ConversationAuthError('conversation_disabled', 'Conversation handoff is not enabled for this caller');
  }

  const hasRequestPrompt = event?.prompt !== undefined || event?.customPrompt === true;
  const hasRequestConversation = event?.conversation !== undefined;

  if (caller.mapping !== undefined) {
    if (hasRequestPrompt) {
      throw new ConversationAuthError(
        'mapping_bypass_rejected',
        'Mapped callers cannot supply a request-level prompt',
      );
    }
    if (hasRequestConversation) {
      throw new ConversationAuthError(
        'mapping_bypass_rejected',
        'Mapped callers cannot supply a request-level conversation override',
      );
    }
  }

  if (hasRequestPrompt && convPolicy.allowPrompt !== true) {
    throw new ConversationAuthError('prompt_not_allowed', 'Custom prompt is not allowed for this caller');
  }

  let promptSource: PromptSource = 'builtin';
  let customPromptText: string | undefined;
  if (event?.prompt !== undefined) {
    promptSource = 'request';
    customPromptText = validateCustomPromptText(event.prompt);
  } else if (caller.defaults?.prompt !== undefined) {
    promptSource = 'caller_default';
    customPromptText = validateCustomPromptText(caller.defaults.prompt);
  }

  const merged = mergeConversationLayers(
    globalConfig.conversation,
    caller.defaults?.conversation,
    event?.conversation,
  );

  if (merged.project !== undefined) {
    normalizeAllowedOptionId(merged.project, 'project');
  }
  const provider =
    merged.provider !== undefined ? normalizeAllowedProvider(merged.provider, 'provider') : undefined;
  const model =
    merged.model !== undefined ? normalizeAllowedProvider(merged.model, 'model') : provider;
  const modeId =
    merged.modeId !== undefined ? normalizeAllowedOptionId(merged.modeId, 'modeId') : undefined;
  const thinkingOptionId =
    merged.thinkingOptionId !== undefined
      ? normalizeAllowedOptionId(merged.thinkingOptionId, 'thinkingOptionId')
      : undefined;

  if (!provider || !model) {
    throw new ConversationAuthError('target_not_configured', 'No conversation provider is configured');
  }

  if (convPolicy.allowedProjects !== undefined) {
    if (merged.project === undefined || !convPolicy.allowedProjects.includes(merged.project)) {
      throw new ConversationAuthError('project_not_allowed', 'Requested conversation project is not allowed');
    }
  }

  const projects = globalConfig.conversationOverrides?.projects;
  let candidateCwd: string | undefined;
  if (merged.project !== undefined) {
    if (!projects || !Object.hasOwn(projects, merged.project)) {
      throw new ConversationAuthError('project_not_allowed', 'Requested project is not configured on host');
    }
    candidateCwd = projects[merged.project];
    if (merged.cwdFromRequest && event?.conversation?.cwd !== undefined) {
      const resolvedRequestCwd = resolveCanonicalTargetDirectory(event.conversation.cwd, {
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
        ...(fsHooks !== undefined ? { fsHooks } : {}),
      });
      const resolvedProjectCwd = resolveCanonicalTargetDirectory(candidateCwd!, {
        ...(allowedRoots !== undefined ? { allowedRoots } : {}),
        ...(fsHooks !== undefined ? { fsHooks } : {}),
      });
      if (resolvedRequestCwd.realCwd !== resolvedProjectCwd.realCwd) {
        throw new ConversationAuthError(
          'project_not_allowed',
          'Requested directory does not match the configured project',
        );
      }
    }
  } else {
    candidateCwd = merged.cwd;
  }

  if (!candidateCwd) {
    throw new ConversationAuthError('target_not_configured', 'No conversation working directory is configured');
  }

  const resolvedDir = resolveCanonicalTargetDirectory(candidateCwd, {
    ...(allowedRoots !== undefined ? { allowedRoots } : {}),
    ...(fsHooks !== undefined ? { fsHooks } : {}),
  });

  if (merged.cwdFromRequest && merged.project === undefined) {
    const globalCanonical = globalConfig.conversation?.cwd
      ? resolveCanonicalTargetDirectory(globalConfig.conversation.cwd, {
          ...(allowedRoots !== undefined ? { allowedRoots } : {}),
          ...(fsHooks !== undefined ? { fsHooks } : {}),
        }).realCwd
      : undefined;
    const matchesGlobal = globalCanonical !== undefined && resolvedDir.realCwd === globalCanonical;
    let matchesConfiguredProject = false;
    if (projects) {
      for (const projectPath of Object.values(projects)) {
        try {
          const projectReal = resolveCanonicalTargetDirectory(projectPath, {
            ...(allowedRoots !== undefined ? { allowedRoots } : {}),
            ...(fsHooks !== undefined ? { fsHooks } : {}),
          }).realCwd;
          if (projectReal === resolvedDir.realCwd) {
            matchesConfiguredProject = true;
            break;
          }
        } catch {
          // Ignore invalid/unavailable project entries.
        }
      }
    }
    if (!matchesGlobal && !matchesConfiguredProject) {
      throw new ConversationAuthError('project_not_allowed', 'Requested directory is not allowed on host');
    }
  }

  verifyModelAndOptionsAgainstConfig(
    globalConfig,
    provider,
    model,
    modeId,
    thinkingOptionId,
    convPolicy.allowedModels,
    convPolicy.allowedModeIds,
    false,
    merged.modeExplicit,
    merged.thinkingExplicit,
  );

  const snapshot: ConversationTargetSnapshot = Object.freeze({
    cwd: resolvedDir.cwd,
    realCwd: resolvedDir.realCwd,
    ...(merged.project !== undefined ? { project: merged.project } : {}),
    provider,
    model,
    ...(modeId !== undefined ? { modeId } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    promptSource,
    ...(customPromptText !== undefined ? { customPromptText } : {}),
    callerId: caller.callerId,
    ownerId: caller.ownerId,
    snapshottedAt: new Date(nowMs).toISOString(),
  });

  return snapshot;
}
