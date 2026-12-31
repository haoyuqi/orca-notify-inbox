import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  AttachmentStore,
  AttachmentStoreError,
  AttachmentValidationError,
  EventStore,
  MAX_ATTACHMENT_BYTES,
  RateLimiter,
  SubmissionService,
  decodeStrictBase64,
  deriveCallerOwnerId,
  hashSubmissionToken,
  resolveCallerPolicy,
  sanitizeDisplayFilename,
  validateAndDecodeAttachments,
  validateImageInWorker,
  type AuthenticatedCaller,
  type CallerPolicy,
  type StoredEvent,
} from '../../src/index.ts';

const BASE_NOW_MS = Date.parse('2026-12-30T12:00:00.000Z');
const tempDirs: string[] = [];

function makeStateDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-notify-att-'));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function makeCaller(options: {
  callerId?: string;
  keyId?: string;
  policy?: CallerPolicy;
} = {}): AuthenticatedCaller {
  const callerId = options.callerId ?? 'img-bot';
  const keyId = options.keyId ?? 'key_img_1';
  const tokenHash = hashSubmissionToken(`pn_${keyId}.secret_${callerId}_12345678901234567890`);
  return {
    callerId,
    keyId,
    ownerId: deriveCallerOwnerId(callerId, { id: keyId, tokenHash }),
    policy: resolveCallerPolicy(callerId, options.policy),
    maxBodyBytes: 12 * 1024 * 1024,
  };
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

function pngChunk(type: string, data: Buffer, corruptCrc = false): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (let i = 0; i < body.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ body[i]!) & 0xff]! ^ (crc >>> 8);
  }
  const crcVal = ((crc ^ 0xffffffff) ^ (corruptCrc ? 0x01 : 0)) >>> 0;
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([len, body, crcBuf]);
}

function makeSyntheticPng(options: {
  width?: number;
  height?: number;
  bitDepth?: number;
  colorType?: number;
  corruptCrc?: boolean;
  trailingBytes?: Buffer;
  includeIdat?: boolean;
  includeIend?: boolean;
  extraChunksAfterIdat?: Buffer[];
} = {}): Buffer {
  const width = options.width ?? 2;
  const height = options.height ?? 3;
  const bitDepth = options.bitDepth ?? 8;
  const colorType = options.colorType ?? 6;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks: Buffer[] = [sig, pngChunk('IHDR', ihdr, options.corruptCrc)];
  if (colorType === 3) {
    chunks.push(pngChunk('PLTE', Buffer.from([0xff, 0x00, 0x00])));
  }
  if (options.includeIdat !== false) {
    chunks.push(pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 255]))));
  }
  if (options.extraChunksAfterIdat) {
    chunks.push(...options.extraChunksAfterIdat);
  }
  if (options.includeIend !== false) {
    chunks.push(pngChunk('IEND', Buffer.alloc(0)));
  }
  if (options.trailingBytes) {
    chunks.push(options.trailingBytes);
  }
  return Buffer.concat(chunks);
}

function makeSyntheticJpeg(options: {
  width?: number;
  height?: number;
  sofMarker?: number;
  progressive?: boolean;
  includeSof?: boolean;
  includeSos?: boolean;
  includeEoi?: boolean;
  trailingBytes?: Buffer;
  entropyBytes?: Buffer;
} = {}): Buffer {
  const width = options.width ?? 16;
  const height = options.height ?? 9;
  const sofMarker = options.sofMarker ?? (options.progressive ? 0xc2 : 0xc0);
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];

  // Minimal APP0 (JFIF)
  parts.push(Buffer.from([0xff, 0xe0, 0x00, 0x08, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]));

  if (options.includeSof !== false) {
    // 3 components -> length = 8 + 3*3 = 17
    const sof = Buffer.alloc(19);
    sof[0] = 0xff;
    sof[1] = sofMarker;
    sof.writeUInt16BE(17, 2);
    sof[4] = 8; // precision
    sof.writeUInt16BE(height, 5);
    sof.writeUInt16BE(width, 7);
    sof[9] = 3; // components
    sof[10] = 1; sof[11] = 0x11; sof[12] = 0;
    sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
    sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
    parts.push(sof);
  }

  if (options.includeSos !== false) {
    // 3 components -> length = 6 + 3*2 = 12
    const sos = Buffer.from([
      0xff, 0xda, 0x00, 0x0c,
      0x03,
      0x01, 0x00, 0x02, 0x11, 0x03, 0x11,
      0x00, 0x3f, 0x00,
    ]);
    parts.push(sos);
    // Include byte-stuffed 0xFF 0x00 and restart marker 0xFF 0xD0 to verify scan handling
    parts.push(options.entropyBytes ?? Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]));
    if (options.progressive) {
      parts.push(sos);
      parts.push(Buffer.from([0x78, 0x9a]));
    }
  }

  if (options.includeEoi !== false) {
    parts.push(Buffer.from([0xff, 0xd9]));
  }
  if (options.trailingBytes) {
    parts.push(options.trailingBytes);
  }
  return Buffer.concat(parts);
}

function listAllFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFilesRecursive(full));
    } else {
      results.push(full);
    }
  }
  return results;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('attachment policy defaults', () => {
  it('disables attachments by default and honors explicit allowAttachments: false', () => {
    const defaultPolicy = resolveCallerPolicy('bot');
    assert.equal(defaultPolicy.allowAttachments, false);
    assert.deepEqual(defaultPolicy.allowedAttachmentTypes, []);

    const disabledExplicit = resolveCallerPolicy('bot', {
      allowAttachments: false,
      allowedAttachmentTypes: ['image/png'],
    });
    assert.equal(disabledExplicit.allowAttachments, false);
    assert.deepEqual(disabledExplicit.allowedAttachmentTypes, []);

    const compatEnabled = resolveCallerPolicy('bot', { allowAttachments: true });
    assert.equal(compatEnabled.allowAttachments, true);
    assert.ok(compatEnabled.allowedAttachmentTypes.includes('image/png'));
    assert.ok(compatEnabled.allowedAttachmentTypes.includes('image/jpeg'));
  });
});

describe('decodeStrictBase64 & sanitizeDisplayFilename', () => {
  it('decodes valid canonical Base64 and rejects malformed/oversized inputs', () => {
    const sample = Buffer.from('hello world', 'utf8');
    assert.deepEqual(decodeStrictBase64(sample.toString('base64')), sample);

    const invalidCases = [
      '',
      'abc', // wrong length mod 4
      'ab==\n', // newline whitespace
      'ab cd===', // spaces
      'data:image/png;base64,AAAA', // data URL prefix
      'AA-_', // URL-safe alphabet
      'A===', // invalid padding
      'AB==', // non-zero unused padding bits (2-pad)
      'AAB=', // non-zero unused padding bits (1-pad)
      '====', // decodes to empty
      'AA!A', // invalid char
    ];

    for (const bad of invalidCases) {
      assert.throws(
        () => decodeStrictBase64(bad),
        (err: unknown) =>
          err instanceof AttachmentValidationError &&
          err.status === 400 &&
          err.code === 'invalid_attachment_base64',
        `expected invalid_attachment_base64 for ${JSON.stringify(bad)}`,
      );
    }

    // Exactly 4 MiB succeeds
    const exactMax = Buffer.alloc(MAX_ATTACHMENT_BYTES, 0x41);
    assert.equal(decodeStrictBase64(exactMax.toString('base64')).length, MAX_ATTACHMENT_BYTES);

    // 4 MiB + 1 byte fails with 413 (same encoded char length, caught by expectedDecodedLength)
    const plusOne = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41);
    assert.throws(
      () => decodeStrictBase64(plusOne.toString('base64')),
      (err: unknown) =>
        err instanceof AttachmentValidationError &&
        err.status === 413 &&
        err.code === 'attachment_too_large',
    );

    // 4 MiB + 3 bytes fails with 413 (exceeds encoded length pre-check)
    const plusThree = Buffer.alloc(MAX_ATTACHMENT_BYTES + 3, 0x41);
    assert.throws(
      () => decodeStrictBase64(plusThree.toString('base64')),
      (err: unknown) =>
        err instanceof AttachmentValidationError &&
        err.status === 413 &&
        err.code === 'attachment_too_large',
    );
  });

  it('sanitizes filenames for display only without path separators, .., or control chars', () => {
    assert.equal(sanitizeDisplayFilename('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeDisplayFilename('..\\..\\windows\\evil.png'), 'evil.png');
    assert.equal(sanitizeDisplayFilename('my\u0000pic\n\r.png'), 'mypic.png');
    assert.equal(sanitizeDisplayFilename('report..v2.png'), 'reportv2.png');
    assert.equal(sanitizeDisplayFilename('../../../'), 'attachment');
    assert.equal(sanitizeDisplayFilename(''), 'attachment');

    const long = `${'a'.repeat(200)}.png`;
    const sanitized = sanitizeDisplayFilename(long);
    assert.ok(sanitized.length <= 128);
    assert.ok(!sanitized.includes('/'));
    assert.ok(!sanitized.includes('\\'));
  });
});

describe('isolated image worker validation', () => {
  it('accepts valid synthetic PNG and JPEG (baseline + progressive)', async () => {
    const png = makeSyntheticPng({ width: 10, height: 20 });
    const pngMeta = await validateImageInWorker(png, 'image/png');
    assert.deepEqual(pngMeta, {
      mimeType: 'image/png',
      width: 10,
      height: 20,
      sizeBytes: png.length,
      sha256: createHash('sha256').update(png).digest('hex'),
    });

    const jpeg = makeSyntheticJpeg({ width: 32, height: 18 });
    const jpegMeta = await validateImageInWorker(jpeg, 'image/jpeg');
    assert.deepEqual(jpegMeta, {
      mimeType: 'image/jpeg',
      width: 32,
      height: 18,
      sizeBytes: jpeg.length,
      sha256: createHash('sha256').update(jpeg).digest('hex'),
    });

    const progressive = makeSyntheticJpeg({ width: 64, height: 48, progressive: true });
    const progMeta = await validateImageInWorker(progressive, 'image/jpeg');
    assert.equal(progMeta.width, 64);
    assert.equal(progMeta.height, 48);
    assert.equal(progMeta.mimeType, 'image/jpeg');
  });

  it('rejects bad CRC, truncated PNG, trailing data after IEND/EOI, and dimension bombs', async () => {
    const badCases: Array<{ label: string; buf: Buffer; mime: string; code: string }> = [
      { label: 'bad PNG CRC', buf: makeSyntheticPng({ corruptCrc: true }), mime: 'image/png', code: 'corrupt_image' },
      { label: 'truncated PNG', buf: makeSyntheticPng().subarray(0, 30), mime: 'image/png', code: 'corrupt_image' },
      { label: 'PNG missing IDAT', buf: makeSyntheticPng({ includeIdat: false }), mime: 'image/png', code: 'corrupt_image' },
      { label: 'PNG missing IEND', buf: makeSyntheticPng({ includeIend: false }), mime: 'image/png', code: 'corrupt_image' },
      { label: 'PNG trailing bytes', buf: makeSyntheticPng({ trailingBytes: Buffer.from('evil') }), mime: 'image/png', code: 'corrupt_image' },
      { label: 'PNG width > 4096', buf: makeSyntheticPng({ width: 4097, height: 1 }), mime: 'image/png', code: 'image_dimensions_exceeded' },
      { label: 'PNG height > 4096', buf: makeSyntheticPng({ width: 1, height: 4097 }), mime: 'image/png', code: 'image_dimensions_exceeded' },
      { label: 'PNG zero dim', buf: makeSyntheticPng({ width: 0, height: 1 }), mime: 'image/png', code: 'corrupt_image' },
      { label: 'JPEG trailing bytes', buf: makeSyntheticJpeg({ trailingBytes: Buffer.from([0x00]) }), mime: 'image/jpeg', code: 'corrupt_image' },
      { label: 'JPEG missing EOI', buf: makeSyntheticJpeg({ includeEoi: false }), mime: 'image/jpeg', code: 'corrupt_image' },
      { label: 'JPEG missing SOF', buf: makeSyntheticJpeg({ includeSof: false }), mime: 'image/jpeg', code: 'corrupt_image' },
      { label: 'JPEG missing SOS', buf: makeSyntheticJpeg({ includeSos: false }), mime: 'image/jpeg', code: 'corrupt_image' },
      { label: 'JPEG width > 4096', buf: makeSyntheticJpeg({ width: 4097, height: 10 }), mime: 'image/jpeg', code: 'image_dimensions_exceeded' },
      { label: 'JPEG truncated segment', buf: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x20, 0x01]), mime: 'image/jpeg', code: 'corrupt_image' },
      { label: 'PNG as JPEG spoof', buf: makeSyntheticPng(), mime: 'image/jpeg', code: 'mime_mismatch' },
      { label: 'JPEG as PNG spoof', buf: makeSyntheticJpeg(), mime: 'image/png', code: 'mime_mismatch' },
      { label: 'HTML as PNG spoof', buf: Buffer.from('<!doctype html><script>alert(1)</script>'), mime: 'image/png', code: 'invalid_image_signature' },
      { label: 'SVG as JPEG spoof', buf: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), mime: 'image/jpeg', code: 'invalid_image_signature' },
      { label: 'PDF unsupported', buf: Buffer.from('%PDF-1.4\n%%EOF'), mime: 'application/pdf', code: 'unsupported_attachment_type' },
    ];

    for (const tc of badCases) {
      await assert.rejects(
        () => validateImageInWorker(tc.buf, tc.mime),
        (err: unknown) =>
          err instanceof AttachmentValidationError &&
          err.status === 400 &&
          err.code === tc.code,
        `expected ${tc.code} for ${tc.label}`,
      );
    }

    // Also enforce maxPixels strictly even when width/height individually fit maxWidth/maxHeight
    await assert.rejects(
      () => validateImageInWorker(makeSyntheticPng({ width: 100, height: 100 }), 'image/png', { maxPixels: 5000 }),
      (err: unknown) =>
        err instanceof AttachmentValidationError && err.code === 'image_dimensions_exceeded',
    );
  });

  it('rejects more than 2 attachments in validateAndDecodeAttachments', async () => {
    const pngBase64 = makeSyntheticPng().toString('base64');
    await assert.rejects(
      () =>
        validateAndDecodeAttachments([
          { filename: 'a.png', mimeType: 'image/png', contentBase64: pngBase64 },
          { filename: 'b.png', mimeType: 'image/png', contentBase64: pngBase64 },
          { filename: 'c.png', mimeType: 'image/png', contentBase64: pngBase64 },
        ]),
      (err: unknown) =>
        err instanceof AttachmentValidationError &&
        err.status === 400 &&
        err.code === 'too_many_attachments',
    );
  });
});

