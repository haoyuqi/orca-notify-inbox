import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  AttachmentStore,
  AttachmentValidationError,
  EventStore,
  MAX_ATTACHMENT_BYTES,
  MAX_PDF_PAGES,
  MAX_PDF_RENDER_HEIGHT,
  MAX_PDF_RENDER_WIDTH,
  PdfPageRenderer,
  RateLimiter,
  SubmissionService,
  deriveCallerOwnerId,
  hashSubmissionToken,
  resolveCallerPolicy,
  validateAndDecodeAttachments,
  validateImageInWorker,
  validatePdfInWorker,
  type AuthenticatedCaller,
  type CallerPolicy,
  type StoredEvent,
} from '../../src/index.ts';

const BASE_NOW_MS = Date.parse('2026-12-31T10:00:00.000Z');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-notify-pdf-'));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makeCaller(options: {
  callerId?: string;
  keyId?: string;
  policy?: CallerPolicy;
} = {}): AuthenticatedCaller {
  const callerId = options.callerId ?? 'pdf-bot';
  const keyId = options.keyId ?? 'key_pdf_1';
  const tokenHash = hashSubmissionToken(`pn_${keyId}.secret_${callerId}_12345678901234567890`);
  return {
    callerId,
    keyId,
    ownerId: deriveCallerOwnerId(callerId, { id: keyId, tokenHash }),
    policy: resolveCallerPolicy(callerId, options.policy),
    maxBodyBytes: 12 * 1024 * 1024,
  };
}

function listAllFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      results.push(...listAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

interface PdfObjectSpec {
  readonly num: number;
  readonly body: string;
  readonly stream?: Buffer;
}

function buildPdfFromObjects(
  objects: readonly PdfObjectSpec[],
  options: {
    readonly version?: string;
    readonly rootObjNum?: number;
    readonly trailerExtra?: string;
    readonly includeEof?: boolean;
    readonly trailingBytes?: Buffer;
    readonly includeXref?: boolean;
  } = {},
): Buffer {
  const version = options.version ?? '1.4';
  const rootObjNum = options.rootObjNum ?? 1;
  const trailerExtra = options.trailerExtra ?? '';
  const includeEof = options.includeEof ?? true;
  const includeXref = options.includeXref ?? true;

  const chunks: Buffer[] = [Buffer.from(`%PDF-${version}\n%\x80\x81\x82\x83\n`, 'latin1')];
  let offset = chunks[0]!.length;

  const maxObjNum = objects.reduce((max, obj) => Math.max(max, obj.num), 0);
  const offsets = new Array<number>(maxObjNum + 1).fill(0);

  for (const obj of objects) {
    offsets[obj.num] = offset;
    const head = Buffer.from(`${obj.num} 0 obj\n${obj.body}`, 'latin1');
    chunks.push(head);
    offset += head.length;
    if (obj.stream) {
      const streamStart = Buffer.from('\nstream\n', 'latin1');
      const streamEnd = Buffer.from('\nendstream\nendobj\n', 'latin1');
      chunks.push(streamStart, obj.stream, streamEnd);
      offset += streamStart.length + obj.stream.length + streamEnd.length;
    } else {
      const end = Buffer.from('\nendobj\n', 'latin1');
      chunks.push(end);
      offset += end.length;
    }
  }

  const xrefOffset = offset;
  if (includeXref) {
    const xrefLines = [`xref\n0 ${maxObjNum + 1}\n`, '0000000000 65535 f \n'];
    for (let i = 1; i <= maxObjNum; i += 1) {
      const off = String(offsets[i] ?? 0).padStart(10, '0');
      const flag = offsets[i] ? 'n' : 'f';
      const gen = offsets[i] ? '00000' : '65535';
      xrefLines.push(`${off} ${gen} ${flag} \n`);
    }
    const xrefBuf = Buffer.from(xrefLines.join(''), 'latin1');
    chunks.push(xrefBuf);
    offset += xrefBuf.length;
  }

  const trailer = Buffer.from(
    `trailer\n<< /Size ${maxObjNum + 1} /Root ${rootObjNum} 0 R${trailerExtra ? ` ${trailerExtra}` : ''} >>\nstartxref\n${xrefOffset}\n`,
    'latin1',
  );
  chunks.push(trailer);

  if (includeEof) {
    chunks.push(Buffer.from('%%EOF\n', 'latin1'));
  }
  if (options.trailingBytes) {
    chunks.push(options.trailingBytes);
  }

  return Buffer.concat(chunks);
}

function makeSyntheticPdf(options: {
  readonly pages?: ReadonlyArray<{
    readonly text?: string;
    readonly compress?: boolean;
    readonly mediaBox?: readonly [number, number, number, number];
    readonly rotate?: number;
    readonly extraDict?: string;
  }>;
  readonly version?: string;
  readonly catalogExtra?: string;
  readonly trailerExtra?: string;
  readonly extraObjects?: readonly PdfObjectSpec[];
  readonly overrideCount?: number;
  readonly includeEof?: boolean;
  readonly includeXref?: boolean;
  readonly trailingBytes?: Buffer;
} = {}): Buffer {
  const pageSpecs = options.pages ?? [{ text: 'Hello PDF World' }];
  const objects: PdfObjectSpec[] = [];

  const catalogNum = 1;
  const pagesNum = 2;
  const fontNum = 3;
  let nextNum = 4;

  const kidRefs: number[] = [];
  const pageObjects: PdfObjectSpec[] = [];

  for (const spec of pageSpecs) {
    const pageNum = nextNum++;
    kidRefs.push(pageNum);

    let contentRefPart = '';
    if (spec.text !== undefined && spec.text.length > 0) {
      const contentNum = nextNum++;
      const escaped = spec.text
        .replaceAll('\\', '\\\\')
        .replaceAll('(', '\\(')
        .replaceAll(')', '\\)');
      const rawContent = Buffer.from(
        `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`,
        'latin1',
      );
      if (spec.compress) {
        const compressed = deflateSync(rawContent);
        objects.push({
          num: contentNum,
          body: `<< /Length ${compressed.length} /Filter /FlateDecode >>`,
          stream: compressed,
        });
      } else {
        objects.push({
          num: contentNum,
          body: `<< /Length ${rawContent.length} >>`,
          stream: rawContent,
        });
      }
      contentRefPart = ` /Contents ${contentNum} 0 R`;
    }

    const mediaBox = spec.mediaBox ?? [0, 0, 612, 792];
    const rotatePart = spec.rotate !== undefined ? ` /Rotate ${spec.rotate}` : '';
    const extraPart = spec.extraDict ? ` ${spec.extraDict}` : '';
    pageObjects.push({
      num: pageNum,
      body: `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [${mediaBox.join(' ')}]${rotatePart} /Resources << /Font << /F1 ${fontNum} 0 R >> >>${contentRefPart}${extraPart} >>`,
    });
  }

  const catalogExtra = options.catalogExtra ? ` ${options.catalogExtra}` : '';
  const count = options.overrideCount ?? kidRefs.length;

  const allObjects: PdfObjectSpec[] = [
    { num: catalogNum, body: `<< /Type /Catalog /Pages ${pagesNum} 0 R${catalogExtra} >>` },
    {
      num: pagesNum,
      body: `<< /Type /Pages /Kids [${kidRefs.map((n) => `${n} 0 R`).join(' ')}] /Count ${count} >>`,
    },
    { num: fontNum, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ...pageObjects,
    ...objects,
    ...(options.extraObjects ?? []),
  ];

  return buildPdfFromObjects(allObjects, {
    ...(options.version !== undefined ? { version: options.version } : {}),
    rootObjNum: catalogNum,
    ...(options.trailerExtra !== undefined ? { trailerExtra: options.trailerExtra } : {}),
    ...(options.includeEof !== undefined ? { includeEof: options.includeEof } : {}),
    ...(options.includeXref !== undefined ? { includeXref: options.includeXref } : {}),
    ...(options.trailingBytes !== undefined ? { trailingBytes: options.trailingBytes } : {}),
  });
}

function makeObjStmObject(
  objNum: number,
  innerObjects: ReadonlyArray<{ readonly num: number; readonly body: string }>,
): PdfObjectSpec {
  const headerParts: string[] = [];
  const bodyChunks: string[] = [];
  let relOffset = 0;
  for (const inner of innerObjects) {
    headerParts.push(`${inner.num} ${relOffset}`);
    const body = `${inner.body}\n`;
    bodyChunks.push(body);
    relOffset += Buffer.byteLength(body, 'latin1');
  }
  const headerStr = `${headerParts.join(' ')}\n`;
  const plain = Buffer.from(headerStr + bodyChunks.join(''), 'latin1');
  const first = Buffer.byteLength(headerStr, 'latin1');
  const compressed = deflateSync(plain);
  return {
    num: objNum,
    body: `<< /Type /ObjStm /N ${innerObjects.length} /First ${first} /Filter /FlateDecode /Length ${compressed.length} >>`,
    stream: compressed,
  };
}

function makeMinimalPngBytes(): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    let crc = 0xffffffff;
    for (let i = 0; i < body.length; i += 1) {
      crc = crcTable[(crc ^ body[i]!) & 0xff]! ^ (crc >>> 8);
    }
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function assertValidPngStructure(png: Buffer): { width: number; height: number } {
  assert.ok(png.length >= 57, 'PNG buffer must be at least 57 bytes');
  assert.deepEqual(png.subarray(0, 8), PNG_SIGNATURE, 'PNG signature mismatch');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR', 'First chunk must be IHDR');
  const ihdrLen = png.readUInt32BE(8);
  assert.equal(ihdrLen, 13);
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.ok(width >= 1 && height >= 1);
  const iendStart = png.length - 12;
  assert.equal(png.readUInt32BE(iendStart), 0, 'IEND length must be 0');
  assert.equal(png.toString('ascii', iendStart + 4, iendStart + 8), 'IEND', 'Final chunk must be IEND');
  return { width, height };
}

function makeHarness() {
  const stateDir = makeStateDir();
  const eventStore = new EventStore(stateDir);
  const attachmentStore = new AttachmentStore(stateDir);
  const rateLimiter = new RateLimiter();
  const delivered: StoredEvent[] = [];
  const service = new SubmissionService({
    eventStore,
    attachmentStore,
    rateLimiter,
    deliver: async (event) => {
      delivered.push(event);
      return { outcome: 'sent', hostAccepted: true };
    },
    clock: () => BASE_NOW_MS,
  });
  const caller = makeCaller({
    policy: {
      allowAttachments: true,
      allowedAttachmentTypes: ['application/pdf', 'image/png', 'image/jpeg'],
    },
  });
  return { stateDir, eventStore, attachmentStore, rateLimiter, delivered, service, caller };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('PDF ingestion inspection (isolated worker)', () => {
  it('accepts valid PDF 1.4, PDF 1.7 compressed, and PDF 2.0 documents', async () => {
    const pdf14 = makeSyntheticPdf({
      version: '1.4',
      pages: [{ text: 'Single page PDF 1.4' }],
    });
    const r14 = await validatePdfInWorker(pdf14);
    assert.equal(r14.mimeType, 'application/pdf');
    assert.equal(r14.pageCount, 1);
    assert.equal(r14.sizeBytes, pdf14.length);
    assert.equal(r14.sha256, createHash('sha256').update(pdf14).digest('hex'));

    const pdf17 = makeSyntheticPdf({
      version: '1.7',
      pages: [
        { text: 'Page one (mentions /JavaScript safely inside literal text)', compress: true },
        { text: 'Page two content', compress: true },
        { text: 'Page three content', compress: true },
      ],
      extraObjects: [
        makeObjStmObject(90, [
          { num: 91, body: '<< /Producer (Synthetic Test) >>' },
        ]),
      ],
    });
    const r17 = await validatePdfInWorker(pdf17);
    assert.equal(r17.pageCount, 3);

    const pdf20 = makeSyntheticPdf({
      version: '2.0',
      pages: [{ text: 'PDF 2.0 page', compress: true }],
    });
    const r20 = await validatePdfInWorker(pdf20);
    assert.equal(r20.pageCount, 1);
  });

  it('rejects active content features including hex-obfuscated names', async () => {
    const cases: Array<{ label: string; pdf: Buffer }> = [
      {
        label: '/JavaScript',
        pdf: makeSyntheticPdf({ catalogExtra: '/Names << /JavaScript 10 0 R >>' }),
      },
      {
        label: '/JS',
        pdf: makeSyntheticPdf({
          extraObjects: [{ num: 10, body: '<< /S /JavaScript /JS (app.alert(1)) >>' }],
        }),
      },
      {
        label: 'hex-obfuscated /#4aavaScript',
        pdf: makeSyntheticPdf({
          extraObjects: [{ num: 10, body: '<< /S /#4aavaScript /#4aS (app.alert(1)) >>' }],
        }),
      },
      {
        label: '/OpenAction',
        pdf: makeSyntheticPdf({ catalogExtra: '/OpenAction 10 0 R' }),
      },
      {
        label: '/AA',
        pdf: makeSyntheticPdf({ pages: [{ text: 'hi', extraDict: '/AA << /O 10 0 R >>' }] }),
      },
      {
        label: '/Launch',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /S /Launch /F (calc) >>' }] }),
      },
      {
        label: '/SubmitForm',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /S /SubmitForm >>' }] }),
      },
      {
        label: '/ImportData',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /S /ImportData >>' }] }),
      },
      {
        label: '/GoToR',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /S /GoToR >>' }] }),
      },
      {
        label: '/GoToE',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /S /GoToE >>' }] }),
      },
      {
        label: '/RichMedia',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /Subtype /RichMedia >>' }] }),
      },
      {
        label: '/XFA',
        pdf: makeSyntheticPdf({ catalogExtra: '/AcroForm << /XFA 10 0 R >>' }),
      },
      {
        label: '/Sound',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /S /Sound >>' }] }),
      },
      {
        label: '/Movie',
        pdf: makeSyntheticPdf({ extraObjects: [{ num: 10, body: '<< /S /Movie >>' }] }),
      },
    ];

    for (const tc of cases) {
      await assert.rejects(
        () => validatePdfInWorker(tc.pdf),
        (err: unknown) => {
          assert.ok(err instanceof AttachmentValidationError, tc.label);
          assert.equal(err.code, 'pdf_active_content_rejected', tc.label);
          assert.equal(err.status, 400, tc.label);
          return true;
        },
        `Expected ${tc.label} to be rejected`,
      );
    }
  });

  it('rejects embedded files and encrypted PDFs', async () => {
    for (const feature of ['/EmbeddedFile', '/EmbeddedFiles', '/Filespec']) {
      const pdf = makeSyntheticPdf({
        extraObjects: [{ num: 10, body: `<< /Type ${feature} >>` }],
      });
      await assert.rejects(
        () => validatePdfInWorker(pdf),
        (err: unknown) =>
          err instanceof AttachmentValidationError &&
          err.code === 'pdf_embedded_file_rejected' &&
          err.status === 400,
      );
    }

    const encryptedTrailer = makeSyntheticPdf({ trailerExtra: '/Encrypt 10 0 R' });
    await assert.rejects(
      () => validatePdfInWorker(encryptedTrailer),
      (err: unknown) =>
        err instanceof AttachmentValidationError &&
        err.code === 'pdf_encrypted' &&
        err.status === 400,
    );

    const encryptedObfuscated = makeSyntheticPdf({ trailerExtra: '/Encr#79pt 10 0 R' });
    await assert.rejects(
      () => validatePdfInWorker(encryptedObfuscated),
      (err: unknown) =>
        err instanceof AttachmentValidationError &&
        err.code === 'pdf_encrypted' &&
        err.status === 400,
    );
  });

  it('rejects dangerous features hidden inside compressed /ObjStm streams', async () => {
    const jsInObjStm = makeSyntheticPdf({
      extraObjects: [
        makeObjStmObject(50, [
          { num: 51, body: '<< /S /JavaScript /JS (alert(1)) >>' },
        ]),
      ],
    });
    await assert.rejects(
      () => validatePdfInWorker(jsInObjStm),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_active_content_rejected',
    );

    const embeddedInObjStm = makeSyntheticPdf({
      extraObjects: [
        makeObjStmObject(50, [
          { num: 51, body: '<< /Type /Filespec /F (secret.bin) >>' },
        ]),
      ],
    });
    await assert.rejects(
      () => validatePdfInWorker(embeddedInObjStm),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_embedded_file_rejected',
    );

    const encryptInObjStm = makeSyntheticPdf({
      extraObjects: [
        makeObjStmObject(50, [
          { num: 51, body: '<< /Encrypt 99 0 R >>' },
        ]),
      ],
    });
    await assert.rejects(
      () => validatePdfInWorker(encryptInObjStm),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'pdf_encrypted',
    );
  });

  it('rejects unsupported /ObjStm filters and decompression bombs', async () => {
    const unsupportedObjStm = makeSyntheticPdf({
      extraObjects: [
        {
          num: 50,
          body: '<< /Type /ObjStm /N 1 /First 4 /Filter /LZWDecode /Length 4 >>',
          stream: Buffer.from('abcd', 'latin1'),
        },
      ],
    });
    await assert.rejects(
      () => validatePdfInWorker(unsupportedObjStm),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'corrupt_pdf',
    );

    // High-ratio decompression bomb: 256 KiB of zeros compressed to ~300 bytes (> 100x ratio).
    const ratioBomb = deflateSync(Buffer.alloc(256 * 1024, 0x41));
    const ratioBombPdf = makeSyntheticPdf({
      extraObjects: [
        {
          num: 50,
          body: `<< /Length ${ratioBomb.length} /Filter /FlateDecode >>`,
          stream: ratioBomb,
        },
      ],
    });
    await assert.rejects(
      () => validatePdfInWorker(ratioBombPdf),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_decompression_bomb',
    );

    // Absolute inflated-size bomb exceeding maxInflatedStreamBytes.
    const smallCapBomb = deflateSync(Buffer.from('X'.repeat(4096), 'latin1'));
    const smallCapPdf = makeSyntheticPdf({
      extraObjects: [
        {
          num: 50,
          body: `<< /Length ${smallCapBomb.length} /Filter /FlateDecode >>`,
          stream: smallCapBomb,
        },
      ],
    });
    await assert.rejects(
      () => validatePdfInWorker(smallCapPdf, { maxInflatedStreamBytes: 1024 }),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_decompression_bomb',
    );
  });

  it('rejects corrupt, truncated, zero-page, page-limit, object-limit, oversized, and spoofed PDFs', async () => {
    await assert.rejects(
      () => validatePdfInWorker(makeSyntheticPdf({ includeEof: false })),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'corrupt_pdf',
    );

    await assert.rejects(
      () => validatePdfInWorker(makeSyntheticPdf({ trailingBytes: Buffer.from('junk') })),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'corrupt_pdf',
    );

    await assert.rejects(
      () => validatePdfInWorker(makeSyntheticPdf({ includeXref: false })),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'corrupt_pdf',
    );

    await assert.rejects(
      () => validatePdfInWorker(makeSyntheticPdf({ pages: [] })),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'corrupt_pdf',
    );

    await assert.rejects(
      () => validatePdfInWorker(makeSyntheticPdf({ pages: [{ text: 'one' }], overrideCount: 2 })),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'corrupt_pdf',
    );

    // Cycle in /Pages tree
    const cyclePdf = buildPdfFromObjects([
      { num: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { num: 2, body: '<< /Type /Pages /Kids [2 0 R] /Count 1 >>' },
    ]);
    await assert.rejects(
      () => validatePdfInWorker(cyclePdf),
      (err: unknown) => err instanceof AttachmentValidationError && err.code === 'corrupt_pdf',
    );

    // Page limit overflow (51 pages > MAX_PDF_PAGES = 50)
    const tooManyPages = makeSyntheticPdf({
      pages: Array.from({ length: MAX_PDF_PAGES + 1 }, (_, i) => ({ text: `Page ${i + 1}` })),
    });
    await assert.rejects(
      () => validatePdfInWorker(tooManyPages),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_page_limit_exceeded',
    );

    // Object limit overflow
    const manyObjects = makeSyntheticPdf({ pages: [{ text: 'a' }, { text: 'b' }] });
    await assert.rejects(
      () => validatePdfInWorker(manyObjects, { maxObjects: 3 }),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_object_limit_exceeded',
    );

    // Oversized payload (> 4 MiB)
    const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x20);
    oversized.write('%PDF-1.4\n', 0, 'latin1');
    await assert.rejects(
      () => validatePdfInWorker(oversized),
      (err: unknown) =>
        err instanceof AttachmentValidationError &&
        err.code === 'attachment_too_large' &&
        err.status === 413,
    );

    // MIME-spoofed: PNG declared as PDF
    const pngBytes = makeMinimalPngBytes();
    await assert.rejects(
      () => validatePdfInWorker(pngBytes),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'invalid_pdf_signature',
    );

    // MIME-spoofed: PDF declared as image/png
    const pdfBytes = makeSyntheticPdf();
    await assert.rejects(
      () => validateImageInWorker(pdfBytes, 'image/png'),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'invalid_image_signature',
    );
  });
});

describe('SubmissionService PDF pipeline integration', () => {
  it('stores valid multi-page PDF with pageCount and zero permission leaks', async () => {
    const { service, caller, attachmentStore, eventStore, delivered, stateDir } = makeHarness();
    const pdfBytes = makeSyntheticPdf({
      pages: [
        { text: 'Quarterly Report - Summary', compress: true },
        { text: 'Metrics and charts on page 2', compress: true },
        { text: 'Appendix notes on page 3', compress: true },
      ],
    });

    const response = await service.submitNotification(caller, {
      title: 'Report ready',
      body: 'Attached multi-page PDF report',
      eventKey: 'pdf-valid-1',
      attachments: [
        {
          filename: 'report.pdf',
          mimeType: 'application/pdf',
          contentBase64: pdfBytes.toString('base64'),
        },
      ],
    });

    assert.equal(response.status, 201);
    assert.equal(delivered.length, 1);

    const body = response.body as { id: string; status: string };
    const stored = eventStore.getById(body.id);
    assert.ok(stored);
    assert.equal(stored.attachments.length, 1);
    const meta = stored.attachments[0]!;
    assert.equal(meta.mimeType, 'application/pdf');
    assert.equal(meta.filename, 'report.pdf');
    assert.equal(meta.pageCount, 3);
    assert.equal(meta.width, undefined);
    assert.equal(meta.height, undefined);
    assert.ok(meta.storedPath.endsWith('.pdf'));

    const fullPath = path.join(stateDir, 'attachments', meta.storedPath);
    assert.equal(lstatSync(fullPath).mode & 0o777, 0o600);

    const readBack = attachmentStore.readAttachment(stored.id, meta.id, meta);
    assert.deepEqual(readBack.bytes, pdfBytes);
    assert.equal(readBack.metadata.pageCount, 3);
  });

  it('rejects malicious/corrupt/oversized PDFs before quota deduction with zero orphan files', async () => {
    const { service, caller, rateLimiter, delivered, stateDir } = makeHarness();
    const initialQuota = rateLimiter.peek(caller.callerId, BASE_NOW_MS);

    const bomb = deflateSync(Buffer.alloc(256 * 1024, 0));
    const oversized = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x20);
    oversized.write('%PDF-1.4\n', 0, 'latin1');

    const invalidCases: Array<{ label: string; bytes: Buffer; expectedStatus: 400 | 413; expectedCode: string }> = [
      {
        label: 'javascript',
        bytes: makeSyntheticPdf({ catalogExtra: '/OpenAction << /S /JavaScript /JS (alert(1)) >>' }),
        expectedStatus: 400,
        expectedCode: 'pdf_active_content_rejected',
      },
      {
        label: 'embedded-file',
        bytes: makeSyntheticPdf({ catalogExtra: '/Names << /EmbeddedFiles 10 0 R >>' }),
        expectedStatus: 400,
        expectedCode: 'pdf_embedded_file_rejected',
      },
      {
        label: 'encrypted',
        bytes: makeSyntheticPdf({ trailerExtra: '/Encrypt 10 0 R' }),
        expectedStatus: 400,
        expectedCode: 'pdf_encrypted',
      },
      {
        label: 'objstm-js',
        bytes: makeSyntheticPdf({
          extraObjects: [makeObjStmObject(50, [{ num: 51, body: '<< /S /JS /JS (1) >>' }])],
        }),
        expectedStatus: 400,
        expectedCode: 'pdf_active_content_rejected',
      },
      {
        label: 'decompression-bomb',
        bytes: makeSyntheticPdf({
          extraObjects: [{ num: 50, body: `<< /Length ${bomb.length} /Filter /FlateDecode >>`, stream: bomb }],
        }),
        expectedStatus: 400,
        expectedCode: 'pdf_decompression_bomb',
      },
      {
        label: 'truncated',
        bytes: makeSyntheticPdf({ includeEof: false }),
        expectedStatus: 400,
        expectedCode: 'corrupt_pdf',
      },
      {
        label: 'spoofed-png',
        bytes: makeMinimalPngBytes(),
        expectedStatus: 400,
        expectedCode: 'invalid_pdf_signature',
      },
      {
        label: 'page-overflow',
        bytes: makeSyntheticPdf({
          pages: Array.from({ length: MAX_PDF_PAGES + 1 }, (_, i) => ({ text: `P${i}` })),
        }),
        expectedStatus: 400,
        expectedCode: 'pdf_page_limit_exceeded',
      },
      {
        label: 'oversized',
        bytes: oversized,
        expectedStatus: 413,
        expectedCode: 'attachment_too_large',
      },
    ];

    for (const tc of invalidCases) {
      const resp = await service.submitNotification(caller, {
        title: `Bad PDF: ${tc.label}`,
        body: 'Should be rejected',
        attachments: [
          {
            filename: `${tc.label}.pdf`,
            mimeType: 'application/pdf',
            contentBase64: tc.bytes.toString('base64'),
          },
        ],
      });
      assert.equal(resp.status, tc.expectedStatus, tc.label);
      assert.equal((resp.body as { code: string }).code, tc.expectedCode, tc.label);
    }

    assert.equal(delivered.length, 0);
    const afterQuota = rateLimiter.peek(caller.callerId, BASE_NOW_MS);
    assert.equal(afterQuota.remaining, initialQuota.remaining);
    assert.deepEqual(listAllFilesRecursive(path.join(stateDir, 'attachments')), []);

    // Verify a valid notification immediately succeeds after all rejections.
    const okResp = await service.submitNotification(caller, {
      title: 'Follow-up OK',
      body: 'Valid notification after PDF failures',
    });
    assert.equal(okResp.status, 201);
    assert.equal(delivered.length, 1);
  });
});

describe('PdfPageRenderer (on-demand rendering & cancellation)', () => {
  it('renders requested pages to valid self-contained PNGs and rejects out-of-range pages', async () => {
    const renderer = new PdfPageRenderer();
    try {
      const pdfBytes = makeSyntheticPdf({
        pages: [
          { text: 'First page headline', compress: true },
          { text: 'Second page body', mediaBox: [0, 0, 792, 612], compress: true },
          { text: '', rotate: 90 },
        ],
      });

      for (const pageNum of [1, 2, 3]) {
        const rendered = await renderer.renderPage({
          requestKey: `viewer-${pageNum}`,
          bytes: pdfBytes,
          pageNumber: pageNum,
          maxWidth: 99999,
          maxHeight: 99999,
        });
        assert.equal(rendered.pageNumber, pageNum);
        assert.equal(rendered.pageCount, 3);
        assert.equal(rendered.mimeType, 'image/png');
        assert.ok(rendered.width >= 1 && rendered.width <= MAX_PDF_RENDER_WIDTH);
        assert.ok(rendered.height >= 1 && rendered.height <= MAX_PDF_RENDER_HEIGHT);
        assert.equal(rendered.sha256, createHash('sha256').update(rendered.bytes).digest('hex'));

        const parsed = assertValidPngStructure(rendered.bytes);
        assert.equal(parsed.width, rendered.width);
        assert.equal(parsed.height, rendered.height);

        // Must pass our own strict PNG worker validator!
        const validated = await validateImageInWorker(rendered.bytes, 'image/png');
        assert.equal(validated.width, rendered.width);
        assert.equal(validated.height, rendered.height);
      }

      // Landscape page 2 should have width > height.
      const page2 = await renderer.renderPage({
        requestKey: 'viewer-landscape',
        bytes: pdfBytes,
        pageNumber: 2,
        maxWidth: 800,
        maxHeight: 800,
      });
      assert.ok(page2.width > page2.height);

      for (const badPage of [0, -1, 4]) {
        await assert.rejects(
          () =>
            renderer.renderPage({
              requestKey: `bad-${badPage}`,
              bytes: pdfBytes,
              pageNumber: badPage,
            }),
          (err: unknown) =>
            err instanceof AttachmentValidationError && err.code === 'pdf_page_out_of_range',
        );
      }

      assert.equal(renderer.activeCount, 0);
    } finally {
      renderer.dispose();
    }
  });

  it('cancels stale in-flight page renders when user flips pages rapidly', async () => {
    const renderer = new PdfPageRenderer();
    try {
      const pdfBytes = makeSyntheticPdf({
        pages: Array.from({ length: 5 }, (_, i) => ({
          text: `Page ${i + 1} content ${'word '.repeat(20)}`,
          compress: true,
        })),
      });

      const key = 'event-viewer-1';
      const p1 = renderer.renderPage({ requestKey: key, bytes: pdfBytes, pageNumber: 1 });
      const p2 = renderer.renderPage({ requestKey: key, bytes: pdfBytes, pageNumber: 2 });
      const p3 = renderer.renderPage({ requestKey: key, bytes: pdfBytes, pageNumber: 3 });

      const [r1, r2, r3] = await Promise.allSettled([p1, p2, p3]);
      assert.equal(r1.status, 'rejected');
      assert.ok(r1.reason instanceof AttachmentValidationError);
      assert.equal(r1.reason.code, 'pdf_render_cancelled');

      assert.equal(r2.status, 'rejected');
      assert.ok(r2.reason instanceof AttachmentValidationError);
      assert.equal(r2.reason.code, 'pdf_render_cancelled');

      assert.equal(r3.status, 'fulfilled');
      assert.equal(r3.value.pageNumber, 3);
      assertValidPngStructure(r3.value.bytes);
      assert.equal(renderer.activeCount, 0);
    } finally {
      renderer.dispose();
    }
  });

  it('supports AbortSignal cancellation, dispose(), and isolates timeouts/failures', async () => {
    const renderer = new PdfPageRenderer();
    const { service, caller, delivered } = makeHarness();
    const pdfBytes = makeSyntheticPdf({
      pages: [{ text: 'Isolation check page', compress: true }],
    });

    // External AbortSignal
    const ac = new AbortController();
    const abortedPromise = renderer.renderPage({
      requestKey: 'abort-me',
      bytes: pdfBytes,
      pageNumber: 1,
      signal: ac.signal,
    });
    ac.abort();
    await assert.rejects(
      () => abortedPromise,
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_render_cancelled',
    );

    // Timeout isolation
    await assert.rejects(
      () =>
        renderer.renderPage({
          requestKey: 'timeout-job',
          bytes: pdfBytes,
          pageNumber: 1,
          timeoutMs: 1,
        }),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_render_timeout',
    );

    // Subsequent render succeeds normally.
    const recovered = await renderer.renderPage({
      requestKey: 'after-timeout',
      bytes: pdfBytes,
      pageNumber: 1,
    });
    assert.equal(recovered.pageNumber, 1);
    assertValidPngStructure(recovered.bytes);

    // Subsequent notification submission succeeds normally.
    const notifResp = await service.submitNotification(caller, {
      title: 'Still healthy',
      body: 'Main thread unaffected by PDF worker timeout',
    });
    assert.equal(notifResp.status, 201);
    assert.equal(delivered.length, 1);

    // dispose() cancels in-flight renders and rejects new ones.
    const pendingOnDispose = renderer.renderPage({
      requestKey: 'dispose-job',
      bytes: pdfBytes,
      pageNumber: 1,
    });
    renderer.dispose();
    await assert.rejects(
      () => pendingOnDispose,
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_render_cancelled',
    );
    await assert.rejects(
      () =>
        renderer.renderPage({
          requestKey: 'post-dispose',
          bytes: pdfBytes,
          pageNumber: 1,
        }),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'pdf_render_cancelled',
    );
    assert.equal(renderer.activeCount, 0);
  });

  it('validates compiled dist/attachments/pdf-worker.js path resolution when built', async () => {
    const distValidatorPath = path.resolve('dist/attachments/pdf-validator.js');
    const distWorkerPath = path.resolve('dist/attachments/pdf-worker.js');
    const distRendererPath = path.resolve('dist/attachments/pdf-renderer.js');

    if (!existsSync(distValidatorPath) || !existsSync(distWorkerPath)) {
      return;
    }

    const distValidator = (await import(pathToFileURL(distValidatorPath).href)) as {
      resolvePdfWorkerUrl: () => URL;
      validatePdfInWorker: typeof validatePdfInWorker;
    };
    const distRendererMod = (await import(pathToFileURL(distRendererPath).href)) as {
      PdfPageRenderer: typeof PdfPageRenderer;
    };

    const resolvedUrl = distValidator.resolvePdfWorkerUrl();
    assert.ok(resolvedUrl.href.endsWith('/dist/attachments/pdf-worker.js'));

    const pdfBytes = makeSyntheticPdf({
      pages: [{ text: 'Compiled dist worker smoke test', compress: true }],
    });
    const meta = await distValidator.validatePdfInWorker(pdfBytes);
    assert.equal(meta.pageCount, 1);

    const renderer = new distRendererMod.PdfPageRenderer();
    try {
      const rendered = await renderer.renderPage({
        requestKey: `dist-${randomUUID()}`,
        bytes: pdfBytes,
        pageNumber: 1,
      });
      assertValidPngStructure(rendered.bytes);
    } finally {
      renderer.dispose();
    }
  });
});
