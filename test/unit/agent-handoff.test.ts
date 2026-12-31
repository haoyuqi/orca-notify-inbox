import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  AgentLauncher,
  AgentLauncherError,
  AttachmentStore,
  EventStore,
  EventStoreError,
  HandoffController,
  InboxAccessError,
  InboxAccessGuard,
  WorkerLifecycleManager,
  createOrcaAgentHostAdapter,
  deriveCallerOwnerId,
  hashSubmissionToken,
  type AgentLaunchParams,
  type AgentLaunchResponse,
  type AgentReadResult,
  type AgentResumeParams,
  type AgentResumeResponse,
  type CallerIdentity,
  type ConversationFsHooks,
  type InboxAccessContext,
  type NotifyConfig,
  type OrcaAgentHostAdapter,
  type OrcaWorkerContext,
  type StoredEvent,
  type ValidatedAttachment,
} from '../../src/index.ts';

const HOST_ID = 'host-alpha';
const DEVICE_MAC = 'device-mac';
const DEVICE_PHONE = 'device-phone';
const CALLER_ID = 'ci-bot';
const KEY_ID = 'key01';
const TOKEN_HASH = hashSubmissionToken(`pn_${KEY_ID}.${'a'.repeat(32)}`);
const OWNER_ID = deriveCallerOwnerId(CALLER_ID, { id: KEY_ID, tokenHash: TOKEN_HASH });
const DEFAULT_NOW_MS = Date.parse('2026-06-01T12:00:00.000Z');

// Minimal valid 1x1 PNG buffer (synthetic test fixture).
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex',
);

function makeTempDir(prefix = 'oni-handoff-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function makeAuthorizedContext(deviceId = DEVICE_MAC): InboxAccessContext {
  return {
    authKind: 'orca_device',
    hostId: HOST_ID,
    deviceId,
    sessionId: `sess-${deviceId}`,
    pluginId: 'notify-inbox',
    panelId: 'inbox',
  };
}

function makeCallerIdentity(): CallerIdentity {
  return {
    callerId: CALLER_ID,
    keyId: KEY_ID,
    ownerId: OWNER_ID,
  };
}

function makeConfig(workspaceDir: string, overrides: Partial<NotifyConfig> = {}): NotifyConfig {
  return {
    schemaVersion: 2,
    listen: { host: '127.0.0.1', port: 6766, family: 4 },
    retentionDays: 30,
    conversation: {
      cwd: workspaceDir,
      provider: 'claude/default',
      modeId: 'agent',
      thinkingOptionId: 'medium',
    },
    conversationOverrides: {
      projects: {
        app: workspaceDir,
      },
      models: {
        'claude/default': {
          modeIds: ['agent', 'plan'],
          thinkingOptionIds: ['low', 'medium', 'high'],
        },
      },
    },
    callers: {
      [CALLER_ID]: {
        schemaVersion: 2,
        enabled: true,
        keys: [{ id: KEY_ID, tokenHash: TOKEN_HASH }],
        policy: {
          allowAttachments: true,
          allowedAttachmentTypes: ['image/png', 'application/pdf'],
          conversation: {
            enabled: true,
            allowPrompt: true,
            allowedProjects: ['app'],
            allowedModels: ['claude/default'],
            allowedModeIds: ['agent', 'plan'],
          },
        },
      },
    },
    ...overrides,
  };
}

function createAcceptedEvent(
  store: EventStore,
  workspaceDir: string,
  overrides: {
    id?: string;
    clickBehavior?: 'details' | 'conversation';
    conversationId?: string | null;
    customPrompt?: boolean;
    conversationPrompt?: string | null;
    attachments?: StoredEvent['attachments'];
  } = {},
): StoredEvent {
  const created = store.createEvent({
    id: overrides.id ?? randomUUID(),
    ownerId: OWNER_ID,
    idempotencyKey: `evt-${randomUUID()}`,
    source: 'ci',
    severity: 'warning',
    title: 'Pipeline check failed',
    body: 'Unit check exited with code 1 in build stage.',
    clickBehavior: overrides.clickBehavior ?? 'conversation',
    conversationId: overrides.conversationId ?? null,
    conversationTarget: {
      project: 'app',
      cwd: workspaceDir,
      provider: 'claude/default',
      modeId: 'agent',
      thinkingOptionId: 'medium',
    },
    conversationPrompt: overrides.conversationPrompt ?? null,
    customPrompt: overrides.customPrompt ?? false,
    attachments: overrides.attachments ?? [],
    createdAt: '2026-06-01T11:55:00.000Z',
  }).event;
  return store.markAccepted(created.id, '2026-06-01T11:55:01.000Z')!;
}

