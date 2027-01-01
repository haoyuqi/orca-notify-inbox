import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  AgentLauncher,
  AttachmentPreviewController,
  AttachmentPreviewService,
  AttachmentStore,
  CallerAuthenticator,
  EventStore,
  GENERIC_SENSITIVE_PUSH_BODY,
  GENERIC_SENSITIVE_PUSH_TITLE,
  HandoffController,
  INBOX_PANEL_ID,
  INBOX_PLUGIN_ID,
  InboxAccessError,
  InboxAccessGuard,
  InboxDetailController,
  InboxListController,
  InboxRealtimeHub,
  InboxService,
  RateLimiter,
  SUPPORTED_UI_LOCALES,
  SubmissionService,
  SubmitHttpServer,
  UI_MESSAGES,
  UI_MESSAGE_KEYS,
  buildNativeNotificationPayload,
  createTranslator,
  deriveCallerOwnerId,
  formatInboxStatusBar,
  getLayoutAttributes,
  getLocaleDirection,
  hashSubmissionToken,
  isHttpSubmissionRouteAllowed,
  renderSafeMarkdownHtml,
  type AgentLaunchParams,
  type AgentLaunchResponse,
  type AgentReadResult,
  type AgentResumeParams,
  type AgentResumeResponse,
  type CallerIdentity,
  type InboxAccessContext,
  type InboxDelta,
  type NativeNotificationPayload,
  type NotifyConfig,
  type OrcaAgentHostAdapter,
  type StoredEvent,
} from '../../src/index.ts';

const tempDirs: string[] = [];
const openClosers: Array<() => Promise<void> | void> = [];

