import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { MIME_TO_EXTENSION } from "../attachments/types.js";
import { STANDARD_MAX_BODY_BYTES, canAccessCallerData, resolveCallerPolicy, } from "../auth/caller-auth.js";
import { ATTACHMENT_TYPE_VALUES } from "../config/types.js";
import { normalizeConversationLocale } from "./prompt-builder.js";
import { reauthorizeConversationLaunch } from "./reauthorization.js";
import { resolveConversationTarget } from "./target-resolver.js";
import { ConversationAuthError, } from "./types.js";
export const DEFAULT_AGENT_LAUNCH_TIMEOUT_MS = 15_000;
export const DEFAULT_AGENT_READ_TIMEOUT_MS = 5_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_ATTACHMENT_MIMES = new Set(ATTACHMENT_TYPE_VALUES);
const TIMEOUT_ERROR_CODES = new Set([
    'etimedout',
    'timed_out',
    'timeout',
    'launch_timeout',
    'abort_err',
    'err_aborted',
    'ecanceled',
    'err_canceled',
]);
const NOT_FOUND_ERROR_CODES = new Set([
    'session_not_found',
    'conversation_not_found',
    'not_found',
    'enoent',
]);
export class AgentLauncherError extends Error {
    code;
    status;
    constructor(code, message) {
        super(message);
        this.name = 'AgentLauncherError';
        this.code = code;
        this.status = code === 'not_found' ? 404 : code === 'host_unavailable' ? 503 : 400;
    }
}
class HostCallTimeoutError extends Error {
    constructor(message) {
        super(message);
        this.name = 'HostCallTimeoutError';
    }
}
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}
function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isStrictlyInside(rootRealPath, targetRealPath) {
    const rel = path.relative(rootRealPath, targetRealPath);
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function isSameUid(uid) {
    return typeof process.getuid !== 'function' || uid === process.getuid();
}
function isTimeoutOrUncertainError(error) {
    if (error instanceof HostCallTimeoutError) {
        return true;
    }
    if (!isPlainRecord(error)) {
        return false;
    }
    if (error.outcomeUncertain === true) {
        return true;
    }
    const status = typeof error.status === 'number' ? error.status : error.statusCode;
    if (status === 408 || status === 504) {
        return true;
    }
    const name = typeof error.name === 'string' ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError') {
        return true;
    }
    const code = typeof error.code === 'string' ? error.code.trim().toLowerCase() : '';
    return code.length > 0 && TIMEOUT_ERROR_CODES.has(code);
}
function isSessionNotFoundError(error) {
    if (!isPlainRecord(error)) {
        return false;
    }
    const status = typeof error.status === 'number' ? error.status : error.statusCode;
    if (status === 404) {
        return true;
    }
    const code = typeof error.code === 'string' ? error.code.trim().toLowerCase() : '';
    return code.length > 0 && NOT_FOUND_ERROR_CODES.has(code);
}
async function callWithTimeout(invoke, timeoutMs, label) {
    const promise = Promise.resolve().then(invoke);
    // Prevent unhandled rejection if a hung host call fails after timeout wins.
    promise.catch(() => { });
    if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
        return promise;
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            reject(new HostCallTimeoutError(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        promise.then((value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        }, (err) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        });
    });
}
function toEventContent(event) {
    return {
        title: event.title,
        body: event.body,
        source: event.source,
        severity: event.severity,
        timestamp: event.createdAt,
        ...(event.tags.length > 0 ? { tags: event.tags } : {}),
    };
}
function sanitizePreviewTarget(snapshot) {
    return {
        ...(snapshot.project !== undefined ? { project: snapshot.project } : {}),
        provider: snapshot.provider,
        model: snapshot.model,
        ...(snapshot.modeId !== undefined ? { modeId: snapshot.modeId } : {}),
        ...(snapshot.thinkingOptionId !== undefined
            ? { thinkingOptionId: snapshot.thinkingOptionId }
            : {}),
    };
}
function isSupportedAttachmentMime(mime) {
    return SUPPORTED_ATTACHMENT_MIMES.has(mime);
}
function resolveValidatedHostAttachmentRefs(event, attachmentStore) {
    if (!attachmentStore || event.attachments.length === 0) {
        return [];
    }
    if (!UUID_RE.test(event.id)) {
        return [];
    }
    let stateRealDir;
    let attachmentsRealDir;
    let eventRealDir;
    try {
        const stateStat = lstatSync(attachmentStore.stateDir);
        if (stateStat.isSymbolicLink() || !stateStat.isDirectory() || !isSameUid(stateStat.uid)) {
            return [];
        }
        stateRealDir = realpathSync(attachmentStore.stateDir);
        const attRootStat = lstatSync(attachmentStore.attachmentsDir);
        if (attRootStat.isSymbolicLink() ||
            !attRootStat.isDirectory() ||
            !isSameUid(attRootStat.uid) ||
            (attRootStat.mode & 0o077) !== 0) {
            return [];
        }
        attachmentsRealDir = realpathSync(attachmentStore.attachmentsDir);
        if (!isStrictlyInside(stateRealDir, attachmentsRealDir)) {
            return [];
        }
        const eventDir = path.join(attachmentStore.attachmentsDir, event.id);
        const eventStat = lstatSync(eventDir);
        if (eventStat.isSymbolicLink() ||
            !eventStat.isDirectory() ||
            !isSameUid(eventStat.uid) ||
            (eventStat.mode & 0o077) !== 0) {
            return [];
        }
        eventRealDir = realpathSync(eventDir);
        if (!isStrictlyInside(attachmentsRealDir, eventRealDir)) {
            return [];
        }
    }
    catch {
        return [];
    }
    const refs = [];
    for (const att of event.attachments) {
        if (!UUID_RE.test(att.id)) {
            continue;
        }
        const normalizedMime = att.mimeType.trim().toLowerCase();
        if (!isSupportedAttachmentMime(normalizedMime)) {
            continue;
        }
        const ext = MIME_TO_EXTENSION[normalizedMime];
        const filename = `${att.id}.${ext}`;
        const candidatePath = path.join(eventRealDir, filename);
        try {
            const fileStat = lstatSync(candidatePath);
            if (fileStat.isSymbolicLink() ||
                !fileStat.isFile() ||
                !isSameUid(fileStat.uid) ||
                (fileStat.mode & 0o077) !== 0) {
                continue;
            }
            const realFile = realpathSync(candidatePath);
            if (!isStrictlyInside(eventRealDir, realFile)) {
                continue;
            }
            refs.push({
                storedPath: realFile,
                mimeType: normalizedMime,
            });
        }
        catch {
            continue;
        }
    }
    return refs;
}
function buildAuthenticatedCaller(caller, activeConfig, ownerId, nowMs) {
    if (!canAccessCallerData(caller, ownerId, activeConfig, nowMs)) {
        return null;
    }
    if (!Object.hasOwn(activeConfig.callers, caller.callerId)) {
        return null;
    }
    const callerConfig = activeConfig.callers[caller.callerId];
    if (!callerConfig || !callerConfig.enabled) {
        return null;
    }
    return {
        callerId: caller.callerId,
        keyId: caller.keyId,
        ownerId: caller.ownerId,
        policy: resolveCallerPolicy(caller.callerId, callerConfig.policy),
        maxBodyBytes: STANDARD_MAX_BODY_BYTES,
        ...(callerConfig.defaults !== undefined ? { defaults: callerConfig.defaults } : {}),
        ...(callerConfig.mapping !== undefined ? { mapping: callerConfig.mapping } : {}),
    };
}
/**
 * Adapts an `OrcaWorkerContext` host API into an `OrcaAgentHostAdapter`.
 */