describe('AttachmentStore isolation & permissions', () => {
  it('stores validated files with 0700/0600 modes, MIME extensions, and safe relative keys', async () => {
    const stateDir = makeStateDir();
    const attStore = new AttachmentStore(stateDir);
    const png = makeSyntheticPng({ width: 4, height: 5 });
    const [validated] = await validateAndDecodeAttachments([
      { filename: 'evil.exe', mimeType: 'image/png', contentBase64: png.toString('base64') },
    ]);
    const eventId = randomUUID();
    const metadataList = attStore.writeEventAttachments(eventId, [validated!]);
    assert.equal(metadataList.length, 1);
    const meta = metadataList[0]!;

    // Storage path strictly uses UUIDs and MIME-derived extension (.png), never filename
    assert.equal(meta.storedPath, `${eventId}/${validated!.id}.png`);
    assert.ok(!path.isAbsolute(meta.storedPath));

    const attDir = path.join(stateDir, 'attachments');
    const eventDir = path.join(attDir, eventId);
    const fullPath = path.join(attDir, meta.storedPath);
    assert.equal(lstatSync(attDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(eventDir).mode & 0o777, 0o700);
    assert.equal(lstatSync(fullPath).mode & 0o777, 0o600);

    const read = attStore.readAttachment(eventId, validated!.id, meta);
    assert.deepEqual(read.bytes, png);
    assert.equal(read.metadata.storedPath, meta.storedPath);

    // Path traversal IDs rejected
    assert.throws(
      () => attStore.readAttachment('../escape', validated!.id),
      (err: unknown) => err instanceof AttachmentStoreError && err.code === 'ATTACHMENT_INVALID_PATH',
    );

    // Tampered file rejected by integrity check
    writeFileSync(fullPath, Buffer.from('tampered'));
    chmodSync(fullPath, 0o600);
    assert.throws(
      () => attStore.readAttachment(eventId, validated!.id, meta),
      (err: unknown) => err instanceof AttachmentStoreError && err.code === 'ATTACHMENT_INTEGRITY_ERROR',
    );

    // Cleanup removes event dir and files
    assert.equal(attStore.deleteEventAttachments(eventId), 1);
    assert.equal(existsSync(eventDir), false);
  });

  it('rejects symlinks and insecure file modes', async () => {
    const stateDir = makeStateDir();
    const attStore = new AttachmentStore(stateDir);
    const outsideDir = makeStateDir();
    const outsideFile = path.join(outsideDir, 'secret.png');
    writeFileSync(outsideFile, makeSyntheticPng());
    chmodSync(outsideFile, 0o600);

    const eventId = randomUUID();
    const attId = randomUUID();
    const eventDir = path.join(stateDir, 'attachments', eventId);
    mkdirSync(eventDir, { recursive: true, mode: 0o700 });
    chmodSync(path.join(stateDir, 'attachments'), 0o700);
    chmodSync(eventDir, 0o700);

    // Symlink attachment file rejected
    const linkPath = path.join(eventDir, `${attId}.png`);
    symlinkSync(outsideFile, linkPath);
    assert.throws(
      () => attStore.readAttachment(eventId, attId),
      (err: unknown) => err instanceof AttachmentStoreError && err.code === 'ATTACHMENT_SYMLINK_REJECTED',
    );

    // Insecure 0644 file mode rejected
    const badModeId = randomUUID();
    const badModePath = path.join(eventDir, `${badModeId}.png`);
    writeFileSync(badModePath, makeSyntheticPng());
    chmodSync(badModePath, 0o644);
    assert.throws(
      () => attStore.readAttachment(eventId, badModeId),
      (err: unknown) => err instanceof AttachmentStoreError && err.code === 'ATTACHMENT_INSECURE_PERMISSIONS',
    );

    // Symlink attachments directory rejected on write
    const stateDir2 = makeStateDir();
    symlinkSync(outsideDir, path.join(stateDir2, 'attachments'));
    const attStore2 = new AttachmentStore(stateDir2);
    const [validated] = await validateAndDecodeAttachments([
      { filename: 'ok.png', mimeType: 'image/png', contentBase64: makeSyntheticPng().toString('base64') },
    ]);
    assert.throws(
      () => attStore2.writeEventAttachments(randomUUID(), [validated!]),
      (err: unknown) => err instanceof AttachmentStoreError && err.code === 'ATTACHMENT_SYMLINK_REJECTED',
    );
  });
});

describe('SubmissionService attachment pipeline', () => {
  it('validates & persists PNG/JPEG, keeps GET status clean, and cleans up on errors', async () => {
    const stateDir = makeStateDir();
    const store = new EventStore(stateDir);
    try {
      const rateLimiter = new RateLimiter({
        callerCapacity: 3,
        callerRefillIntervalMs: 60_000,
        globalCapacity: 10,
        globalRefillIntervalMs: 60_000,
        clock: () => BASE_NOW_MS,
      });
      const delivered: StoredEvent[] = [];
      const service = new SubmissionService({
        eventStore: store,
        rateLimiter,
        deliver: async (event) => {
          delivered.push(event);
        },
        clock: () => BASE_NOW_MS,
      });

      const caller = makeCaller({
        policy: {
          allowAttachments: true,
          allowedAttachmentTypes: ['image/png', 'image/jpeg'],
        },
      });

      const png = makeSyntheticPng({ width: 8, height: 6 });
      const jpeg = makeSyntheticJpeg({ width: 12, height: 9 });

      // Bad attachments must NOT consume rate-limit quota and must leave ZERO files
      const badPayloads = [
        {
          label: 'malformed base64',
          attachments: [{ filename: 'a.png', mimeType: 'image/png', contentBase64: 'not!valid!' }],
          expectedStatus: 400,
        },
        {
          label: 'PNG labeled JPEG',
          attachments: [{ filename: 'a.jpg', mimeType: 'image/jpeg', contentBase64: png.toString('base64') }],
          expectedStatus: 400,
        },
        {
          label: 'bad CRC PNG',
          attachments: [{ filename: 'a.png', mimeType: 'image/png', contentBase64: makeSyntheticPng({ corruptCrc: true }).toString('base64') }],
          expectedStatus: 400,
        },
        {
          label: 'trailing bytes JPEG',
          attachments: [{ filename: 'a.jpg', mimeType: 'image/jpeg', contentBase64: makeSyntheticJpeg({ trailingBytes: Buffer.from('xyz') }).toString('base64') }],
          expectedStatus: 400,
        },
        {
          label: 'oversized > 4 MiB',
          attachments: [{ filename: 'big.png', mimeType: 'image/png', contentBase64: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 0x41).toString('base64') }],
          expectedStatus: 413,
        },
        {
          label: 'one valid + one bad',
          attachments: [
            { filename: 'ok.png', mimeType: 'image/png', contentBase64: png.toString('base64') },
            { filename: 'bad.jpg', mimeType: 'image/jpeg', contentBase64: Buffer.from('<html></html>').toString('base64') },
          ],
          expectedStatus: 400,
        },
        {
          label: '3 attachments',
          attachments: [
            { filename: '1.png', mimeType: 'image/png', contentBase64: png.toString('base64') },
            { filename: '2.png', mimeType: 'image/png', contentBase64: png.toString('base64') },
            { filename: '3.png', mimeType: 'image/png', contentBase64: png.toString('base64') },
          ],
          expectedStatus: 400,
        },
      ];

      for (const bad of badPayloads) {
        const res = await service.submitNotification(
          caller,
          { title: 'Test', body: 'Body', attachments: bad.attachments },
          BASE_NOW_MS,
        );
        assert.equal(res.status, bad.expectedStatus, `unexpected status for ${bad.label}`);
      }

      assert.equal(rateLimiter.peek(caller.callerId, BASE_NOW_MS).remaining, 3);
      assert.deepEqual(listAllFilesRecursive(path.join(stateDir, 'attachments')), []);
      assert.equal(delivered.length, 0);

      // Valid submission with PNG + JPEG succeeds and persists metadata + raw bytes
      const okRes = await service.submitNotification(
        caller,
        {
          title: 'Screenshot',
          body: 'Attached images',
          eventKey: 'img-ok-1',
          attachments: [
            { filename: 'shot.png', mimeType: 'image/png', contentBase64: png.toString('base64') },
            { filename: 'photo.jpg', mimeType: 'image/jpeg', contentBase64: jpeg.toString('base64') },
          ],
        },
        BASE_NOW_MS,
      );
      assert.equal(okRes.status, 201);
      const okBody = okRes.body as { id: string; status: string };
      assert.equal(okBody.status, 'accepted');
      assert.equal(rateLimiter.peek(caller.callerId, BASE_NOW_MS).remaining, 2);

      const stored = store.getById(okBody.id);
      assert.ok(stored);
      assert.equal(stored.attachments.length, 2);
      assert.equal(stored.attachments[0]!.width, 8);
      assert.equal(stored.attachments[0]!.height, 6);
      assert.equal(stored.attachments[1]!.width, 12);
      assert.equal(stored.attachments[1]!.height, 9);

      for (const att of stored.attachments) {
        const read = service.attachmentStore.readAttachment(stored.id, att.id, att);
        assert.equal(read.bytes.length, att.sizeBytes);
        assert.equal(lstatSync(path.join(stateDir, 'attachments', att.storedPath)).mode & 0o777, 0o600);
      }

      // GET /v1/notifications/<uuid> must never leak attachment bytes, paths, or metadata
      const statusRes = service.getNotificationStatus(caller, okBody.id, BASE_NOW_MS);
      assert.equal(statusRes.status, 200);
      assert.deepEqual(
        Object.keys(statusRes.body as Record<string, unknown>).sort(),
        ['acceptedAt', 'id', 'openedAt', 'rateLimit', 'status'],
      );
      const serialized = JSON.stringify(statusRes.body);
      assert.ok(!serialized.includes('storedPath'));
      assert.ok(!serialized.includes('attachments'));
      assert.ok(!serialized.includes('shot.png'));
    } finally {
      store.close();
    }
  });

  it('rejects retries with 403 when allowAttachments or MIME permission is revoked', async () => {
    const stateDir = makeStateDir();
    const store = new EventStore(stateDir);
    try {
      let shouldFail = true;
      const service = new SubmissionService({
        eventStore: store,
        deliver: async () => {
          if (shouldFail) throw new Error('transport offline');
        },
        clock: () => BASE_NOW_MS,
      });

      const jpegBase64 = makeSyntheticJpeg({ width: 10, height: 10 }).toString('base64');
      const fullCaller = makeCaller({
        policy: { allowAttachments: true, allowedAttachmentTypes: ['image/png', 'image/jpeg'] },
      });

      const first = await service.submitNotification(
        fullCaller,
        {
          title: 'Failed upload',
          body: 'Retry me',
          eventKey: 'att-retry-1',
          attachments: [{ filename: 'pic.jpg', mimeType: 'image/jpeg', contentBase64: jpegBase64 }],
        },
        BASE_NOW_MS,
      );
      assert.equal(first.status, 503);

      // Remove image/jpeg from allowedAttachmentTypes -> 403
      const pngOnlyCaller = makeCaller({
        policy: { allowAttachments: true, allowedAttachmentTypes: ['image/png'] },
      });
      const mimeRevoked = await service.submitNotification(
        pngOnlyCaller,
        { title: 'Ignored', body: 'Ignored', eventKey: 'att-retry-1' },
        BASE_NOW_MS + 1_000,
      );
      assert.equal(mimeRevoked.status, 403);
      assert.equal((mimeRevoked.body as { code: string }).code, 'forbidden_attachment');

      // Revoke allowAttachments entirely -> 403
      const disabledCaller = makeCaller({
        policy: { allowAttachments: false, allowedAttachmentTypes: ['image/jpeg'] },
      });
      const fullyRevoked = await service.submitNotification(
        disabledCaller,
        { title: 'Ignored', body: 'Ignored', eventKey: 'att-retry-1' },
        BASE_NOW_MS + 2_000,
      );
      assert.equal(fullyRevoked.status, 403);
      assert.equal((fullyRevoked.body as { code: string }).code, 'forbidden_attachment');

      // Restore permission -> retry succeeds
      shouldFail = false;
      const retried = await service.submitNotification(
        fullCaller,
        { title: 'Ignored', body: 'Ignored', eventKey: 'att-retry-1' },
        BASE_NOW_MS + 3_000,
      );
      assert.equal(retried.status, 200);
      assert.equal((retried.body as { status: string }).status, 'accepted');
    } finally {
      store.close();
    }
  });

  it('cleans up written files when one-shot submission is rate-limited or backlog is full', async () => {
    const stateDir = makeStateDir();
    const store = new EventStore(stateDir);
    try {
      const rateLimiter = new RateLimiter({
        callerCapacity: 1,
        callerRefillIntervalMs: 60_000,
        globalCapacity: 10,
        globalRefillIntervalMs: 60_000,
        clock: () => BASE_NOW_MS,
      });
      const service = new SubmissionService({
        eventStore: store,
        rateLimiter,
        maxOneShotFailedPerCaller: 1,
        deliver: async () => {},
        clock: () => BASE_NOW_MS,
      });
      const caller = makeCaller({
        policy: { allowAttachments: true, allowedAttachmentTypes: ['image/png'] },
      });
      const pngBase64 = makeSyntheticPng().toString('base64');

      // First consumes the single quota slot
      const first = await service.submitNotification(
        caller,
        { title: 'One', body: 'Body' },
        BASE_NOW_MS,
      );
      assert.equal(first.status, 201);

      // Second one-shot with valid attachment is 429 -> files must be cleaned up
      const rateLimited = await service.submitNotification(
        caller,
        {
          title: 'Two',
          body: 'Body',
          attachments: [{ filename: 'shot.png', mimeType: 'image/png', contentBase64: pngBase64 }],
        },
        BASE_NOW_MS,
      );
      assert.equal(rateLimited.status, 429);
      assert.deepEqual(listAllFilesRecursive(path.join(stateDir, 'attachments')), []);
    } finally {
      store.close();
    }
  });
});
