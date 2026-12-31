import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  AttachmentPreviewController,
  AttachmentPreviewError,
  AttachmentPreviewService,
  AttachmentStore,
  EventStore,
  InboxAccessError,
  InboxAccessGuard,
  InboxService,
  PdfPageRenderer,
  WorkerLifecycleManager,
  type ImageAttachmentPreview,
  type InboxAccessContext,
  type InboxAttachmentDto,
  type OrcaWorkerContext,
  type PdfPagePreview,
  type RenderedPdfPage,
  type RenderPdfPageOptions,
} from '../../src/index.ts';

const HOST_ID = 'host-primary';
const OTHER_HOST_ID = 'host-secondary';
const PAIRED_DEVICE = 'device-paired-1';
const REVOKED_DEVICE = 'device-revoked-1';
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeStateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-notify-preview-'));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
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

function makeSyntheticPng(width = 2, height = 2): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc(height * (1 + width * 3), 0x80);
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + width * 3)] = 0;
  }
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function makeSyntheticJpeg(): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11,
    0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0xff, 0xd9,
  ]);
}

function makeMultiPagePdf(pages: readonly string[]): Buffer {
  const objects: Array<{ num: number; body: string; stream?: Buffer }> = [];
  const kids: string[] = [];
  let nextNum = 3;
  for (const text of pages) {
    const pageNum = nextNum++;
    const contentNum = nextNum++;
    kids.push(`${pageNum} 0 R`);
    const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const contentStream = Buffer.from(`BT /F1 12 Tf 40 720 Td (${escaped}) Tj ET\n`, 'latin1');
    objects.push({
      num: pageNum,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /Contents ${contentNum} 0 R >>`,
    });
    objects.push({
      num: contentNum,
      body: `<< /Length ${contentStream.length} >>`,
      stream: contentStream,
    });
  }
  const allObjects = [
    { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { num: 2, body: `<< /Type /Pages /Count ${pages.length} /Kids [ ${kids.join(' ')} ] >>` },
    ...objects,
  ];
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n%\x80\x81\x82\x83\n', 'latin1')];
  let offset = chunks[0]!.length;
  const maxObjNum = allObjects.reduce((m, o) => Math.max(m, o.num), 0);
  const offsets = new Array<number>(maxObjNum + 1).fill(0);
  for (const obj of allObjects) {
    offsets[obj.num] = offset;
    const head = Buffer.from(`${obj.num} 0 obj\n${obj.body}`, 'latin1');
    chunks.push(head);
    offset += head.length;
    if (obj.stream) {
      const s = Buffer.from('\nstream\n', 'latin1');
      const e = Buffer.from('\nendstream\nendobj\n', 'latin1');
      chunks.push(s, obj.stream, e);
      offset += s.length + obj.stream.length + e.length;
    } else {
      const e = Buffer.from('\nendobj\n', 'latin1');
      chunks.push(e);
      offset += e.length;
    }
  }
  const xrefOffset = offset;
  let xref = `xref\n0 ${maxObjNum + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= maxObjNum; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  chunks.push(
    Buffer.from(
      `${xref}trailer\n<< /Size ${maxObjNum + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
      'latin1',
    ),
  );
  return Buffer.concat(chunks);
}

function validContext(overrides: Partial<InboxAccessContext> = {}): InboxAccessContext {
  return {
    authKind: 'orca_device',
    hostId: HOST_ID,
    deviceId: PAIRED_DEVICE,
    sessionId: 'session-1',
    pluginId: 'notify-inbox',
    panelId: 'inbox',
    ...overrides,
  };
}

function setupHostFixture() {
  const stateDir = makeStateDir();
  const eventStore = new EventStore(stateDir);
  const attachmentStore = new AttachmentStore(stateDir);
  const accessGuard = new InboxAccessGuard({
    hostId: HOST_ID,
    pairedDeviceIds: [PAIRED_DEVICE],
    revokedDeviceIds: [REVOKED_DEVICE],
  });
  const pdfRenderer = new PdfPageRenderer();
  const previewService = new AttachmentPreviewService({
    eventStore,
    attachmentStore,
    accessGuard,
    pdfRenderer,
  });
  const inboxService = new InboxService({
    eventStore,
    accessGuard,
  });

  const eventId = randomUUID();
  const pngId = randomUUID();
  const jpgId = randomUUID();
  const pdfId = randomUUID();
  const pngBytes = makeSyntheticPng(4, 3);
  const jpgBytes = makeSyntheticJpeg();
  const pdfBytes = makeMultiPagePdf(['Page One', 'Page Two', 'Page Three']);

  const storedAttachments = attachmentStore.writeEventAttachments(eventId, [
    {
      id: pngId,
      displayFilename: 'screen.png',
      mimeType: 'image/png',
      width: 4,
      height: 3,
      sizeBytes: pngBytes.length,
      sha256: sha256Hex(pngBytes),
      bytes: pngBytes,
    },
    {
      id: jpgId,
      displayFilename: 'photo.jpg',
      mimeType: 'image/jpeg',
      width: 1,
      height: 1,
      sizeBytes: jpgBytes.length,
      sha256: sha256Hex(jpgBytes),
      bytes: jpgBytes,
    },
    {
      id: pdfId,
      displayFilename: 'report.pdf',
      mimeType: 'application/pdf',
      pageCount: 3,
      sizeBytes: pdfBytes.length,
      sha256: sha256Hex(pdfBytes),
      bytes: pdfBytes,
    },
  ]);

  const created = eventStore.createEvent({
    id: eventId,
    ownerId: 'owner-1',
    idempotencyKey: 'evt-preview-1',
    source: 'ci',
    severity: 'warning',
    title: 'Build artifacts ready',
    body: 'Preview attached files',
    attachments: storedAttachments,
  });
  eventStore.markAccepted(created.event.id, '2026-12-31T10:00:00.000Z');

  return {
    stateDir,
    eventStore,
    attachmentStore,
    accessGuard,
    pdfRenderer,
    previewService,
    inboxService,
    eventId,
    pngId,
    jpgId,
    pdfId,
    pngBytes,
    jpgBytes,
    pdfBytes,
    dispose() {
      previewService.dispose();
      eventStore.close();
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeImagePreview(
  eventId: string,
  attachmentId: string,
  byteLength = 32,
  mimeType: 'image/png' | 'image/jpeg' = 'image/png',
): ImageAttachmentPreview {
  const bytes = Buffer.alloc(byteLength, 0x42);
  return {
    eventId,
    attachmentId,
    filename: mimeType === 'image/png' ? 'img.png' : 'img.jpg',
    mimeType,
    sizeBytes: bytes.length,
    width: 100,
    height: 80,
    sha256: sha256Hex(bytes),
    dataBase64: bytes.toString('base64'),
  };
}

function makeFakePdfPreview(
  eventId: string,
  attachmentId: string,
  pageNumber: number,
  pageCount: number,
  byteLength = 48,
): PdfPagePreview {
  const bytes = Buffer.alloc(byteLength, pageNumber & 0xff);
  return {
    eventId,
    attachmentId,
    filename: 'doc.pdf',
    pageNumber,
    pageCount,
    mimeType: 'image/png',
    width: 300,
    height: 200,
    sha256: sha256Hex(bytes),
    dataBase64: bytes.toString('base64'),
  };
}

function createMockOrca() {
  const panelHandlers = new Map<string, (input: unknown) => unknown | Promise<unknown>>();
  let disposedHandlers = 0;
  const methods = new Set([
    'notifications.show',
    'storage.get',
    'storage.set',
    'statusBar.update',
    'workspace.list',
    'project.list',
    'agents.list',
    'agent.launch',
    'agent.resume',
  ]);
  const orca: OrcaWorkerContext = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['notifications:show', 'storage:own'],
    host: {
      has: (name) => methods.has(name),
      async call() {
        return { ok: true } as never;
      },
    },
    panels: {
      handle(name, handler) {
        panelHandlers.set(name, handler);
        return {
          dispose() {
            panelHandlers.delete(name);
            disposedHandlers += 1;
          },
        };
      },
    },
  };
  return { orca, panelHandlers, getDisposedHandlers: () => disposedHandlers };
}

describe('AttachmentPreviewService', () => {
  it('enforces InboxAccessGuard authorization on image and PDF preview requests', async () => {
    const f = setupHostFixture();
    try {
      const rejectedContexts: Array<{ label: string; ctx: InboxAccessContext; code: string }> = [
        {
          label: 'HTTP bearer token',
          ctx: validContext({ authKind: 'http_token', bearerToken: 'pn_key.secret' }),
          code: 'http_token_forbidden',
        },
        {
          label: 'unpaired device',
          ctx: validContext({ deviceId: 'device-unpaired' }),
          code: 'unauthorized_device',
        },
        {
          label: 'revoked device',
          ctx: validContext({ deviceId: REVOKED_DEVICE }),
          code: 'revoked_device',
        },
        {
          label: 'wrong host',
          ctx: validContext({ hostId: OTHER_HOST_ID }),
          code: 'wrong_host',
        },
        {
          label: 'unauthorized panel',
          ctx: validContext({ panelId: 'other-panel' }),
          code: 'unauthorized_panel',
        },
      ];

      for (const entry of rejectedContexts) {
        assert.throws(
          () => f.previewService.getImagePreview(entry.ctx, f.eventId, f.pngId),
          (err: unknown) =>
            err instanceof AttachmentPreviewError
              ? false
              : err instanceof InboxAccessError && err.status === 403 && err.code === entry.code,
          `image preview should reject ${entry.label}`,
        );
        await assert.rejects(
          () => f.previewService.getPdfPagePreview(entry.ctx, f.eventId, f.pdfId, 1),
          (err: unknown) =>
            err instanceof InboxAccessError && err.status === 403 && err.code === entry.code,
          `pdf preview should reject ${entry.label}`,
        );
      }
    } finally {
      f.dispose();
    }
  });

  it('serves original PNG/JPEG previews without exposing host filesystem paths', () => {
    const f = setupHostFixture();
    try {
      const detail = f.inboxService.getDetail(validContext(), f.eventId);
      assert.equal(detail.attachments[0]?.width, 4);
      assert.equal(detail.attachments[0]?.height, 3);
      assert.equal(detail.attachments[2]?.pageCount, 3);

      const pngPreview = f.previewService.getImagePreview(validContext(), f.eventId, f.pngId);
      assert.equal(pngPreview.mimeType, 'image/png');
      assert.equal(pngPreview.width, 4);
      assert.equal(pngPreview.height, 3);
      assert.equal(pngPreview.sizeBytes, f.pngBytes.length);
      assert.deepEqual(Buffer.from(pngPreview.dataBase64, 'base64'), f.pngBytes);
      assert.equal('storedPath' in pngPreview, false);
      assert.ok(!JSON.stringify(pngPreview).includes(f.stateDir));

      const jpgPreview = f.previewService.getImagePreview(validContext(), f.eventId, f.jpgId);
      assert.equal(jpgPreview.mimeType, 'image/jpeg');
      assert.deepEqual(Buffer.from(jpgPreview.dataBase64, 'base64'), f.jpgBytes);

      // Type mismatch rejected
      assert.throws(
        () => f.previewService.getImagePreview(validContext(), f.eventId, f.pdfId),
        (err: unknown) =>
          err instanceof AttachmentPreviewError &&
          err.code === 'unsupported_attachment_type' &&
          err.status === 400,
      );
    } finally {
      f.dispose();
    }
  });

  it('renders PDF pages on demand with strict bounds and returns sanitized not_found when deleted', async () => {
    const f = setupHostFixture();
    try {
      const page1 = await f.previewService.getPdfPagePreview(validContext(), f.eventId, f.pdfId, 1);
      assert.equal(page1.mimeType, 'image/png');
      assert.equal(page1.pageNumber, 1);
      assert.equal(page1.pageCount, 3);
      assert.ok(page1.dataBase64.length > 0);
      assert.ok(!JSON.stringify(page1).includes(f.stateDir));

      await assert.rejects(
        () => f.previewService.getPdfPagePreview(validContext(), f.eventId, f.pdfId, 0),
        (err: unknown) =>
          err instanceof AttachmentPreviewError && err.code === 'pdf_page_out_of_range',
      );
      await assert.rejects(
        () => f.previewService.getPdfPagePreview(validContext(), f.eventId, f.pdfId, 4),
        (err: unknown) =>
          err instanceof AttachmentPreviewError && err.code === 'pdf_page_out_of_range',
      );

      // Deleting the event via expiry purge yields sanitized not_found without exposing paths
      f.attachmentStore.deleteEventAttachments(f.eventId);
      f.eventStore.purgeExpiredEvents('2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z');
      assert.throws(
        () => f.previewService.getImagePreview(validContext(), f.eventId, f.pngId),
        (err: unknown) =>
          err instanceof AttachmentPreviewError && err.code === 'not_found' && err.status === 404,
      );
      await assert.rejects(
        () => f.previewService.getPdfPagePreview(validContext(), f.eventId, f.pdfId, 1),
        (err: unknown) =>
          err instanceof AttachmentPreviewError && err.code === 'not_found' && err.status === 404,
      );
    } finally {
      f.dispose();
    }
  });

  it('cancels older in-flight PDF renders when the same caller flips pages concurrently', async () => {
    const f = setupHostFixture();
    const calls: RenderPdfPageOptions[] = [];
    const deferreds: Array<ReturnType<typeof createDeferred<RenderedPdfPage>>> = [];
    const fakeRenderer = {
      renderPage(opts: RenderPdfPageOptions) {
        calls.push(opts);
        const d = createDeferred<RenderedPdfPage>();
        deferreds.push(d);
        return d.promise;
      },
      dispose() {},
    } as unknown as PdfPageRenderer;

    const service = new AttachmentPreviewService({
      eventStore: f.eventStore,
      attachmentStore: f.attachmentStore,
      accessGuard: f.accessGuard,
      pdfRenderer: fakeRenderer,
    });

    try {
      const p1 = service.getPdfPagePreview(validContext(), f.eventId, f.pdfId, 1);
      const p2 = service.getPdfPagePreview(validContext(), f.eventId, f.pdfId, 2);
      assert.equal(calls.length, 2);
      assert.equal(calls[0]!.requestKey, calls[1]!.requestKey);

      const outPng = makeSyntheticPng(2, 2);
      deferreds[0]!.resolve({
        pageNumber: 1,
        pageCount: 3,
        mimeType: 'image/png',
        width: 2,
        height: 2,
        bytes: outPng,
        sha256: sha256Hex(outPng),
      });
      deferreds[1]!.resolve({
        pageNumber: 2,
        pageCount: 3,
        mimeType: 'image/png',
        width: 2,
        height: 2,
        bytes: outPng,
        sha256: sha256Hex(outPng),
      });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.pageNumber, 1);
      assert.equal(r2.pageNumber, 2);
    } finally {
      f.dispose();
    }
  });
});

describe('AttachmentPreviewController', () => {
  it('keeps PDFs collapsed by default (0 render calls on detail open) and loads page 1 only when expanded', async () => {
    let imageCalls = 0;
    const pdfCalls: number[] = [];
    const controller = new AttachmentPreviewController({
      activeHostId: HOST_ID,
      client: {
        getImagePreview(eventId, attId) {
          imageCalls += 1;
          return makeFakeImagePreview(eventId, attId);
        },
        getPdfPagePreview(eventId, attId, pageNumber) {
          pdfCalls.push(pageNumber);
          return makeFakePdfPreview(eventId, attId, pageNumber, 3);
        },
      },
    });

    const attachments: InboxAttachmentDto[] = [
      { id: 'att-img', filename: 'shot.png', mimeType: 'image/png', sizeBytes: 32, sha256: 'a', width: 100, height: 80 },
      { id: 'att-pdf', filename: 'doc.pdf', mimeType: 'application/pdf', sizeBytes: 120, sha256: 'b', pageCount: 3 },
    ];

    const opened = controller.openEvent('evt-1', attachments);
    assert.equal(imageCalls, 0);
    assert.deepEqual(pdfCalls, []);
    assert.equal(opened.cards[0]?.expanded, false);
    assert.equal(opened.cards[1]?.expanded, false);
    assert.equal(opened.cards[1]?.status, 'idle');

    // Expanding PDF loads page 1 only
    const expanded = await controller.expandPdf('att-pdf');
    assert.equal(expanded?.expanded, true);
    assert.equal(expanded?.status, 'loaded');
    assert.equal(expanded?.currentPage, 1);
    assert.equal(expanded?.pageCount, 3);
    assert.deepEqual(pdfCalls, [1]);
    assert.ok(expanded?.dataUrl?.startsWith('data:image/png;base64,'));
    controller.dispose();
  });

  it('supports image preview loading, failure, and retry recovery', async () => {
    let shouldFail = true;
    let calls = 0;
    const controller = new AttachmentPreviewController({
      activeHostId: HOST_ID,
      client: {
        getImagePreview(eventId, attId) {
          calls += 1;
          if (shouldFail) {
            throw new Error('temporary failure');
          }
          return makeFakeImagePreview(eventId, attId, 64, 'image/jpeg');
        },
        getPdfPagePreview() {
          throw new Error('unused');
        },
      },
    });

    controller.openEvent('evt-img', [
      { id: 'att-1', filename: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 64, sha256: 'aa' },
    ]);

    const failed = await controller.loadImage('att-1');
    assert.equal(calls, 1);
    assert.equal(failed?.status, 'error');
    assert.equal(failed?.dataUrl, null);

    shouldFail = false;
    const recovered = await controller.retry('att-1');
    assert.equal(calls, 2);
    assert.equal(recovered?.status, 'loaded');
    assert.ok(recovered?.dataUrl?.startsWith('data:image/jpeg;base64,'));

    // Collapse & re-open hits cache without re-fetching
    controller.collapseImage('att-1');
    const cached = await controller.loadImage('att-1');
    assert.equal(calls, 2);
    assert.equal(cached?.status, 'loaded');
    controller.dispose();
  });

  it('enforces PDF prev/next boundaries, cancels/ignores stale concurrent page responses, and supports retry', async () => {
    const calls: Array<{ page: number; signal?: AbortSignal; deferred: ReturnType<typeof createDeferred<PdfPagePreview>> }> = [];
    let failPage3 = true;

    const controller = new AttachmentPreviewController({
      activeHostId: HOST_ID,
      client: {
        getImagePreview() {
          throw new Error('unused');
        },
        getPdfPagePreview(eventId, attId, pageNumber, options) {
          if (pageNumber === 3 && failPage3) {
            return Promise.reject(new Error('render timeout'));
          }
          const deferred = createDeferred<PdfPagePreview>();
          calls.push({ page: pageNumber, ...(options?.signal ? { signal: options.signal } : {}), deferred });
          return deferred.promise;
        },
      },
    });

    controller.openEvent('evt-pdf', [
      { id: 'pdf-1', filename: 'spec.pdf', mimeType: 'application/pdf', sizeBytes: 500, sha256: 'cc', pageCount: 3 },
    ]);

    // Prev at page 1 is a no-op
    await controller.prevPdfPage('pdf-1');
    assert.equal(calls.length, 0);

    // Out-of-range page rejected without calling client
    const outOfRange = await controller.goToPdfPage('pdf-1', 4);
    assert.equal(calls.length, 0);
    assert.equal(outOfRange?.errorCode, 'pdf_page_out_of_range');

    // Concurrent page flips: page 1 -> page 2 cancels page 1 and ignores stale resolution
    const req1 = controller.expandPdf('pdf-1');
    const req2 = controller.goToPdfPage('pdf-1', 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]!.signal?.aborted, true);
    assert.equal(calls[1]!.signal?.aborted, false);

    // Resolve page 2 first, then stale page 1 later
    calls[1]!.deferred.resolve(makeFakePdfPreview('evt-pdf', 'pdf-1', 2, 3, 60));
    await req2;
    assert.equal(controller.getState().cards[0]?.currentPage, 2);
    assert.equal(controller.getState().cards[0]?.status, 'loaded');

    calls[0]!.deferred.resolve(makeFakePdfPreview('evt-pdf', 'pdf-1', 1, 3, 50));
    await req1;
    assert.equal(controller.getState().cards[0]?.currentPage, 2);
    assert.equal(controller.getCacheStats().entryCount, 1);

    // Page 3 fails then retries cleanly
    const failed = await controller.nextPdfPage('pdf-1');
    assert.equal(failed?.status, 'error');
    assert.equal(failed?.currentPage, 3);

    failPage3 = false;
    const retryPromise = controller.retry('pdf-1');
    calls[2]!.deferred.resolve(makeFakePdfPreview('evt-pdf', 'pdf-1', 3, 3, 70));
    const retried = await retryPromise;
    assert.equal(retried?.status, 'loaded');
    assert.equal(retried?.currentPage, 3);

    // Next at pageCount is a no-op
    const prevCallCount = calls.length;
    await controller.nextPdfPage('pdf-1');
    assert.equal(calls.length, prevCallCount);
    controller.dispose();
  });

  it('bounds the LRU preview cache by entry count and byte limit', async () => {
    let fetchCount = 0;
    const controller = new AttachmentPreviewController({
      activeHostId: HOST_ID,
      maxCacheEntries: 2,
      maxCacheBytes: 120,
      client: {
        getImagePreview(eventId, attId) {
          fetchCount += 1;
          return makeFakeImagePreview(eventId, attId, 48);
        },
        getPdfPagePreview() {
          throw new Error('unused');
        },
      },
    });

    controller.openEvent('evt-lru', [
      { id: 'a1', filename: '1.png', mimeType: 'image/png', sizeBytes: 48, sha256: '1' },
      { id: 'a2', filename: '2.png', mimeType: 'image/png', sizeBytes: 48, sha256: '2' },
      { id: 'a3', filename: '3.png', mimeType: 'image/png', sizeBytes: 48, sha256: '3' },
    ]);

    await controller.loadImage('a1');
    await controller.loadImage('a2');
    assert.equal(controller.getCacheStats().entryCount, 2);
    assert.equal(controller.getCacheStats().totalBytes, 96);

    // Touch a1 so a2 becomes least-recently-used
    await controller.loadImage('a1');
    assert.equal(fetchCount, 2);

    // Loading a3 evicts a2 (LRU), keeping a1 and a3
    await controller.loadImage('a3');
    assert.equal(controller.getCacheStats().entryCount, 2);
    assert.equal(fetchCount, 3);

    await controller.loadImage('a1'); // cache hit
    assert.equal(fetchCount, 3);
    await controller.loadImage('a2'); // cache miss (was evicted)
    assert.equal(fetchCount, 4);
    controller.dispose();
  });

  it('invalidates cached previews on host switch, access revocation, 403 error, and event deletion', async () => {
    let fetchCount = 0;
    let nextError: unknown = null;
    const controller = new AttachmentPreviewController({
      activeHostId: HOST_ID,
      client: {
        getImagePreview(eventId, attId) {
          fetchCount += 1;
          if (nextError) {
            throw nextError;
          }
          return makeFakeImagePreview(eventId, attId, 40);
        },
        getPdfPagePreview() {
          throw new Error('unused');
        },
      },
    });

    // 1. Host switch wipes entire cache
    controller.openEvent('evt-1', [
      { id: 'i1', filename: 'a.png', mimeType: 'image/png', sizeBytes: 40, sha256: '1' },
    ]);
    await controller.loadImage('i1');
    assert.equal(controller.getCacheStats().entryCount, 1);

    controller.setActiveHost(OTHER_HOST_ID);
    assert.equal(controller.getCacheStats().entryCount, 0);
    assert.equal(controller.getState().cards.length, 0);

    // 2. Explicit revocation wipes cache and clears rendered card data
    controller.openEvent('evt-2', [
      { id: 'i2', filename: 'b.png', mimeType: 'image/png', sizeBytes: 40, sha256: '2' },
    ]);
    await controller.loadImage('i2');
    assert.equal(controller.getCacheStats().entryCount, 1);

    controller.handleAccessRevoked();
    assert.equal(controller.getCacheStats().entryCount, 0);
    assert.equal(controller.getState().cards[0]?.dataUrl, null);
    assert.equal(controller.getState().cards[0]?.errorCode, 'revoked_device');

    // 3. 403 wrong_host / unauthorized_device response wipes ALL cache entries
    await controller.loadImage('i2');
    assert.equal(controller.getCacheStats().entryCount, 1);
    controller.openEvent('evt-3', [
      { id: 'i3', filename: 'c.png', mimeType: 'image/png', sizeBytes: 40, sha256: '3' },
    ]);
    nextError = new InboxAccessError('wrong_host');
    await controller.loadImage('i3');
    assert.equal(controller.getCacheStats().entryCount, 0);
    nextError = null;

    // 4. Event deletion evicts only that event's cached previews
    controller.openEvent('evt-keep', [
      { id: 'ik', filename: 'keep.png', mimeType: 'image/png', sizeBytes: 40, sha256: 'k' },
    ]);
    await controller.loadImage('ik');
    controller.openEvent('evt-del', [
      { id: 'id', filename: 'del.png', mimeType: 'image/png', sizeBytes: 40, sha256: 'd' },
    ]);
    await controller.loadImage('id');
    assert.equal(controller.getCacheStats().entryCount, 2);

    controller.applyDelta({
      type: 'event_deleted',
      hostEpoch: 'epoch-1',
      seq: 1,
      timestamp: '2026-12-31T10:00:00.000Z',
      eventId: 'evt-del',
      inboxVersion: 1,
    });
    assert.equal(controller.getCacheStats().entryCount, 1);
    assert.equal(controller.getState().activeEventId, null);

    // Remaining event stays cached
    const before = fetchCount;
    controller.openEvent('evt-keep', [
      { id: 'ik', filename: 'keep.png', mimeType: 'image/png', sizeBytes: 40, sha256: 'k' },
    ]);
    await controller.loadImage('ik');
    assert.equal(fetchCount, before);
    controller.dispose();
  });
});

describe('WorkerLifecycleManager attachment preview RPC wiring', () => {
  it('registers inbox.attachment.image and inbox.attachment.pdfPage only when injected and disposes renders on dispose()', async () => {
    const mockWithout = createMockOrca();
    const mgrWithout = new WorkerLifecycleManager(mockWithout.orca, 1, { heartbeatIntervalMs: 0 });
    await mgrWithout.start();
    assert.equal(mockWithout.panelHandlers.has('inbox.attachment.image'), false);
    assert.equal(mockWithout.panelHandlers.has('inbox.attachment.pdfPage'), false);
    await mgrWithout.dispose();

    const f = setupHostFixture();
    const mock = createMockOrca();
    const mgr = new WorkerLifecycleManager(mock.orca, 2, {
      heartbeatIntervalMs: 0,
      attachmentPreviewService: f.previewService,
    });

    try {
      await mgr.start();
      const imageHandler = mock.panelHandlers.get('inbox.attachment.image');
      const pdfHandler = mock.panelHandlers.get('inbox.attachment.pdfPage');
      assert.equal(typeof imageHandler, 'function');
      assert.equal(typeof pdfHandler, 'function');

      const imgResult = (await imageHandler!({
        context: validContext(),
        eventId: f.eventId,
        attachmentId: f.pngId,
      })) as ImageAttachmentPreview;
      assert.equal(imgResult.mimeType, 'image/png');
      assert.deepEqual(Buffer.from(imgResult.dataBase64, 'base64'), f.pngBytes);

      const pdfResult = (await pdfHandler!({
        context: validContext(),
        eventId: f.eventId,
        attachmentId: f.pdfId,
        pageNumber: 1,
      })) as PdfPagePreview;
      assert.equal(pdfResult.pageNumber, 1);
      assert.equal(pdfResult.pageCount, 3);

      await mgr.dispose();
      assert.equal(f.pdfRenderer.disposed, true);
      assert.equal(mock.panelHandlers.has('inbox.attachment.image'), false);
      assert.equal(mock.panelHandlers.has('inbox.attachment.pdfPage'), false);
    } finally {
      f.dispose();
    }
  });

  it('panel HTML integrates collapsed-by-default PDF previews and zero innerHTML sinks', () => {
    const html = readFileSync(
      path.join(process.cwd(), 'panel/index.html'),
      'utf8',
    );
    assert.ok(!html.includes('.innerHTML'));
    assert.ok(html.includes('inbox.attachment.image'));
    assert.ok(html.includes('inbox.attachment.pdfPage'));
    assert.ok(html.includes('Expand PDF'));
    assert.ok(html.includes('Collapse PDF'));
    assert.ok(html.includes('inbox.hostChanged'));
  });
});