function createHarness(options: {
  workspaceDir: string;
  config?: NotifyConfig;
  agentHost?: {
    read?: OrcaAgentHostAdapter['read'];
    launch?: OrcaAgentHostAdapter['launch'];
    resume?: OrcaAgentHostAdapter['resume'] | undefined;
    focus?: OrcaAgentHostAdapter['focus'] | undefined;
  };
  launchTimeoutMs?: number;
  readTimeoutMs?: number;
  withAttachmentStore?: boolean;
  fsHooks?: ConversationFsHooks;
} ) {
  const stateDir = makeTempDir('oni-handoff-state-');
  const eventStore = new EventStore(stateDir);
  const attachmentStore = options.withAttachmentStore ? new AttachmentStore(stateDir) : undefined;
  const accessGuard = new InboxAccessGuard({
    hostId: HOST_ID,
    pairedDeviceIds: [DEVICE_MAC, DEVICE_PHONE],
  });

  let activeConfig = options.config ?? makeConfig(options.workspaceDir);
  const launchCalls: AgentLaunchParams[] = [];
  const readCalls: string[] = [];
  const resumeCalls: AgentResumeParams[] = [];
  const focusCalls: Array<{ conversationId: string; activeTerminalId?: string | null }> = [];

  const defaultHost: OrcaAgentHostAdapter = {
    async read(conversationId: string): Promise<AgentReadResult> {
      readCalls.push(conversationId);
      return { status: 'not_found' };
    },
    async launch(params: AgentLaunchParams): Promise<AgentLaunchResponse> {
      launchCalls.push(params);
      return {
        conversationId: `conv-${launchCalls.length}`,
        activeTerminalId: `term-${launchCalls.length}`,
      };
    },
    async resume(params: AgentResumeParams): Promise<AgentResumeResponse> {
      resumeCalls.push(params);
      return {
        conversationId: params.conversationId,
        activeTerminalId: `resumed-term-${resumeCalls.length}`,
        focused: true,
      };
    },
    async focus(target): Promise<void> {
      focusCalls.push(target);
    },
  };

  const agentHost: OrcaAgentHostAdapter = {
    read: options.agentHost?.read ?? defaultHost.read,
    launch: options.agentHost?.launch ?? defaultHost.launch,
    ...(options.agentHost && 'resume' in options.agentHost
      ? options.agentHost.resume !== undefined
        ? { resume: options.agentHost.resume }
        : {}
      : { resume: defaultHost.resume! }),
    ...(options.agentHost && 'focus' in options.agentHost
      ? options.agentHost.focus !== undefined
        ? { focus: options.agentHost.focus }
        : {}
      : { focus: defaultHost.focus! }),
  };

  const launcher = new AgentLauncher({
    eventStore,
    accessGuard,
    agentHost,
    getActiveConfig: () => activeConfig,
    resolveCallerForEvent: (evt) => (evt.ownerId === OWNER_ID ? makeCallerIdentity() : undefined),
    ...(attachmentStore ? { attachmentStore } : {}),
    allowedRoots: [options.workspaceDir],
    ...(options.fsHooks ? { fsHooks: options.fsHooks } : {}),
    ...(options.launchTimeoutMs !== undefined ? { launchTimeoutMs: options.launchTimeoutMs } : {}),
    ...(options.readTimeoutMs !== undefined ? { readTimeoutMs: options.readTimeoutMs } : {}),
    now: () => DEFAULT_NOW_MS,
  });

  return {
    stateDir,
    eventStore,
    attachmentStore,
    accessGuard,
    launcher,
    agentHost,
    launchCalls,
    readCalls,
    resumeCalls,
    focusCalls,
    setActiveConfig(next: NotifyConfig) {
      activeConfig = next;
    },
    cleanup() {
      eventStore.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

describe('EventStore persistent conversation session tracking', () => {
  it('persists conversationId, activeTerminalId, and status distinctly across reopen and guards against conflicts', () => {
    const stateDir = makeTempDir();
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    try {
      let eventId = '';
      {
        const store = new EventStore(stateDir);
        try {
          const event = createAcceptedEvent(store, workspaceDir);
          eventId = event.id;
          assert.equal(event.conversationId, null);
          assert.equal(event.conversationStatus, 'none');
          assert.equal(event.activeTerminalId, null);

          store.updateConversationSession(event.id, {
            status: 'launching',
            activeTerminalId: null,
          });
          assert.equal(store.getConversationSession(event.id)?.status, 'launching');

          const active = store.updateConversationSession(event.id, {
            conversationId: 'session-persist-1',
            activeTerminalId: 'term-ephemeral-1',
            status: 'active',
          });
          assert.equal(active?.conversationId, 'session-persist-1');
          assert.equal(active?.activeTerminalId, 'term-ephemeral-1');
          assert.equal(active?.status, 'active');

          // Refuse silent overwrite of existing persistent conversationId
          assert.throws(
            () =>
              store.updateConversationSession(event.id, {
                conversationId: 'session-different-2',
                status: 'active',
              }),
            (err: unknown) =>
              err instanceof EventStoreError && err.code === 'STORE_CONVERSATION_CONFLICT',
          );

          // Invalid status rejected cleanly
          assert.throws(
            () =>
              store.updateConversationSession(event.id, {
                status: 'bogus' as 'active',
              }),
            (err: unknown) => err instanceof EventStoreError && err.code === 'STORE_INVALID_VALUE',
          );

          // Terminal exited while persistent session survives
          store.updateConversationSession(event.id, {
            activeTerminalId: null,
            status: 'resumable',
          });
        } finally {
          store.close();
        }
      }

      // Reopen store and verify state persisted cleanly with schema version still 2
      const reopened = new EventStore(stateDir);
      try {
        assert.equal(reopened.getSchemaVersion(), 2);
        const loaded = reopened.getById(eventId);
        assert.ok(loaded);
        assert.equal(loaded.conversationId, 'session-persist-1');
        assert.equal(loaded.activeTerminalId, null);
        assert.equal(loaded.conversationStatus, 'resumable');
      } finally {
        reopened.close();
      }
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe('AgentLauncher user confirmation and non-auto-launch guarantees', () => {
  it('never calls agent.launch on previewHandoff, cancelConfirmation, or unconfirmed/details launch', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    const h = createHarness({ workspaceDir });
    try {
      const detailsEvent = createAcceptedEvent(h.eventStore, workspaceDir, {
        clickBehavior: 'details',
      });
      const convEvent = createAcceptedEvent(h.eventStore, workspaceDir, {
        clickBehavior: 'conversation',
      });

      const preview = await h.launcher.previewHandoff(makeAuthorizedContext(), convEvent.id, {
        locale: 'zh-CN',
      });
      assert.equal(preview.canInvestigate, true);
      assert.equal(preview.shareAttachmentsDefault, false);
      assert.equal(preview.locale, 'zh-CN');
      assert.equal(preview.promptSource, 'builtin');
      assert.equal(preview.existingConversation, null);
      assert.ok(preview.target);
      // Must not expose raw host cwd in preview target
      assert.equal('cwd' in preview.target, false);
      assert.equal(h.launchCalls.length, 0);

      const unconfirmedDetails = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: detailsEvent.id,
        confirmed: false,
      });
      assert.equal(unconfirmedDetails.outcome, 'confirmation_required');
      assert.equal(h.launchCalls.length, 0);

      const unconfirmedConv = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: convEvent.id,
        confirmed: false,
      });
      assert.equal(unconfirmedConv.outcome, 'confirmation_required');
      assert.equal(h.launchCalls.length, 0);

      // Headless controller open + cancel never invokes launch
      const controller = new HandoffController({
        client: {
          preview: (id, locale) =>
            h.launcher.previewHandoff(
              makeAuthorizedContext(),
              id,
              locale !== undefined ? { locale } : {},
            ),
          launch: (input) => h.launcher.confirmAndLaunch(makeAuthorizedContext(), input),
          checkExisting: (id) => h.launcher.reconcileUncertainLaunch(makeAuthorizedContext(), id),
        },
      });
      await controller.openConfirmation(convEvent.id);
      assert.equal(controller.getState().open, true);
      assert.equal(controller.getState().shareAttachments, false);
      controller.cancelConfirmation();
      assert.equal(controller.getState().open, false);
      assert.equal(h.launchCalls.length, 0);
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe('AgentLauncher single-flight concurrency control', () => {
  it('executes agent.launch at most once for double-clicks and concurrent two-device confirmations', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    let resolveLaunch!: (res: AgentLaunchResponse) => void;
    let hostLaunchCount = 0;

    const h = createHarness({
      workspaceDir,
      agentHost: {
        async launch() {
          hostLaunchCount += 1;
          return new Promise<AgentLaunchResponse>((resolve) => {
            resolveLaunch = resolve;
          });
        },
      },
    });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir);
      const macCall = h.launcher.confirmAndLaunch(makeAuthorizedContext(DEVICE_MAC), {
        eventId: event.id,
        confirmed: true,
      });
      const phoneCall = h.launcher.confirmAndLaunch(makeAuthorizedContext(DEVICE_PHONE), {
        eventId: event.id,
        confirmed: true,
      });

      await new Promise((r) => setTimeout(r, 15));
      assert.equal(hostLaunchCount, 1);
      resolveLaunch({ conversationId: 'conv-single-1', activeTerminalId: 'term-single-1' });

      const [macResult, phoneResult] = await Promise.all([macCall, phoneCall]);
      assert.equal(macResult.outcome, 'launched');
      assert.equal(phoneResult.outcome, 'launched');
      assert.equal(macResult.conversationId, 'conv-single-1');
      assert.equal(phoneResult.conversationId, 'conv-single-1');
      assert.equal(hostLaunchCount, 1);

      const session = h.eventStore.getConversationSession(event.id);
      assert.equal(session?.conversationId, 'conv-single-1');
      assert.equal(session?.activeTerminalId, 'term-single-1');
      assert.equal(session?.status, 'active');

      // Persisted launching guard prevents another launcher instance from duplicating
      const event2 = createAcceptedEvent(h.eventStore, workspaceDir);
      h.eventStore.updateConversationSession(event2.id, { status: 'launching' });
      const blocked = await h.launcher.confirmAndLaunch(makeAuthorizedContext(DEVICE_MAC), {
        eventId: event2.id,
        confirmed: true,
      });
      assert.equal(blocked.outcome, 'already_launching');
      assert.equal(hostLaunchCount, 1);
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('prevents double-submit inside HandoffController', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    let launchCalls = 0;
    let release!: () => void;
    const h = createHarness({
      workspaceDir,
      agentHost: {
        async launch() {
          launchCalls += 1;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return { conversationId: 'conv-ctrl-1', activeTerminalId: 'term-ctrl-1' };
        },
      },
    });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir);
      const controller = new HandoffController({
        client: {
          preview: (id, locale) =>
            h.launcher.previewHandoff(
              makeAuthorizedContext(),
              id,
              locale !== undefined ? { locale } : {},
            ),
          launch: (input) => h.launcher.confirmAndLaunch(makeAuthorizedContext(), input),
          checkExisting: (id) => h.launcher.reconcileUncertainLaunch(makeAuthorizedContext(), id),
        },
      });
      await controller.openConfirmation(event.id);

      const first = controller.confirmLaunch();
      const second = controller.confirmLaunch();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(launchCalls, 1);
      assert.equal(controller.getState().submitting, true);
      release();

      const [r1, r2] = await Promise.all([first, second]);
      assert.equal(launchCalls, 1);
      assert.equal(r1.open, false);
      assert.equal(r2.submitting, true);
      assert.equal(controller.getState().open, false);
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe('AgentLauncher optional attachment sharing and secondary re-authorization', () => {
  it('omits attachments by default and shares only validated host-local path + MIME on explicit opt-in', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    const h = createHarness({ workspaceDir, withAttachmentStore: true });
    try {
      assert.ok(h.attachmentStore);
      const eventId = randomUUID();
      const attId = randomUUID();
      const validated: ValidatedAttachment = {
        id: attId,
        displayFilename: 'screenshot.png',
        mimeType: 'image/png',
        sizeBytes: TINY_PNG.length,
        width: 1,
        height: 1,
        sha256: 'a'.repeat(64),
        bytes: TINY_PNG,
      };
      const storedAtts = h.attachmentStore.writeEventAttachments(eventId, [validated]);

      // Add a synthetic unvalidated attachment pointing outside attachmentsDir
      const bogusAtt = {
        id: randomUUID(),
        filename: 'escape.png',
        mimeType: 'image/png',
        sizeBytes: 10,
        sha256: 'b'.repeat(64),
        storedPath: '/etc/passwd',
      };

      const eventNoShare = createAcceptedEvent(h.eventStore, workspaceDir, {
        id: eventId,
        attachments: [...storedAtts, bogusAtt],
      });

      const preview = await h.launcher.previewHandoff(makeAuthorizedContext(), eventNoShare.id);
      assert.equal(preview.shareAttachmentsDefault, false);
      assert.equal(preview.availableAttachments.length, 2);
      assert.equal('storedPath' in preview.availableAttachments[0]!, false);

      // Default launch (shareAttachments omitted) -> zero attachments shared
      const resDefault = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: eventNoShare.id,
        confirmed: true,
      });
      assert.equal(resDefault.outcome, 'launched');
      if (resDefault.outcome === 'launched') {
        assert.equal(resDefault.sharedAttachmentCount, 0);
      }
      assert.doesNotMatch(h.launchCalls[0]!.prompt, /screenshot\.png/);
      assert.doesNotMatch(h.launchCalls[0]!.prompt, /\/etc\/passwd/);

      // Second event with explicit shareAttachments: true -> only validated host-local path + MIME
      const eventId2 = randomUUID();
      const attId2 = randomUUID();
      const storedAtts2 = h.attachmentStore.writeEventAttachments(eventId2, [
        { ...validated, id: attId2 },
      ]);
      const eventShare = createAcceptedEvent(h.eventStore, workspaceDir, {
        id: eventId2,
        attachments: [...storedAtts2, bogusAtt],
      });
      const expectedPath = path.join(
        fs.realpathSync(h.attachmentStore.attachmentsDir),
        eventId2,
        `${attId2}.png`,
      );

      const resShared = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: eventShare.id,
        confirmed: true,
        shareAttachments: true,
      });
      assert.equal(resShared.outcome, 'launched');
      if (resShared.outcome === 'launched') {
        assert.equal(resShared.sharedAttachmentCount, 1);
      }
      const prompt = h.launchCalls[1]!.prompt;
      assert.match(prompt, /may be read directly/i);
      assert.ok(prompt.includes(`${expectedPath} (image/png)`));
      assert.ok(!prompt.includes('/etc/passwd'));
      assert.ok(!prompt.includes(TINY_PNG.toString('base64')));
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('blocks launch when caller, project, prompt permission, or directory changes before confirm', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    const swappedDir = makeTempDir('oni-handoff-swapped-');
    let currentRealDir = workspaceDir;
    const fsHooks: ConversationFsHooks = {
      lstatSync: () => ({
        isSymbolicLink: () => false,
        isDirectory: () => true,
      }),
      realpathSync: (p: string) => (p === workspaceDir ? currentRealDir : p),
    };

    const h = createHarness({ workspaceDir, fsHooks });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir, {
        customPrompt: true,
        conversationPrompt: 'Check failing stage carefully.',
      });

      const preview = await h.launcher.previewHandoff(makeAuthorizedContext(), event.id);
      assert.equal(preview.canInvestigate, true);
      assert.equal(preview.promptSource, 'request');

      // 1. Revoke allowPrompt before confirm
      const noPromptConfig = makeConfig(workspaceDir);
      h.setActiveConfig({
        ...noPromptConfig,
        callers: {
          [CALLER_ID]: {
            ...noPromptConfig.callers[CALLER_ID]!,
            policy: {
              ...noPromptConfig.callers[CALLER_ID]!.policy!,
              conversation: {
                ...noPromptConfig.callers[CALLER_ID]!.policy!.conversation!,
                allowPrompt: false,
              },
            },
          },
        },
      });
      const deniedPrompt = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: event.id,
        confirmed: true,
      });
      assert.equal(deniedPrompt.outcome, 'authorization_denied');
      assert.equal(deniedPrompt.outcome === 'authorization_denied' && deniedPrompt.code, 'prompt_not_allowed');
      assert.equal(h.launchCalls.length, 0);

      // 2. Restore prompt, revoke project
      const noProjectConfig = makeConfig(workspaceDir);
      h.setActiveConfig({
        ...noProjectConfig,
        callers: {
          [CALLER_ID]: {
            ...noProjectConfig.callers[CALLER_ID]!,
            policy: {
              ...noProjectConfig.callers[CALLER_ID]!.policy!,
              conversation: {
                ...noProjectConfig.callers[CALLER_ID]!.policy!.conversation!,
                allowedProjects: [],
              },
            },
          },
        },
      });
      const deniedProject = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: event.id,
        confirmed: true,
      });
      assert.equal(deniedProject.outcome, 'authorization_denied');
      assert.equal(deniedProject.outcome === 'authorization_denied' && deniedProject.code, 'project_not_allowed');

      // 3. Restore config, swap canonical target directory
      h.setActiveConfig(makeConfig(workspaceDir));
      currentRealDir = swappedDir;
      const deniedSwap = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: event.id,
        confirmed: true,
      });
      assert.equal(deniedSwap.outcome, 'authorization_denied');
      assert.equal(deniedSwap.outcome === 'authorization_denied' && deniedSwap.code, 'target_path_changed');

      // 4. Restore directory, disable caller
      currentRealDir = workspaceDir;
      const disabledCallerConfig = makeConfig(workspaceDir);
      h.setActiveConfig({
        ...disabledCallerConfig,
        callers: {
          [CALLER_ID]: {
            ...disabledCallerConfig.callers[CALLER_ID]!,
            enabled: false,
          },
        },
      });
      const deniedCaller = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: event.id,
        confirmed: true,
      });
      assert.equal(deniedCaller.outcome, 'authorization_denied');
      assert.equal(deniedCaller.outcome === 'authorization_denied' && deniedCaller.code, 'caller_unauthorized');
      assert.equal(h.launchCalls.length, 0);
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
      fs.rmSync(swappedDir, { recursive: true, force: true });
    }
  });
});

