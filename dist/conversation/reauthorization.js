import { timingSafeEqual } from 'node:crypto';
import { canAccessCallerData, resolveCallerPolicy } from "../auth/caller-auth.js";
import { buildConversationPrompt } from "./prompt-builder.js";
import { resolveCanonicalTargetDirectory, validateCustomPromptText, verifyModelAndOptionsAgainstConfig, } from "./target-resolver.js";
import { ConversationAuthError, } from "./types.js";
function constantTimeStringMatch(a, b) {
    if (!a || !b) {
        return false;
    }
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
/**
 * Re-authorizes a snapshotted conversation target against the live config,
 * caller status/keys, canonical filesystem path, and prompt policy before
 * initial Agent launch and before any failed-launch retry.
 */
export function reauthorizeConversationLaunch(input) {
    const { snapshot, caller, activeConfig, event, locale, shareAttachments, attachments, allowedRoots, fsHooks } = input;
    const nowMs = input.nowMs ?? Date.now();
    try {
        if (!Number.isFinite(nowMs)) {
            throw new ConversationAuthError('invalid_target_option', 'Invalid authorization timestamp');
        }
        if (!constantTimeStringMatch(snapshot.callerId, caller.callerId) ||
            !constantTimeStringMatch(snapshot.ownerId, caller.ownerId)) {
            throw new ConversationAuthError('caller_unauthorized', 'Caller identity does not match target snapshot');
        }
        if (!canAccessCallerData(caller, snapshot.ownerId, activeConfig, nowMs)) {
            throw new ConversationAuthError('caller_unauthorized', 'Caller is disabled, missing, or key is revoked');
        }
        if (!Object.hasOwn(activeConfig.callers, caller.callerId)) {
            throw new ConversationAuthError('caller_unauthorized', 'Caller is no longer configured');
        }
        const callerConfig = activeConfig.callers[caller.callerId];
        if (!callerConfig || !callerConfig.enabled) {
            throw new ConversationAuthError('caller_unauthorized', 'Caller is disabled or unavailable');
        }
        const policy = resolveCallerPolicy(caller.callerId, callerConfig.policy);
        if (!policy.conversation.enabled) {
            throw new ConversationAuthError('conversation_disabled', 'Conversation handoff is disabled for this caller');
        }
        if (snapshot.promptSource === 'request') {
            if (callerConfig.mapping !== undefined) {
                throw new ConversationAuthError('mapping_bypass_rejected', 'Mapped callers are not permitted to use request-level prompts');
            }
            if (policy.conversation.allowPrompt !== true) {
                throw new ConversationAuthError('prompt_not_allowed', 'Custom request prompt permission has been revoked');
            }
            if (snapshot.customPromptText === undefined) {
                throw new ConversationAuthError('invalid_prompt', 'Request prompt snapshot is missing prompt text');
            }
            validateCustomPromptText(snapshot.customPromptText);
        }
        else if (snapshot.promptSource === 'caller_default') {
            if (snapshot.customPromptText === undefined) {
                throw new ConversationAuthError('invalid_prompt', 'Caller default prompt snapshot is missing prompt text');
            }
            validateCustomPromptText(snapshot.customPromptText);
        }
        if (policy.conversation.allowedProjects !== undefined) {
            if (snapshot.project === undefined || !policy.conversation.allowedProjects.includes(snapshot.project)) {
                throw new ConversationAuthError('project_not_allowed', 'Target project is no longer allowed for this caller');
            }
        }
        let expectedConfiguredCwd;
        if (snapshot.project !== undefined) {
            const projects = activeConfig.conversationOverrides?.projects;
            if (!projects || !Object.hasOwn(projects, snapshot.project)) {
                throw new ConversationAuthError('project_not_allowed', 'Target project is no longer configured on host');
            }
            expectedConfiguredCwd = projects[snapshot.project];
        }
        else {
            expectedConfiguredCwd = activeConfig.conversation?.cwd;
        }
        if (!expectedConfiguredCwd) {
            throw new ConversationAuthError('target_not_configured', 'No host working directory is configured');
        }
        const liveSnapshotDir = resolveCanonicalTargetDirectory(snapshot.cwd, {
            ...(allowedRoots !== undefined ? { allowedRoots } : {}),
            ...(fsHooks !== undefined ? { fsHooks } : {}),
        });
        if (liveSnapshotDir.realCwd !== snapshot.realCwd) {
            throw new ConversationAuthError('target_path_changed', 'Target directory canonical path changed after snapshot');
        }
        const liveConfiguredDir = resolveCanonicalTargetDirectory(expectedConfiguredCwd, {
            ...(allowedRoots !== undefined ? { allowedRoots } : {}),
            ...(fsHooks !== undefined ? { fsHooks } : {}),
        });
        if (liveConfiguredDir.realCwd !== snapshot.realCwd) {
            throw new ConversationAuthError('target_path_changed', 'Configured project directory no longer matches target snapshot');
        }
        verifyModelAndOptionsAgainstConfig(activeConfig, snapshot.provider, snapshot.model, snapshot.modeId, snapshot.thinkingOptionId, policy.conversation.allowedModels, policy.conversation.allowedModeIds, true);
        const built = buildConversationPrompt({
            event,
            promptSource: snapshot.promptSource,
            ...(snapshot.customPromptText !== undefined ? { customPromptText: snapshot.customPromptText } : {}),
            ...(locale !== undefined ? { locale } : {}),
            ...(shareAttachments !== undefined ? { shareAttachments } : {}),
            ...(attachments !== undefined ? { attachments } : {}),
        });
        return {
            ok: true,
            target: Object.freeze({ ...snapshot }),
            prompt: built.prompt,
            locale: built.locale,
            sharedAttachmentCount: built.sharedAttachmentCount,
        };
    }
    catch (error) {
        if (error instanceof ConversationAuthError) {
            return {
                ok: false,
                code: error.code,
                status: error.status,
                reason: error.message,
            };
        }
        return {
            ok: false,
            code: 'caller_unauthorized',
            status: 403,
            reason: 'Conversation launch authorization failed',
        };
    }
}