export function createOrcaAgentHostAdapter(orca) {
    const requireHost = () => {
        if (!orca?.host || typeof orca.host.has !== 'function' || typeof orca.host.call !== 'function') {
            throw new AgentLauncherError('host_unavailable', 'Orca agent host API is unavailable');
        }
        return orca.host;
    };
    return {
        async read(conversationId) {
            const host = requireHost();
            if (!host.has('agent.read')) {
                return {
                    status: 'resumable',
                    conversationId,
                    activeTerminalId: null,
                    canResume: host.has('agent.resume'),
                };
            }
            const raw = await host.call('agent.read', { conversationId });
            if (!isPlainRecord(raw)) {
                throw new Error('Invalid agent.read host response');
            }
            if (raw.status === 'not_found') {
                return { status: 'not_found' };
            }
            const resolvedId = isNonEmptyString(raw.conversationId) ? raw.conversationId : conversationId;
            if (raw.status === 'active' && isNonEmptyString(raw.activeTerminalId)) {
                return {
                    status: 'active',
                    conversationId: resolvedId,
                    activeTerminalId: raw.activeTerminalId,
                };
            }
            return {
                status: 'resumable',
                conversationId: resolvedId,
                activeTerminalId: null,
                canResume: raw.canResume !== false && host.has('agent.resume'),
            };
        },
        async launch(params) {
            const host = requireHost();
            if (!host.has('agent.launch')) {
                throw new AgentLauncherError('host_unavailable', 'Orca host does not support agent.launch');
            }
            const raw = await host.call('agent.launch', {
                cwd: params.cwd,
                provider: params.provider,
                model: params.model,
                ...(params.modeId !== undefined ? { modeId: params.modeId } : {}),
                ...(params.thinkingOptionId !== undefined
                    ? { thinkingOptionId: params.thinkingOptionId }
                    : {}),
                prompt: params.prompt,
                ...(params.project !== undefined ? { project: params.project } : {}),
            });
            if (!isPlainRecord(raw) || !isNonEmptyString(raw.conversationId)) {
                throw new Error('Invalid agent.launch host response');
            }
            return {
                conversationId: raw.conversationId,
                activeTerminalId: isNonEmptyString(raw.activeTerminalId) ? raw.activeTerminalId : null,
            };
        },
        async resume(params) {
            const host = requireHost();
            if (!host.has('agent.resume')) {
                throw new AgentLauncherError('host_unavailable', 'Orca host does not support agent.resume');
            }
            const raw = await host.call('agent.resume', {
                conversationId: params.conversationId,
                ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
                ...(params.provider !== undefined ? { provider: params.provider } : {}),
                ...(params.model !== undefined ? { model: params.model } : {}),
            });
            if (!isPlainRecord(raw)) {
                throw new Error('Invalid agent.resume host response');
            }
            return {
                conversationId: isNonEmptyString(raw.conversationId)
                    ? raw.conversationId
                    : params.conversationId,
                activeTerminalId: isNonEmptyString(raw.activeTerminalId) ? raw.activeTerminalId : null,
                focused: raw.focused === true,
            };
        },
        async focus(target) {
            const host = requireHost();
            if (!host.has('agent.focus')) {
                return;
            }
            await host.call('agent.focus', {
                conversationId: target.conversationId,
                ...(target.activeTerminalId ? { activeTerminalId: target.activeTerminalId } : {}),
            });
        },
    };
}
/**
 * Guards and coordinates user-confirmed Agent handoff, single-flight launch
 * concurrency control, persistent session reuse/recovery, secondary
 * re-authorization, and optional host-local attachment path sharing.
 */