describe('AgentLauncher persistent reuse, post-restart recovery, and error handling', () => {
  it('focuses active terminal or resumes persistent session after process exit without launching a duplicate', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    let readMode: 'active' | 'resumable' = 'active';
    const h = createHarness({
      workspaceDir,
      agentHost: {
        async read(conversationId) {
          if (readMode === 'active') {
            return {
              status: 'active',
              conversationId,
              activeTerminalId: 'term-live-9',
            };
          }
          return {
            status: 'resumable',
            conversationId,
            activeTerminalId: null,
            canResume: true,
          };
        },
      },
    });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir);
      h.eventStore.updateConversationSession(event.id, {
        conversationId: 'conv-persist-7',
        activeTerminalId: 'term-old-1',
        status: 'active',
      });

      const focused = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: event.id,
        confirmed: true,
      });
      assert.equal(focused.outcome, 'reused_active');
      if (focused.outcome === 'reused_active') {
        assert.equal(focused.action, 'focused_active');
        assert.equal(focused.conversationId, 'conv-persist-7');
        assert.equal(focused.activeTerminalId, 'term-live-9');
      }
      assert.equal(h.launchCalls.length, 0);
      assert.equal(h.focusCalls.length, 1);

      // Simulate host restart where original process exited
      readMode = 'resumable';
      const resumed = await h.launcher.openExistingConversation(makeAuthorizedContext(), event.id);
      assert.equal(resumed.outcome, 'resumed_session');
      if (resumed.outcome === 'resumed_session') {
        assert.equal(resumed.action, 'resumed_session');
        assert.equal(resumed.conversationId, 'conv-persist-7');
        assert.equal(resumed.activeTerminalId, 'resumed-term-1');
      }
      assert.equal(h.launchCalls.length, 0);
      assert.equal(h.resumeCalls.length, 1);

      const session = h.eventStore.getConversationSession(event.id);
      assert.equal(session?.conversationId, 'conv-persist-7');
      assert.equal(session?.activeTerminalId, 'resumed-term-1');
      assert.equal(session?.status, 'active');
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('returns resume_unavailable when host lacks resume capability', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    const h = createHarness({
      workspaceDir,
      agentHost: {
        async read(conversationId) {
          return { status: 'resumable', conversationId, canResume: false };
        },
        resume: undefined,
      },
    });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir);
      h.eventStore.updateConversationSession(event.id, {
        conversationId: 'conv-no-resume',
        status: 'resumable',
      });
      const result = await h.launcher.openExistingConversation(makeAuthorizedContext(), event.id);
      assert.equal(result.outcome, 'resume_unavailable');
      if (result.outcome === 'resume_unavailable') {
        assert.deepEqual(result.recoveryActions, ['check_existing', 'start_new_after_confirm']);
      }
      assert.equal(h.launchCalls.length, 0);
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('marks launch uncertain on timeout without silent retry and reconciles safely', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    let launchAttempts = 0;
    const h = createHarness({
      workspaceDir,
      launchTimeoutMs: 30,
      agentHost: {
        async launch() {
          launchAttempts += 1;
          return new Promise<AgentLaunchResponse>(() => {});
        },
      },
    });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir);
      const controller = new HandoffController({
        client: {
          preview: (id, locale) =>
            h.launcher.previewHandoff(
              makeAuthorizedContext(),
              id,
              locale !== undefined ? { locale } : {},
            ),
          launch: (input) => h.launcher.confirmAndLaunch(makeAuthorizedContext(), input),
          checkExisting: (id) => h.launcher.reconcileUncertainLaunch(makeAuthorizedContext(), id),
        },
      });
      await controller.openConfirmation(event.id);
      const state = await controller.confirmLaunch();
      assert.equal(launchAttempts, 1);
      assert.equal(state.open, true);
      assert.equal(state.lastResult?.outcome, 'uncertain');
      assert.deepEqual(state.recoveryActions, ['check_existing', 'retry_after_check']);
      assert.equal(h.eventStore.getConversationSession(event.id)?.status, 'uncertain');

      // Naive confirm without acknowledging uncertain check must NOT launch a second Agent
      const blocked = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: event.id,
        confirmed: true,
      });
      assert.equal(blocked.outcome, 'uncertain');
      assert.equal(launchAttempts, 1);

      const checked = await controller.checkExistingAfterUncertain();
      assert.equal(checked.lastResult?.outcome, 'uncertain');
      assert.equal(launchAttempts, 1);
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('returns session_lost for missing sessions and requires explicit confirmation before replacement', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    let hostState: 'not_found' | 'active' = 'not_found';
    const h = createHarness({
      workspaceDir,
      agentHost: {
        async read(conversationId) {
          if (hostState === 'active') {
            return { status: 'active', conversationId, activeTerminalId: 'term-still-alive' };
          }
          return { status: 'not_found' };
        },
      },
    });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir);
      h.eventStore.updateConversationSession(event.id, {
        conversationId: 'conv-lost-1',
        status: 'active',
      });

      const controller = new HandoffController({
        client: {
          preview: (id, locale) =>
            h.launcher.previewHandoff(
              makeAuthorizedContext(),
              id,
              locale !== undefined ? { locale } : {},
            ),
          launch: (input) => h.launcher.confirmAndLaunch(makeAuthorizedContext(), input),
          checkExisting: (id) => h.launcher.reconcileUncertainLaunch(makeAuthorizedContext(), id),
        },
      });
      await controller.openConfirmation(event.id);
      const lostState = await controller.confirmLaunch();
      assert.equal(lostState.lastResult?.outcome, 'session_lost');
      assert.deepEqual(lostState.recoveryActions, ['start_new_after_confirm']);
      assert.equal(h.launchCalls.length, 0);

      // If host actually still has the session active on replacement check, reuse instead of replacing
      hostState = 'active';
      const staleReplace = await h.launcher.confirmAndLaunch(makeAuthorizedContext(), {
        eventId: event.id,
        confirmed: true,
        replaceLostSession: true,
      });
      assert.equal(staleReplace.outcome, 'reused_active');
      assert.equal(h.launchCalls.length, 0);

      // Now confirm host truly lost the session and explicitly replace via controller
      hostState = 'not_found';
      const replacedState = await controller.confirmStartReplacementAfterLoss();
      assert.equal(replacedState.open, false);
      assert.equal(replacedState.lastResult?.outcome, 'launched');
      assert.equal(h.launchCalls.length, 1);
      assert.equal(h.eventStore.getById(event.id)?.conversationId, 'conv-1');
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});