function createTempDir(prefix = 'oni-e2e-ui-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (let i = 0; i < body.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ body[i]!) & 0xff]! ^ (crc >>> 8);
  }
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function makeSyntheticPng(width = 4, height = 4): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4), 0);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeSyntheticPdf(pageCount = 2): Buffer {
  const objects: Array<{ num: number; body: string; stream?: Buffer }> = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
  ];
  const kidRefs: string[] = [];
  let nextObj = 3;
  const pageEntries: Array<{ pageObj: number; contentObj: number; text: string }> = [];
  for (let p = 1; p <= pageCount; p += 1) {
    const pageObj = nextObj++;
    const contentObj = nextObj++;
    kidRefs.push(`${pageObj} 0 R`);
    pageEntries.push({ pageObj, contentObj, text: `Page ${p} report` });
  }
  objects.push({
    num: 2,
    body: `<< /Type /Pages /Kids [${kidRefs.join(' ')}] /Count ${pageCount} >>`,
  });
  for (const entry of pageEntries) {
    const stream = Buffer.from(`BT /F1 12 Tf 10 10 Td (${entry.text}) Tj ET`, 'latin1');
    objects.push({
      num: entry.pageObj,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${entry.contentObj} 0 R >>`,
    });
    objects.push({
      num: entry.contentObj,
      body: `<< /Length ${stream.length} >>`,
      stream,
    });
  }

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\x80\x81\x82\x83\n', 'latin1')];
  let offset = chunks[0]!.length;
  const maxObjNum = objects.reduce((m, o) => Math.max(m, o.num), 0);
  const offsets = new Array<number>(maxObjNum + 1).fill(0);
  for (const obj of objects) {
    offsets[obj.num] = offset;
    const head = Buffer.from(`${obj.num} 0 obj\n${obj.body}`, 'latin1');
    chunks.push(head);
    offset += head.length;
    if (obj.stream) {
      const sStart = Buffer.from('\nstream\n', 'latin1');
      const sEnd = Buffer.from('\nendstream\nendobj\n', 'latin1');
      chunks.push(sStart, obj.stream, sEnd);
      offset += sStart.length + obj.stream.length + sEnd.length;
    } else {
      const end = Buffer.from('\nendobj\n', 'latin1');
      chunks.push(end);
      offset += end.length;
    }
  }
  const xrefOffset = offset;
  const xrefLines = [`xref\n0 ${maxObjNum + 1}\n`, '0000000000 65535 f \n'];
  for (let i = 1; i <= maxObjNum; i += 1) {
    const off = String(offsets[i] ?? 0).padStart(10, '0');
    xrefLines.push(`${off} ${offsets[i] ? '00000 n' : '65535 f'} \n`);
  }
  chunks.push(Buffer.from(xrefLines.join(''), 'latin1'));
  chunks.push(
    Buffer.from(
      `trailer\n<< /Size ${maxObjNum + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(chunks);
}

async function httpJson(
  port: number,
  method: 'POST' | 'GET',
  reqPath: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  return await new Promise((resolve, reject) => {
    const raw = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (raw !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(raw, 'utf8'));
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (raw !== undefined) req.write(raw);
    req.end();
  });
}

afterEach(async () => {
  while (openClosers.length > 0) {
    const close = openClosers.pop()!;
    try {
      await close();
    } catch {
      // Already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('end-to-end inbox UI, realtime sync, previews, Agent handoff, and privacy regression', () => {
  it('runs HTTP submission through InboxService, RealtimeHub, AttachmentPreview, AgentLauncher, and UI controllers with strict privacy boundaries', async () => {
    const stateDir = createTempDir('oni-e2e-inbox-');
    const workspaceDir = createTempDir('oni-e2e-ws-');
    const token = `pn_uikey1.${'u'.repeat(32)}`;
    const tokenHash = hashSubmissionToken(token);
    const callerId = 'ui-bot';
    const keyId = 'uikey1';
    const ownerId = deriveCallerOwnerId(callerId, { id: keyId, tokenHash });

    let activeConfig: NotifyConfig = {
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
        projects: { app: workspaceDir },
        models: {
          'claude/default': {
            modeIds: ['agent', 'plan'],
            thinkingOptionIds: ['low', 'medium', 'high'],
          },
        },
      },
      callers: {
        [callerId]: {
          schemaVersion: 2,
          enabled: true,
          keys: [{ id: keyId, tokenHash }],
          policy: {
            allowedSources: ['ci', 'digest', 'security', 'ops'],
            maxSeverity: 'critical',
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
    };

    const store = new EventStore(stateDir);
    const attachmentStore = new AttachmentStore(stateDir);
    const guard = new InboxAccessGuard({
      hostId: 'host-e2e',
      pairedDeviceIds: ['device-mac', 'device-phone'],
      authorizedHostSurfaces: ['host_notification_click'],
    });
    const hub = new InboxRealtimeHub({
      accessGuard: guard,
      getStats: () => store.getInboxStats(),
    });
    const inboxService = new InboxService({
      eventStore: store,
      accessGuard: guard,
      realtimeHub: hub,
    });
    const previewService = new AttachmentPreviewService({
      eventStore: store,
      attachmentStore,
      accessGuard: guard,
    });

    const pushPayloads: NativeNotificationPayload[] = [];
    const submissionService = new SubmissionService({
      eventStore: store,
      attachmentStore,
      rateLimiter: new RateLimiter({ globalCapacity: 30, callerCapacity: 30 }),
      getConfig: () => activeConfig,
      deliver: (event: StoredEvent) => {
        pushPayloads.push(buildNativeNotificationPayload(event));
        return {
          outcome: 'sent',
          hostAccepted: true,
          desktopDisplayed: false,
          mobileReceipt: 'unconfirmed',
        };
      },
    });

    const server = new SubmitHttpServer({
      host: '127.0.0.1',
      port: 0,
      authenticator: new CallerAuthenticator(activeConfig),
      onSubmit: async (caller, body) => {
        const res = await submissionService.submitNotification(caller, body);
        if (res.status === 201) {
          const id = (res.body as { id: string }).id;
          const stored = store.getById(id);
          if (stored) {
            inboxService.notifyEventCreated(stored);
          }
        }
        return res;
      },
      onGetStatus: (caller, eventId) => submissionService.getNotificationStatus(caller, eventId),
    });
    const addr = await server.listen();
    openClosers.push(async () => {
      await server.close();
      previewService.dispose();
      hub.dispose();
      store.close();
    });

    const macCtx: InboxAccessContext = {
      authKind: 'orca_device',
      hostId: 'host-e2e',
      deviceId: 'device-mac',
      sessionId: 'sess-mac',
      pluginId: INBOX_PLUGIN_ID,
      panelId: INBOX_PANEL_ID,
    };
    const phoneCtx: InboxAccessContext = {
      authKind: 'orca_device',
      hostId: 'host-e2e',
      deviceId: 'device-phone',
      sessionId: 'sess-phone',
      pluginId: INBOX_PLUGIN_ID,
      panelId: INBOX_PANEL_ID,
    };

    // Submit 4 events over real HTTP: normal, silent, sensitive, critical+attachments+conversation
    const normalRes = await httpJson(addr.port, 'POST', '/v1/notifications', token, {
      title: 'Normal build',
      body: 'Tests passed cleanly.',
      source: 'ci',
      severity: 'info',
    });
    assert.equal(normalRes.status, 201);

    const silentRes = await httpJson(addr.port, 'POST', '/v1/notifications', token, {
      title: 'Silent digest',
      body: 'No push notification expected.',
      source: 'digest',
      severity: 'info',
      silent: true,
    });
    assert.equal(silentRes.status, 201);

    const sensitiveSecret = 'TOP_SECRET_MARKER_948271';
    const sensitiveRes = await httpJson(addr.port, 'POST', '/v1/notifications', token, {
      title: 'Sensitive alert',
      body: `Confidential body containing ${sensitiveSecret}`,
      source: 'security',
      severity: 'warning',
      sensitive: true,
    });
    assert.equal(sensitiveRes.status, 201);
    const sensitiveId = (sensitiveRes.json as { id: string }).id;

    const critRes = await httpJson(addr.port, 'POST', '/v1/notifications', token, {
      title: 'Critical incident',
      body: 'Inspect attached screenshot and PDF report.',
      source: 'ops',
      severity: 'critical',
      clickBehavior: 'conversation',
      conversation: { project: 'app', provider: 'claude/default', modeId: 'agent' },
      attachments: [
        {
          filename: 'trace.png',
          mimeType: 'image/png',
          contentBase64: makeSyntheticPng(4, 4).toString('base64'),
        },
        {
          filename: 'report.pdf',
          mimeType: 'application/pdf',
          contentBase64: makeSyntheticPdf(2).toString('base64'),
        },
      ],
    });
    assert.equal(critRes.status, 201);
    const critId = (critRes.json as { id: string }).id;

    // 1. Privacy check: silent did not push (3 pushes total); sensitive push used generic copy only
    assert.equal(pushPayloads.length, 3);
    const sensitivePush = pushPayloads[1]!;
    assert.equal(sensitivePush.title, GENERIC_SENSITIVE_PUSH_TITLE);
    assert.equal(sensitivePush.body, GENERIC_SENSITIVE_PUSH_BODY);
    assert.ok(!JSON.stringify(pushPayloads).includes(sensitiveSecret));

    // 2. Privacy check: GET /v1/notifications/<uuid> returns allowlisted fields only
    const statusRes = await httpJson(addr.port, 'GET', `/v1/notifications/${critId}`, token);
    assert.equal(statusRes.status, 200);
    assert.deepEqual(Object.keys(statusRes.json as Record<string, unknown>).sort(), [
      'acceptedAt',
      'id',
      'openedAt',
      'rateLimit',
      'status',
    ]);

    // 3. Privacy check: Inbox list redacts sensitive bodyPreview & excludes body from search
    const sensitiveSearch = inboxService.list(macCtx, { filter: 'all', search: sensitiveSecret });
    assert.equal(sensitiveSearch.items.length, 0);
    const allList = inboxService.list(macCtx, { filter: 'all' });
    const sensRow = allList.items.find((i) => i.id === sensitiveId);
    assert.ok(sensRow);
    assert.equal(sensRow.bodyPreview, '');

    // 4. Privacy check: Status bar exposes only counts/phase, never titles/bodies/paths
    const stats = inboxService.getStats(macCtx);
    const bar = formatInboxStatusBar({ phase: 'running', listenerCount: 1, stats });
    assert.equal(bar.tone, 'danger'); // critical unread present
    assert.ok(!bar.text.includes(sensitiveSecret));
    assert.ok(!bar.tooltip.includes(sensitiveSecret));
    assert.ok(!bar.tooltip.includes(workspaceDir));

    // 5. Device access guard boundaries
    assert.equal(isHttpSubmissionRouteAllowed('POST', '/v1/notifications'), true);
    assert.equal(isHttpSubmissionRouteAllowed('GET', '/v1/inbox'), false);
    const invalidContexts: Array<{ ctx: InboxAccessContext; code: string }> = [
      { ctx: { ...macCtx, authKind: 'http_token' }, code: 'http_token_forbidden' },
      { ctx: { ...macCtx, hostId: 'host-other' }, code: 'wrong_host' },
      { ctx: { ...macCtx, deviceId: 'device-stranger' }, code: 'unauthorized_device' },
      { ctx: { ...macCtx, panelId: 'evil-panel' }, code: 'unauthorized_panel' },
    ];
    for (const tc of invalidContexts) {
      assert.throws(
        () => inboxService.list(tc.ctx, { filter: 'unread' }),
        (err: unknown) => err instanceof InboxAccessError && err.code === tc.code && err.status === 403,
      );
    }

    // 6. Multi-device read sync + offline click recovery via List & Detail controllers
    const macList = new InboxListController({
      client: {
        list: (q) => inboxService.list(macCtx, q),
        getStats: () => inboxService.getStats(macCtx),
      },
    });
    const phoneList = new InboxListController({
      client: {
        list: (q) => inboxService.list(phoneCtx, q),
        getStats: () => inboxService.getStats(phoneCtx),
      },
    });
    await macList.loadInitial();
    await phoneList.loadInitial();
    assert.equal(macList.getState().items.length, 4);
    assert.equal(phoneList.getState().items.length, 4);

    const subPhone = hub.subscribe(phoneCtx, (delta: InboxDelta) => {
      phoneList.applyDelta(delta);
    });

    const macDetail = new InboxDetailController({
      activeHostId: 'host-e2e',
      listController: macList,
      client: {
        getDetail: (id) => inboxService.getDetail(macCtx, id),
        markRead: (id, ver) => inboxService.markRead(macCtx, id, ver),
        markUnread: (id, ver) => inboxService.markUnread(macCtx, id, ver),
        markAllRead: (f) => inboxService.markAllRead(macCtx, f),
      },
    });

    // Open critical event on Mac -> marks read -> phone receives delta and removes from unread list
    await macDetail.openEvent(critId);
    assert.equal(macDetail.getState().detail?.id, critId);
    assert.equal(macDetail.getState().detail?.inboxUnread, false);
    assert.equal(phoneList.getState().items.some((i) => i.id === critId), false);

    // Offline click recovery on phone detail controller
    const phoneDetail = new InboxDetailController({
      activeHostId: 'host-e2e',
      initialOnline: false,
      client: {
        getDetail: (id) => inboxService.getDetail(phoneCtx, id),
        markRead: (id, ver) => inboxService.markRead(phoneCtx, id, ver),
        markUnread: (id, ver) => inboxService.markUnread(phoneCtx, id, ver),
        markAllRead: (f) => inboxService.markAllRead(phoneCtx, f),
      },
    });
    await phoneDetail.handleNotificationClick({ hostId: 'host-e2e', eventId: sensitiveId });
    assert.equal(phoneDetail.getState().pendingTarget?.eventId, sensitiveId);
    assert.equal(store.getById(sensitiveId)?.inboxUnread, true);

    await phoneDetail.handleReconnect();
    assert.equal(phoneDetail.getState().detail?.id, sensitiveId);
    assert.equal(store.getById(sensitiveId)?.inboxUnread, false);

    // 7. PDF collapsed by default + cache invalidation on host switch / revocation / deletion
    let pdfRenderCalls = 0;
    const previewController = new AttachmentPreviewController({
      activeHostId: 'host-e2e',
      client: {
        getImagePreview: (eid, aid) => previewService.getImagePreview(macCtx, eid, aid),
        getPdfPagePreview: (eid, aid, page) => {
          pdfRenderCalls += 1;
          return previewService.getPdfPagePreview(macCtx, eid, aid, page);
        },
      },
    });
    const critDetail = macDetail.getState().detail!;
    previewController.openEvent(critId, critDetail.attachments);
    assert.equal(pdfRenderCalls, 0); // PDF collapsed by default on detail open

    const pdfAtt = critDetail.attachments.find((a) => a.mimeType === 'application/pdf')!;
    await previewController.expandPdf(pdfAtt.id);
    assert.equal(pdfRenderCalls, 1);
    assert.equal(previewController.getState().cacheStats.entryCount, 1);

    // Event deletion invalidates preview cache
    previewController.applyDelta({
      type: 'event_deleted',
      hostEpoch: hub.hostEpoch,
      seq: 999,
      eventId: critId,
      inboxVersion: critDetail.inboxVersion + 1,
      timestamp: new Date().toISOString(),
    });
    assert.equal(previewController.getState().cacheStats.entryCount, 0);

    // 8. Agent handoff: explicit confirmation, double-click mutex, restart reuse, uncertain timeout, secondary re-auth
    let launchCalls = 0;
    let resumeCalls = 0;
    let hostMode: 'launch_ok' | 'timeout' = 'launch_ok';
    let terminalRunning = true;
    const sessions = new Map<string, { terminalId: string | null }>();

    const hostAdapter: OrcaAgentHostAdapter = {
      async launch(_params: AgentLaunchParams): Promise<AgentLaunchResponse> {
        launchCalls += 1;
        if (hostMode === 'timeout') {
          return await new Promise(() => {
            // Hang until timeout
          });
        }
        await new Promise((r) => setTimeout(r, 25));
        const convId = `conv-${launchCalls}`;
        const termId = `term-${launchCalls}`;
        sessions.set(convId, { terminalId: termId });
        return { conversationId: convId, activeTerminalId: termId };
      },
      async read(conversationId: string): Promise<AgentReadResult> {
        const s = sessions.get(conversationId);
        if (!s) return { status: 'not_found' };
        if (terminalRunning && s.terminalId) {
          return {
            status: 'active',
            conversationId,
            activeTerminalId: s.terminalId,
          };
        }
        return {
          status: 'resumable',
          conversationId,
          activeTerminalId: null,
          canResume: true,
        };
      },
      async focus(_target: {
        readonly conversationId: string;
        readonly activeTerminalId?: string | null;
      }): Promise<void> {
        return;
      },
      async resume(params: AgentResumeParams): Promise<AgentResumeResponse> {
        resumeCalls += 1;
        const termId = `term-resumed-${resumeCalls}`;
        sessions.set(params.conversationId, { terminalId: termId });
        terminalRunning = true;
        return { conversationId: params.conversationId, activeTerminalId: termId };
      },
    };

    const resolveCallerForEvent = (event: StoredEvent): CallerIdentity | undefined =>
      event.ownerId === ownerId ? { callerId, keyId, ownerId } : undefined;

    const launcher = new AgentLauncher({
      eventStore: store,
      accessGuard: guard,
      agentHost: hostAdapter,
      getActiveConfig: () => activeConfig,
      resolveCallerForEvent,
      launchTimeoutMs: 40,
      readTimeoutMs: 40,
    });

    const handoffController = new HandoffController({
      client: {
        preview: (eid, locale) => launcher.previewHandoff(macCtx, eid, locale ? { locale } : {}),
        launch: (input) => launcher.confirmAndLaunch(macCtx, input),
        checkExisting: (eid) => launcher.reconcileUncertainLaunch(macCtx, eid),
      },
    });

    // Preview never launches
    await handoffController.openConfirmation(critId, 'en');
    assert.equal(launchCalls, 0);
    assert.equal(handoffController.getState().shareAttachments, false);

    // Unconfirmed launch returns confirmation_required and never launches
    const unconfirmed = await launcher.confirmAndLaunch(macCtx, {
      eventId: critId,
      confirmed: false,
    });
    assert.equal(unconfirmed.outcome, 'confirmation_required');
    assert.equal(launchCalls, 0);

    // Concurrent two-device confirmation executes agent.launch at most once
    const [l1, l2] = await Promise.all([
      launcher.confirmAndLaunch(macCtx, { eventId: critId, confirmed: true }),
      launcher.confirmAndLaunch(phoneCtx, { eventId: critId, confirmed: true }),
    ]);
    assert.equal(launchCalls, 1);
    assert.ok(l1.outcome === 'launched' || l2.outcome === 'launched');

    // Simulate host restart (terminal exited, conversationId persisted) -> resumes instead of duplicating
    terminalRunning = false;
    const resumed = await launcher.confirmAndLaunch(macCtx, { eventId: critId, confirmed: true });
    assert.equal(resumed.outcome, 'resumed_session');
    assert.equal(resumeCalls, 1);
    assert.equal(launchCalls, 1);

    // Timeout produces uncertain outcome without silent retry on a fresh event
    const timeoutRes = await httpJson(addr.port, 'POST', '/v1/notifications', token, {
      title: 'Timeout launch target',
      body: 'Will time out on launch.',
      source: 'ops',
      severity: 'warning',
      clickBehavior: 'conversation',
      conversation: { project: 'app', provider: 'claude/default', modeId: 'agent' },
    });
    const timeoutEventId = (timeoutRes.json as { id: string }).id;
    hostMode = 'timeout';
    const uncertain = await launcher.confirmAndLaunch(macCtx, {
      eventId: timeoutEventId,
      confirmed: true,
    });
    assert.equal(uncertain.outcome, 'uncertain');
    assert.ok(uncertain.recoveryActions.includes('check_existing'));

    // Secondary re-authorization catches live directory swap (workspace deleted & replaced with symlink)
    const dirSwapRes = await httpJson(addr.port, 'POST', '/v1/notifications', token, {
      title: 'Dir swap target',
      body: 'Target directory will be swapped before launch.',
      source: 'ops',
      severity: 'warning',
      clickBehavior: 'conversation',
      conversation: { project: 'app', provider: 'claude/default', modeId: 'agent' },
    });
    const dirSwapEventId = (dirSwapRes.json as { id: string }).id;
    const escapedDir = createTempDir('oni-e2e-escaped-');
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.symlinkSync(escapedDir, workspaceDir);
    hostMode = 'launch_ok';
    const swappedResult = await launcher.confirmAndLaunch(macCtx, {
      eventId: dirSwapEventId,
      confirmed: true,
    });
    assert.equal(swappedResult.outcome, 'authorization_denied');

    // Restore real workspace dir, then test live policy revocation
    fs.unlinkSync(workspaceDir);
    fs.mkdirSync(workspaceDir, { mode: 0o700 });
    const reauthRes = await httpJson(addr.port, 'POST', '/v1/notifications', token, {
      title: 'Reauth check target',
      body: 'Policy will be revoked before launch.',
      source: 'ops',
      severity: 'warning',
      clickBehavior: 'conversation',
      conversation: { project: 'app', provider: 'claude/default', modeId: 'agent' },
    });
    const reauthEventId = (reauthRes.json as { id: string }).id;
    activeConfig = {
      ...activeConfig,
      callers: {
        [callerId]: {
          ...activeConfig.callers[callerId]!,
          policy: {
            ...activeConfig.callers[callerId]!.policy!,
            conversation: { enabled: false },
          },
        },
      },
    };
    const blocked = await launcher.confirmAndLaunch(macCtx, {
      eventId: reauthEventId,
      confirmed: true,
    });
    assert.equal(blocked.outcome, 'authorization_denied');

    subPhone.dispose();
    macDetail.dispose();
    phoneDetail.dispose();
    previewController.dispose();
    handoffController.dispose();
  });
});

describe('safe Markdown XSS defense, 9-locale/RTL i18n, panel DOM safety, and release artifact hygiene', () => {
  it('escapes HTML/XSS payloads, downgrades unsafe links, and verifies all 9 locales + Arabic RTL', () => {
    const xssMarkdown = [
      '<script>alert(1)</script>',
      '<img src=x onerror=alert(2)>',
      '[click me](javascript:alert(3))',
      '![remote](https://example.com/tracker.png)',
      '[safe](https://example.com/docs)',
    ].join('\n\n');

    const renderedHtml = renderSafeMarkdownHtml(xssMarkdown);
    assert.ok(!renderedHtml.includes('<script>'));
    assert.ok(!renderedHtml.includes('<img'));
    assert.ok(renderedHtml.includes('&lt;img src=x onerror=alert(2)&gt;'));
    assert.ok(!renderedHtml.includes('href="javascript:'));
    assert.ok(renderedHtml.includes('&lt;script&gt;'));
    assert.ok(renderedHtml.includes('[image: remote]'));
    assert.ok(renderedHtml.includes('rel="noopener noreferrer"'));

    assert.equal(SUPPORTED_UI_LOCALES.length, 9);
    for (const locale of SUPPORTED_UI_LOCALES) {
      const catalog = UI_MESSAGES[locale];
      assert.equal(Object.keys(catalog).length, UI_MESSAGE_KEYS.length);
      const translator = createTranslator(locale);
      for (const key of UI_MESSAGE_KEYS) {
        assert.ok(translator.t(key).length > 0, `Empty translation for ${locale}.${key}`);
      }
    }
    assert.equal(getLocaleDirection('ar'), 'rtl');
    assert.equal(getLocaleDirection('en'), 'ltr');
    const arAttrs = getLayoutAttributes('ar', 'dark');
    assert.equal(arAttrs.dir, 'rtl');
    assert.equal(arAttrs.lang, 'ar');
    assert.equal(arAttrs.theme, 'dark');
  });

  it('verifies panel/index.html DOM safety and release dry-run artifact hygiene', () => {
    const panelHtml = fs.readFileSync(path.resolve('panel/index.html'), 'utf8');
    assert.equal(/\binnerHTML\b|\bouterHTML\b|document\.write\s*\(|\beval\s*\(/i.test(panelHtml), false);
    assert.equal(/https?:\/\//i.test(panelHtml), false);
    assert.equal(/pn_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{20,}/.test(panelHtml), false);

    const raw = execFileSync('node', ['scripts/release-dry-run.mjs', '--tag', 'v0.1.0'], {
      encoding: 'utf8',
    });
    const result = JSON.parse(raw) as {
      ok: boolean;
      files: string[];
      errors: string[];
    };
    assert.equal(result.ok, true, result.errors.join('; '));
    for (const file of result.files) {
      assert.equal(/\.env\b|\.sqlite\b|\.db\b|secret|private\.key/i.test(file), false, `Disallowed release file: ${file}`);
    }
  });
});