export class AgentLauncher {
    eventStore;
    accessGuard;
    agentHost;
    getActiveConfig;
    resolveCallerForEvent;
    attachmentStore;
    allowedRoots;
    fsHooks;
    launchTimeoutMs;
    readTimeoutMs;
    now;
    inFlightLaunches = new Map();
    previewSnapshots = new Map();
    constructor(options) {
        this.eventStore = options.eventStore;
        this.accessGuard = options.accessGuard;
        this.agentHost = options.agentHost;
        this.getActiveConfig = options.getActiveConfig;
        this.resolveCallerForEvent = options.resolveCallerForEvent;
        this.attachmentStore = options.attachmentStore;
        this.allowedRoots = options.allowedRoots;
        this.fsHooks = options.fsHooks;
        this.launchTimeoutMs = options.launchTimeoutMs ?? DEFAULT_AGENT_LAUNCH_TIMEOUT_MS;
        this.readTimeoutMs = options.readTimeoutMs ?? DEFAULT_AGENT_READ_TIMEOUT_MS;
        this.now = options.now ?? (() => Date.now());
        if (!Number.isFinite(this.launchTimeoutMs) || this.launchTimeoutMs < 0) {
            throw new RangeError('launchTimeoutMs must be a non-negative finite number');
        }
        if (!Number.isFinite(this.readTimeoutMs) || this.readTimeoutMs < 0) {
            throw new RangeError('readTimeoutMs must be a non-negative finite number');
        }
    }
    /**
     * Builds a confirmation preview without invoking `agent.launch` or mutating
     * persisted conversation state.
     */
    async previewHandoff(context, eventId, options = {}) {
        this.accessGuard.assertAuthorized(context, 'conversation.open');
        const event = this.requireVisibleEvent(eventId);
        const session = this.eventStore.getConversationSession(eventId);
        const locale = normalizeConversationLocale(options.locale);
        const existingConversation = event.conversationId !== null || (session && session.status !== 'none')
            ? {
                conversationId: event.conversationId,
                activeTerminalId: session?.activeTerminalId ?? null,
                status: session?.status ?? (event.conversationId !== null ? 'resumable' : 'none'),
            }
            : null;
        const availableAttachments = event.attachments.map((att) => ({
            id: att.id,
            filename: att.filename,
            mimeType: att.mimeType,
            sizeBytes: att.sizeBytes,
        }));
        const activeConfig = this.getActiveConfig();
        const caller = this.resolveCallerForEvent(event, activeConfig);
        if (!caller) {
            return {
                eventId: event.id,
                clickBehavior: event.clickBehavior,
                canInvestigate: false,
                unavailableReason: 'caller_unauthorized',
                target: null,
                promptSource: 'builtin',
                locale,
                shareAttachmentsDefault: false,
                availableAttachments,
                existingConversation,
            };
        }
        const nowMs = this.now();
        const authCaller = buildAuthenticatedCaller(caller, activeConfig, event.ownerId, nowMs);
        if (!authCaller) {
            return {
                eventId: event.id,
                clickBehavior: event.clickBehavior,
                canInvestigate: false,
                unavailableReason: 'caller_unauthorized',
                target: null,
                promptSource: 'builtin',
                locale,
                shareAttachmentsDefault: false,
                availableAttachments,
                existingConversation,
            };
        }
        try {
            const snapshot = this.resolveSnapshotForEvent(event, authCaller, activeConfig, nowMs);
            this.previewSnapshots.set(event.id, snapshot);
            return {
                eventId: event.id,
                clickBehavior: event.clickBehavior,
                canInvestigate: true,
                target: sanitizePreviewTarget(snapshot),
                promptSource: snapshot.promptSource,
                locale,
                shareAttachmentsDefault: false,
                availableAttachments,
                existingConversation,
            };
        }
        catch (error) {
            const reason = error instanceof ConversationAuthError ? error.code : 'caller_unauthorized';
            return {
                eventId: event.id,
                clickBehavior: event.clickBehavior,
                canInvestigate: false,
                unavailableReason: reason,
                target: null,
                promptSource: 'builtin',
                locale,
                shareAttachmentsDefault: false,
                availableAttachments,
                existingConversation,
            };
        }
    }
    /**
     * Executes a user-confirmed handoff under per-`eventId` single-flight mutual
     * exclusion, reusing existing persistent sessions, enforcing secondary
     * re-authorization, and never silently duplicating or retrying uncertain calls.
     */
    async confirmAndLaunch(context, input) {
        this.accessGuard.assertAuthorized(context, 'conversation.open');
        if (!isPlainRecord(input) || !isNonEmptyString(input.eventId)) {
            throw new AgentLauncherError('invalid_argument', 'eventId must be a non-empty string');
        }
        if (input.confirmed !== true) {
            return {
                outcome: 'confirmation_required',
                eventId: input.eventId,
                message: 'Explicit user confirmation is required before launching an Agent.',
            };
        }
        return this.runSingleFlight(input.eventId, () => this.executeConfirmedLaunch(input));
    }
    /**
     * Opens or resumes an already-associated persistent conversation without ever
     * silently launching a duplicate session.
     */
    async openExistingConversation(context, eventId) {
        this.accessGuard.assertAuthorized(context, 'conversation.open');
        if (!isNonEmptyString(eventId)) {
            throw new AgentLauncherError('invalid_argument', 'eventId must be a non-empty string');
        }
        return this.runSingleFlight(eventId, async () => {
            const event = this.requireVisibleEvent(eventId);
            const session = this.eventStore.getConversationSession(eventId);
            if (event.conversationId === null) {
                return {
                    outcome: 'no_existing_conversation',
                    eventId: event.id,
                    sessionStatus: session?.status ?? 'none',
                    message: 'No conversation is associated with this event.',
                };
            }
            return this.reuseExistingConversation(event, session);
        });
    }
    /**
     * Reconciles an uncertain launch state by querying the host for an existing
     * persistent conversation without launching a new session.
     */
    async reconcileUncertainLaunch(context, eventId) {
        this.accessGuard.assertAuthorized(context, 'conversation.open');
        if (!isNonEmptyString(eventId)) {
            throw new AgentLauncherError('invalid_argument', 'eventId must be a non-empty string');
        }
        return this.runSingleFlight(eventId, async () => {
            const event = this.requireVisibleEvent(eventId);
            const session = this.eventStore.getConversationSession(eventId);
            if (event.conversationId !== null) {
                return this.reuseExistingConversation(event, session);
            }
            if (session?.status === 'uncertain') {
                return {
                    outcome: 'uncertain',
                    eventId: event.id,
                    conversationId: null,
                    activeTerminalId: null,
                    sessionStatus: 'uncertain',
                    recoveryActions: ['check_existing', 'retry_after_check'],
                    message: 'Launch outcome is still uncertain; verify manually before retrying.',
                };
            }
            return {
                outcome: 'no_existing_conversation',
                eventId: event.id,
                sessionStatus: session?.status ?? 'none',
                message: 'No uncertain or existing conversation is recorded for this event.',
            };
        });
    }
    runSingleFlight(eventId, work) {
        const existing = this.inFlightLaunches.get(eventId);
        if (existing) {
            return existing;
        }
        const promise = Promise.resolve()
            .then(work)
            .finally(() => {
            if (this.inFlightLaunches.get(eventId) === promise) {
                this.inFlightLaunches.delete(eventId);
            }
        });
        this.inFlightLaunches.set(eventId, promise);
        return promise;
    }
    requireVisibleEvent(eventId) {
        if (!isNonEmptyString(eventId)) {
            throw new AgentLauncherError('invalid_argument', 'eventId must be a non-empty string');
        }
        const event = this.eventStore.getById(eventId);
        if (!event || event.status === 'failed') {
            throw new AgentLauncherError('not_found', 'Event not found');
        }
        return event;
    }
    resolveSnapshotForEvent(event, caller, activeConfig, nowMs) {
        const requestPrompt = event.customPrompt && event.conversationPrompt !== null ? event.conversationPrompt : undefined;
        return resolveConversationTarget({
            globalConfig: activeConfig,
            caller,
            event: {
                ...(event.conversationTarget !== null ? { conversation: event.conversationTarget } : {}),
                ...(requestPrompt !== undefined ? { prompt: requestPrompt } : {}),
                ...(event.customPrompt ? { customPrompt: true } : {}),
            },
            ...(this.allowedRoots !== undefined ? { allowedRoots: this.allowedRoots } : {}),
            ...(this.fsHooks !== undefined ? { fsHooks: this.fsHooks } : {}),
            nowMs,
        });
    }
    async executeConfirmedLaunch(input) {
        const event = this.requireVisibleEvent(input.eventId);
        const session = this.eventStore.getConversationSession(event.id);
        const replacingLost = event.conversationId !== null && input.replaceLostSession === true;
        if (event.conversationId !== null) {
            if (!replacingLost) {
                return this.reuseExistingConversation(event, session);
            }
            // Even when replacing a lost session, verify the host still reports it missing
            // before creating a replacement session.
            const reuseAttempt = await this.reuseExistingConversation(event, session);
            if (reuseAttempt.outcome !== 'session_lost') {
                return reuseAttempt;
            }
        }
        else if (session?.status === 'launching') {
            return {
                outcome: 'already_launching',
                eventId: event.id,
                sessionStatus: 'launching',
                message: 'A launch is already in progress for this event.',
            };
        }
        else if (session?.status === 'uncertain' && input.acknowledgeUncertainRetry !== true) {
            return {
                outcome: 'uncertain',
                eventId: event.id,
                conversationId: null,
                activeTerminalId: null,
                sessionStatus: 'uncertain',
                recoveryActions: ['check_existing', 'retry_after_check'],
                message: 'Previous launch outcome is uncertain. Check existing sessions before retrying.',
            };
        }
        const activeConfig = this.getActiveConfig();
        const caller = this.resolveCallerForEvent(event, activeConfig);
        const nowMs = this.now();
        if (!caller) {
            return {
                outcome: 'authorization_denied',
                eventId: event.id,
                code: 'caller_unauthorized',
                status: 403,
                message: 'Caller is no longer authorized to launch a conversation.',
            };
        }
        let snapshot = this.previewSnapshots.get(event.id);
        if (!snapshot) {
            const authCaller = buildAuthenticatedCaller(caller, activeConfig, event.ownerId, nowMs);
            if (!authCaller) {
                return {
                    outcome: 'authorization_denied',
                    eventId: event.id,
                    code: 'caller_unauthorized',
                    status: 403,
                    message: 'Caller is no longer authorized to launch a conversation.',
                };
            }
            try {
                snapshot = this.resolveSnapshotForEvent(event, authCaller, activeConfig, nowMs);
            }
            catch (error) {
                if (error instanceof ConversationAuthError) {
                    return {
                        outcome: 'authorization_denied',
                        eventId: event.id,
                        code: error.code,
                        status: error.status,
                        message: error.message,
                    };
                }
                return {
                    outcome: 'authorization_denied',
                    eventId: event.id,
                    code: 'caller_unauthorized',
                    status: 403,
                    message: 'Caller is no longer authorized to launch a conversation.',
                };
            }
        }
        const shareAttachments = input.shareAttachments === true;
        const attachments = shareAttachments
            ? resolveValidatedHostAttachmentRefs(event, this.attachmentStore)
            : [];
        const reauth = reauthorizeConversationLaunch({
            snapshot,
            caller,
            activeConfig,
            event: toEventContent(event),
            ...(input.locale !== undefined ? { locale: input.locale } : {}),
            shareAttachments,
            attachments,
            ...(this.allowedRoots !== undefined ? { allowedRoots: this.allowedRoots } : {}),
            ...(this.fsHooks !== undefined ? { fsHooks: this.fsHooks } : {}),
            nowMs,
        });
        if (!reauth.ok) {
            return {
                outcome: 'authorization_denied',
                eventId: event.id,
                code: reauth.code,
                status: reauth.status,
                message: reauth.reason,
            };
        }
        // Persist launching state before invoking the host so concurrent processes/restarts
        // observe the in-flight transition instead of silently duplicating a launch.
        this.eventStore.updateConversationSession(event.id, {
            status: 'launching',
            activeTerminalId: null,
            updatedAt: new Date(nowMs).toISOString(),
        });
        try {
            const response = await callWithTimeout(() => this.agentHost.launch({
                cwd: reauth.target.realCwd,
                provider: reauth.target.provider,
                model: reauth.target.model,
                ...(reauth.target.modeId !== undefined ? { modeId: reauth.target.modeId } : {}),
                ...(reauth.target.thinkingOptionId !== undefined
                    ? { thinkingOptionId: reauth.target.thinkingOptionId }
                    : {}),
                prompt: reauth.prompt,
                ...(reauth.target.project !== undefined ? { project: reauth.target.project } : {}),
            }), this.launchTimeoutMs, 'agent.launch');
            if (!response || !isNonEmptyString(response.conversationId)) {
                this.eventStore.updateConversationSession(event.id, {
                    status: 'uncertain',
                    activeTerminalId: null,
                    updatedAt: new Date(this.now()).toISOString(),
                });
                return {
                    outcome: 'uncertain',
                    eventId: event.id,
                    conversationId: event.conversationId,
                    activeTerminalId: null,
                    sessionStatus: 'uncertain',
                    recoveryActions: ['check_existing', 'retry_after_check'],
                    message: 'Host did not return a confirmed persistent conversation ID.',
                };
            }
            const activeTerminalId = isNonEmptyString(response.activeTerminalId)
                ? response.activeTerminalId
                : null;
            this.eventStore.updateConversationSession(event.id, {
                conversationId: response.conversationId,
                activeTerminalId,
                status: 'active',
                updatedAt: new Date(this.now()).toISOString(),
                ...(replacingLost ? { allowReplaceConversationId: true } : {}),
            });
            this.previewSnapshots.delete(event.id);
            return {
                outcome: 'launched',
                action: 'created_new',
                eventId: event.id,
                conversationId: response.conversationId,
                activeTerminalId,
                sessionStatus: 'active',
                sharedAttachmentCount: reauth.sharedAttachmentCount,
                locale: reauth.locale,
            };
        }
        catch (error) {
            if (isTimeoutOrUncertainError(error)) {
                this.eventStore.updateConversationSession(event.id, {
                    status: 'uncertain',
                    activeTerminalId: null,
                    updatedAt: new Date(this.now()).toISOString(),
                });
                return {
                    outcome: 'uncertain',
                    eventId: event.id,
                    conversationId: event.conversationId,
                    activeTerminalId: null,
                    sessionStatus: 'uncertain',
                    recoveryActions: ['check_existing', 'retry_after_check'],
                    message: 'Agent launch timed out or returned an uncertain outcome. Check existing sessions before retrying.',
                };
            }
            this.eventStore.updateConversationSession(event.id, {
                status: 'failed',
                activeTerminalId: null,
                updatedAt: new Date(this.now()).toISOString(),
            });
            return {
                outcome: 'failed',
                eventId: event.id,
                conversationId: event.conversationId,
                activeTerminalId: null,
                sessionStatus: 'failed',
                recoveryActions: ['retry_after_check'],
                message: 'Failed to launch Agent on the host.',
            };
        }
    }
    async reuseExistingConversation(event, session) {
        const conversationId = event.conversationId;
        if (conversationId === null) {
            return {
                outcome: 'no_existing_conversation',
                eventId: event.id,
                sessionStatus: session?.status ?? 'none',
                message: 'No conversation is associated with this event.',
            };
        }
        let readResult;
        try {
            readResult = await callWithTimeout(() => this.agentHost.read(conversationId), this.readTimeoutMs, 'agent.read');
        }
        catch (error) {
            if (isSessionNotFoundError(error)) {
                this.eventStore.updateConversationSession(event.id, {
                    activeTerminalId: null,
                    status: 'failed',
                    updatedAt: new Date(this.now()).toISOString(),
                });
                return {
                    outcome: 'session_lost',
                    eventId: event.id,
                    conversationId,
                    activeTerminalId: null,
                    sessionStatus: 'failed',
                    recoveryActions: ['start_new_after_confirm'],
                    message: 'The previous conversation session was not found on the host.',
                };
            }
            this.eventStore.updateConversationSession(event.id, {
                status: 'uncertain',
                updatedAt: new Date(this.now()).toISOString(),
            });
            return {
                outcome: 'uncertain',
                eventId: event.id,
                conversationId,
                activeTerminalId: null,
                sessionStatus: 'uncertain',
                recoveryActions: ['check_existing', 'retry_after_check'],
                message: 'Unable to verify existing conversation status on the host.',
            };
        }
        if (readResult.status === 'active') {
            if (this.agentHost.focus) {
                try {
                    await callWithTimeout(() => this.agentHost.focus({
                        conversationId: readResult.conversationId,
                        activeTerminalId: readResult.activeTerminalId,
                    }), this.readTimeoutMs, 'agent.focus');
                }
                catch {
                    // Focus is best-effort; persistent session remains active.
                }
            }
            this.eventStore.updateConversationSession(event.id, {
                conversationId: readResult.conversationId,
                activeTerminalId: readResult.activeTerminalId,
                status: 'active',
                updatedAt: new Date(this.now()).toISOString(),
            });
            return {
                outcome: 'reused_active',
                action: 'focused_active',
                eventId: event.id,
                conversationId: readResult.conversationId,
                activeTerminalId: readResult.activeTerminalId,
                sessionStatus: 'active',
            };
        }
        if (readResult.status === 'not_found') {
            this.eventStore.updateConversationSession(event.id, {
                activeTerminalId: null,
                status: 'failed',
                updatedAt: new Date(this.now()).toISOString(),
            });
            return {
                outcome: 'session_lost',
                eventId: event.id,
                conversationId,
                activeTerminalId: null,
                sessionStatus: 'failed',
                recoveryActions: ['start_new_after_confirm'],
                message: 'The previous conversation session was not found on the host.',
            };
        }
        // Persistent session exists, but its original terminal/process exited.
        if (typeof this.agentHost.resume !== 'function' || readResult.canResume === false) {
            this.eventStore.updateConversationSession(event.id, {
                activeTerminalId: null,
                status: 'resumable',
                updatedAt: new Date(this.now()).toISOString(),
            });
            return {
                outcome: 'resume_unavailable',
                eventId: event.id,
                conversationId: readResult.conversationId,
                activeTerminalId: null,
                sessionStatus: 'resumable',
                recoveryActions: ['check_existing', 'start_new_after_confirm'],
                message: 'The original terminal exited and this host cannot resume the session automatically.',
            };
        }
        try {
            const resumed = await callWithTimeout(() => this.agentHost.resume({
                conversationId: readResult.conversationId,
                ...(event.conversationTarget?.cwd !== undefined
                    ? { cwd: event.conversationTarget.cwd }
                    : {}),
                ...(event.conversationTarget?.provider !== undefined
                    ? { provider: event.conversationTarget.provider }
                    : {}),
            }), this.launchTimeoutMs, 'agent.resume');
            const activeTerminalId = isNonEmptyString(resumed.activeTerminalId)
                ? resumed.activeTerminalId
                : null;
            this.eventStore.updateConversationSession(event.id, {
                conversationId: resumed.conversationId,
                activeTerminalId,
                status: 'active',
                updatedAt: new Date(this.now()).toISOString(),
            });
            return {
                outcome: 'resumed_session',
                action: 'resumed_session',
                eventId: event.id,
                conversationId: resumed.conversationId,
                activeTerminalId,
                sessionStatus: 'active',
            };
        }
        catch (error) {
            if (isSessionNotFoundError(error)) {
                this.eventStore.updateConversationSession(event.id, {
                    activeTerminalId: null,
                    status: 'failed',
                    updatedAt: new Date(this.now()).toISOString(),
                });
                return {
                    outcome: 'session_lost',
                    eventId: event.id,
                    conversationId: readResult.conversationId,
                    activeTerminalId: null,
                    sessionStatus: 'failed',
                    recoveryActions: ['start_new_after_confirm'],
                    message: 'The previous conversation session was not found on the host.',
                };
            }
            if (isTimeoutOrUncertainError(error)) {
                this.eventStore.updateConversationSession(event.id, {
                    activeTerminalId: null,
                    status: 'uncertain',
                    updatedAt: new Date(this.now()).toISOString(),
                });
                return {
                    outcome: 'uncertain',
                    eventId: event.id,
                    conversationId: readResult.conversationId,
                    activeTerminalId: null,
                    sessionStatus: 'uncertain',
                    recoveryActions: ['check_existing', 'retry_after_check'],
                    message: 'Resuming the existing conversation timed out. Check status before retrying.',
                };
            }
            this.eventStore.updateConversationSession(event.id, {
                activeTerminalId: null,
                status: 'resumable',
                updatedAt: new Date(this.now()).toISOString(),
            });
            return {
                outcome: 'resume_unavailable',
                eventId: event.id,
                conversationId: readResult.conversationId,
                activeTerminalId: null,
                sessionStatus: 'resumable',
                recoveryActions: ['check_existing', 'start_new_after_confirm'],
                message: 'Unable to resume the existing conversation session on the host.',
            };
        }
    }
}