describe('Access guard enforcement and WorkerLifecycleManager RPC wiring', () => {
  it('rejects HTTP tokens, wrong host, unpaired/revoked devices, and unauthorized panels', async () => {
    const workspaceDir = makeTempDir('oni-handoff-ws-');
    const h = createHarness({ workspaceDir });
    try {
      const event = createAcceptedEvent(h.eventStore, workspaceDir);
      h.accessGuard.revokeDevice('device-revoked');

      const badContexts: Array<[InboxAccessContext, string]> = [
        [{ ...makeAuthorizedContext(), authKind: 'http_token', bearerToken: 'pn_x' }, 'http_token_forbidden'],
        [{ ...makeAuthorizedContext(), hostId: 'wrong-host' }, 'wrong_host'],
        [{ ...makeAuthorizedContext(), deviceId: 'device-unpaired' }, 'unauthorized_device'],
        [{ ...makeAuthorizedContext(), deviceId: 'device-revoked' }, 'revoked_device'],
        [{ ...makeAuthorizedContext(), panelId: 'other-panel' }, 'unauthorized_panel'],
      ];

      for (const [ctx, expectedCode] of badContexts) {
        await assert.rejects(
          () => h.launcher.previewHandoff(ctx, event.id),
          (err: unknown) => err instanceof InboxAccessError && err.code === expectedCode,
        );
        await assert.rejects(
          () => h.launcher.confirmAndLaunch(ctx, { eventId: event.id, confirmed: true }),
          (err: unknown) => err instanceof InboxAccessError && err.code === expectedCode,
        );
        await assert.rejects(
          () => h.launcher.openExistingConversation(ctx, event.id),
          (err: unknown) => err instanceof InboxAccessError && err.code === expectedCode,
        );
        await assert.rejects(
          () => h.launcher.reconcileUncertainLaunch(ctx, event.id),
          (err: unknown) => err instanceof InboxAccessError && err.code === expectedCode,
        );
      }

      // Wire into WorkerLifecycleManager and verify RPC handlers
      const handlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
      const methods = new Set([
        'notifications.show',
        'storage.get',
        'storage.set',
        'statusBar.update',
        'agent.launch',
        'agent.read',
        'agent.resume',
      ]);
      const orca: OrcaWorkerContext = {
        api: { major: 1, minor: 10 },
        grantedCapabilities: ['notifications:show', 'storage:own'],
        host: {
          has: (m) => methods.has(m),
          async call(method) {
            if (method === 'agent.launch') {
              return { conversationId: 'rpc-conv-1', activeTerminalId: 'rpc-term-1' } as never;
            }
            if (method === 'agent.read') {
              return { status: 'not_found' } as never;
            }
            return { ok: true } as never;
          },
        },
        panels: {
          handle(name, fn) {
            handlers.set(name, fn);
            return {
              dispose() {
                handlers.delete(name);
              },
            };
          },
        },
      };

      const mgr = new WorkerLifecycleManager(orca, 1, { agentLauncher: h.launcher });
      await mgr.start();
      try {
        assert.equal(handlers.has('inbox.conversation.preview'), true);
        assert.equal(handlers.has('inbox.conversation.launch'), true);
        assert.equal(handlers.has('inbox.conversation.check'), true);

        const rpcPreview = (await handlers.get('inbox.conversation.preview')!({
          context: makeAuthorizedContext(),
          eventId: event.id,
        })) as { canInvestigate: boolean };
        assert.equal(rpcPreview.canInvestigate, true);

        const rpcUnconfirmed = (await handlers.get('inbox.conversation.launch')!({
          context: makeAuthorizedContext(),
          eventId: event.id,
          confirmed: 'yes',
        })) as { outcome: string };
        assert.equal(rpcUnconfirmed.outcome, 'confirmation_required');

        const rpcCheck = (await handlers.get('inbox.conversation.check')!({
          context: makeAuthorizedContext(),
          eventId: event.id,
        })) as { outcome: string };
        assert.equal(rpcCheck.outcome, 'no_existing_conversation');

        await assert.rejects(
          async () =>
            handlers.get('inbox.conversation.launch')!({
              context: { ...makeAuthorizedContext(), authKind: 'http_token' },
              eventId: event.id,
              confirmed: true,
            }),
          (err: unknown) => err instanceof InboxAccessError && err.code === 'http_token_forbidden',
        );
      } finally {
        await mgr.dispose();
      }
    } finally {
      h.cleanup();
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('adapts OrcaWorkerContext host calls cleanly via createOrcaAgentHostAdapter', async () => {
    const missing = createOrcaAgentHostAdapter(null);
    await assert.rejects(
      () => missing.read('conv-1'),
      (err: unknown) => err instanceof AgentLauncherError && err.code === 'host_unavailable',
    );

    const methods = new Set(['agent.read', 'agent.launch', 'agent.resume', 'agent.focus']);
    const adapter = createOrcaAgentHostAdapter({
      host: {
        has: (m) => methods.has(m),
        async call(method, params) {
          if (method === 'agent.read') {
            return {
              status: 'active',
              conversationId: params?.conversationId,
              activeTerminalId: 't-1',
            } as never;
          }
          if (method === 'agent.launch') {
            return { conversationId: 'c-new', activeTerminalId: 't-new' } as never;
          }
          if (method === 'agent.resume') {
            return { conversationId: params?.conversationId, activeTerminalId: 't-res', focused: true } as never;
          }
          return { ok: true } as never;
        },
      },
    });

    const read = await adapter.read('c-1');
    assert.deepEqual(read, { status: 'active', conversationId: 'c-1', activeTerminalId: 't-1' });
    const launched = await adapter.launch({
      cwd: '/tmp/ws',
      provider: 'claude/default',
      model: 'claude/default',
      prompt: 'test',
    });
    assert.deepEqual(launched, { conversationId: 'c-new', activeTerminalId: 't-new' });
    const resumed = await adapter.resume!({ conversationId: 'c-1' });
    assert.deepEqual(resumed, { conversationId: 'c-1', activeTerminalId: 't-res', focused: true });
    await adapter.focus!({ conversationId: 'c-1', activeTerminalId: 't-1' });
  });
});
