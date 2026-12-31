import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { assertSecureDirectory } from '../config/loader.ts';
import type { AttachmentMetadata } from '../store/types.ts';
import {
  AttachmentStoreError,
  EXTENSION_TO_MIME,
  MAX_ATTACHMENT_BYTES,
  MIME_TO_EXTENSION,
  type ReadAttachmentResult,
  type SupportedAttachmentMimeType,
  type ValidatedAttachment,
} from './types.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_TEMP_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
const OPEN_READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function assertUuid(value: string, label: string): void {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new AttachmentStoreError('ATTACHMENT_INVALID_PATH', `${label} must be a valid UUID`);
  }
}

function isStrictlyInside(rootRealPath: string, targetRealPath: string): boolean {
  const rel = path.relative(rootRealPath, targetRealPath);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isSameUid(uid: number): boolean {
  return typeof process.getuid !== 'function' || uid === process.getuid();
}

function assertExistingSecureDir(dirPath: string, parentRealPath: string, label: string): string {
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new AttachmentStoreError('ATTACHMENT_SYMLINK_REJECTED', `${label} must not be a symlink`);
  }
  if (!stat.isDirectory()) {
    throw new AttachmentStoreError('ATTACHMENT_INVALID_PATH', `${label} must be a directory`);
  }
  if (!isSameUid(stat.uid)) {
    throw new AttachmentStoreError(
      'ATTACHMENT_INSECURE_PERMISSIONS',
      `${label} must be owned by current user`,
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new AttachmentStoreError(
      'ATTACHMENT_INSECURE_PERMISSIONS',
      `${label} must not be accessible by group or others (expected 0700)`,
    );
  }
  const real = realpathSync(dirPath);
  if (!isStrictlyInside(parentRealPath, real)) {
    throw new AttachmentStoreError(
      'ATTACHMENT_INVALID_PATH',
      `${label} resolves outside allowed root directory`,
    );
  }
  return real;
}

function ensureSecureSubdir(dirPath: string, parentRealPath: string, label: string): string {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { mode: 0o700 });
    chmodSync(dirPath, 0o700);
  }
  return assertExistingSecureDir(dirPath, parentRealPath, label);
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) {
      throw new AttachmentStoreError('ATTACHMENT_IO_ERROR', 'Short write while storing attachment');
    }
    offset += written;
  }
}

function safeUnlink(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      // Preserve cleanup flow; caller surfaces primary failure.
    }
  }
}

function isSupportedMime(mime: string): mime is SupportedAttachmentMimeType {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'application/pdf';
}

/**
 * Isolated raw attachment store rooted strictly at `stateDir/attachments`.
 * Files are written atomically as `<eventId>/<attachmentId>.<ext>` using UUIDs
 * and MIME-derived extensions with `0700` directories and `0600` files.
 */
export class AttachmentStore {
  readonly stateDir: string;
  readonly attachmentsDir: string;

  constructor(stateDir: string) {
    assertSecureDirectory(stateDir, 'state');
    this.stateDir = stateDir;
    this.attachmentsDir = path.join(stateDir, 'attachments');
  }

  /**
   * Persist validated raw attachments atomically under `stateDir/attachments/<eventId>/`.
   * On any failure, removes all files written for `eventId` so zero residual files remain.
   */
  writeEventAttachments(
    eventId: string,
    attachments: readonly ValidatedAttachment[],
  ): AttachmentMetadata[] {
    if (attachments.length === 0) {
      return [];
    }

    assertUuid(eventId, 'eventId');
    assertSecureDirectory(this.stateDir, 'state');
    const stateRealDir = realpathSync(this.stateDir);
    const attachmentsRealDir = ensureSecureSubdir(
      this.attachmentsDir,
      stateRealDir,
      'attachments',
    );
    const eventDir = path.join(this.attachmentsDir, eventId);
    const eventRealDir = ensureSecureSubdir(eventDir, attachmentsRealDir, `attachments/${eventId}`);

    const stored: AttachmentMetadata[] = [];
    try {
      for (const att of attachments) {
        assertUuid(att.id, 'attachmentId');
        const ext = MIME_TO_EXTENSION[att.mimeType];
        const filename = `${att.id}.${ext}`;
        const finalPath = path.join(eventDir, filename);
        const tempPath = path.join(eventDir, `.tmp-${att.id}-${randomUUID()}`);

        if (!isStrictlyInside(eventRealDir, path.join(eventRealDir, filename))) {
          throw new AttachmentStoreError(
            'ATTACHMENT_INVALID_PATH',
            'Resolved attachment path escapes event directory',
          );
        }

        let fd: number | undefined;
        try {
          fd = openSync(tempPath, OPEN_TEMP_FLAGS, 0o600);
          writeAll(fd, att.bytes);
          fchmodSync(fd, 0o600);
          fsyncSync(fd);
          closeSync(fd);
          fd = undefined;
          renameSync(tempPath, finalPath);
        } catch (error) {
          if (fd !== undefined) {
            try {
              closeSync(fd);
            } catch {
              // Ignore close error on rollback.
            }
          }
          safeUnlink(tempPath);
          if (error instanceof AttachmentStoreError) {
            throw error;
          }
          const errno = (error as NodeJS.ErrnoException).code;
          if (errno === 'ELOOP') {
            throw new AttachmentStoreError(
              'ATTACHMENT_SYMLINK_REJECTED',
              'Refusing to follow symlink while writing attachment',
            );
          }
          throw new AttachmentStoreError('ATTACHMENT_IO_ERROR', 'Failed to persist attachment file');
        }

        stored.push({
          id: att.id,
          filename: att.displayFilename,
          mimeType: att.mimeType,
          sizeBytes: att.sizeBytes,
          ...(att.width !== undefined ? { width: att.width } : {}),
          ...(att.height !== undefined ? { height: att.height } : {}),
          ...(att.pageCount !== undefined ? { pageCount: att.pageCount } : {}),
          sha256: att.sha256,
          storedPath: `${eventId}/${filename}`,
        });
      }
      return stored;
    } catch (error) {
      this.deleteEventAttachments(eventId);
      throw error;
    }
  }

  /**
   * Read raw attachment bytes and sanitized relative metadata strictly inside
   * `stateDir/attachments/<eventId>/<attachmentId>.<ext>` with symlink and mode checks.
   */
  readAttachment(
    eventId: string,
    attachmentId: string,
    expectedMetadata?: AttachmentMetadata,
  ): ReadAttachmentResult {
    assertUuid(eventId, 'eventId');
    assertUuid(attachmentId, 'attachmentId');
    assertSecureDirectory(this.stateDir, 'state');

    if (!existsSync(this.attachmentsDir)) {
      throw new AttachmentStoreError('ATTACHMENT_NOT_FOUND', 'Attachment not found');
    }

    const stateRealDir = realpathSync(this.stateDir);
    const attachmentsRealDir = assertExistingSecureDir(
      this.attachmentsDir,
      stateRealDir,
      'attachments',
    );
    const eventDir = path.join(this.attachmentsDir, eventId);
    if (!existsSync(eventDir)) {
      throw new AttachmentStoreError('ATTACHMENT_NOT_FOUND', 'Attachment not found');
    }
    const eventRealDir = assertExistingSecureDir(
      eventDir,
      attachmentsRealDir,
      `attachments/${eventId}`,
    );

    const candidates: Array<{
      readonly ext: 'png' | 'jpg' | 'pdf';
      readonly mime: SupportedAttachmentMimeType;
    }> =
      expectedMetadata && isSupportedMime(expectedMetadata.mimeType)
        ? [{ ext: MIME_TO_EXTENSION[expectedMetadata.mimeType], mime: expectedMetadata.mimeType }]
        : [
            { ext: 'png', mime: EXTENSION_TO_MIME.png },
            { ext: 'jpg', mime: EXTENSION_TO_MIME.jpg },
            { ext: 'pdf', mime: EXTENSION_TO_MIME.pdf },
          ];

    let resolved: {
      readonly filePath: string;
      readonly relativeKey: string;
      readonly mime: SupportedAttachmentMimeType;
    } | undefined;
    for (const candidate of candidates) {
      const filename = `${attachmentId}.${candidate.ext}`;
      const fullPath = path.join(eventDir, filename);
      if (existsSync(fullPath)) {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink()) {
          throw new AttachmentStoreError(
            'ATTACHMENT_SYMLINK_REJECTED',
            'Attachment file must not be a symlink',
          );
        }
        resolved = {
          filePath: fullPath,
          relativeKey: `${eventId}/${filename}`,
          mime: candidate.mime,
        };
        break;
      }
    }

    if (!resolved) {
      throw new AttachmentStoreError('ATTACHMENT_NOT_FOUND', 'Attachment not found');
    }

    let fd: number | undefined;
    try {
      fd = openSync(resolved.filePath, OPEN_READ_FLAGS);
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        throw new AttachmentStoreError(
          'ATTACHMENT_INVALID_PATH',
          'Attachment path must be a regular file',
        );
      }
      if (!isSameUid(stat.uid)) {
        throw new AttachmentStoreError(
          'ATTACHMENT_INSECURE_PERMISSIONS',
          'Attachment file must be owned by current user',
        );
      }
      if ((stat.mode & 0o077) !== 0) {
        throw new AttachmentStoreError(
          'ATTACHMENT_INSECURE_PERMISSIONS',
          'Attachment file must not be accessible by group or others (expected 0600)',
        );
      }
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        throw new AttachmentStoreError(
          'ATTACHMENT_INTEGRITY_ERROR',
          'Attachment file exceeds maximum allowed size',
        );
      }

      const realFile = realpathSync(resolved.filePath);
      if (!isStrictlyInside(eventRealDir, realFile)) {
        throw new AttachmentStoreError(
          'ATTACHMENT_INVALID_PATH',
          'Attachment file resolves outside event directory',
        );
      }

      const bytes = readFileSync(fd);
      const sha256 = createHash('sha256').update(bytes).digest('hex');

      if (expectedMetadata) {
        if (bytes.length !== expectedMetadata.sizeBytes || sha256 !== expectedMetadata.sha256) {
          throw new AttachmentStoreError(
            'ATTACHMENT_INTEGRITY_ERROR',
            'Attachment integrity verification failed',
          );
        }
      }

      const metadata: AttachmentMetadata = expectedMetadata
        ? {
            ...expectedMetadata,
            storedPath: resolved.relativeKey,
          }
        : {
            id: attachmentId,
            filename: `${attachmentId}.${MIME_TO_EXTENSION[resolved.mime]}`,
            mimeType: resolved.mime,
            sizeBytes: bytes.length,
            sha256,
            storedPath: resolved.relativeKey,
          };

      return { metadata, bytes };
    } catch (error) {
      if (error instanceof AttachmentStoreError) {
        throw error;
      }
      const errno = (error as NodeJS.ErrnoException).code;
      if (errno === 'ELOOP') {
        throw new AttachmentStoreError(
          'ATTACHMENT_SYMLINK_REJECTED',
          'Refusing to follow symlink while reading attachment',
        );
      }
      if (errno === 'ENOENT') {
        throw new AttachmentStoreError('ATTACHMENT_NOT_FOUND', 'Attachment not found');
      }
      throw new AttachmentStoreError('ATTACHMENT_IO_ERROR', 'Failed to read attachment file');
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  /**
   * Remove all regular files inside `stateDir/attachments/<eventId>/` without following
   * symlinks, then remove the directory if empty.
   */
  deleteEventAttachments(eventId: string): number {
    if (typeof eventId !== 'string' || !UUID_RE.test(eventId)) {
      return 0;
    }
    if (!existsSync(this.attachmentsDir)) {
      return 0;
    }

    const stateRealDir = realpathSync(this.stateDir);
    const attachmentsStat = lstatSync(this.attachmentsDir);
    if (
      attachmentsStat.isSymbolicLink() ||
      !attachmentsStat.isDirectory() ||
      !isSameUid(attachmentsStat.uid)
    ) {
      return 0;
    }
    const attachmentsRealDir = realpathSync(this.attachmentsDir);
    if (!isStrictlyInside(stateRealDir, attachmentsRealDir)) {
      return 0;
    }

    const eventDir = path.join(this.attachmentsDir, eventId);
    if (!existsSync(eventDir)) {
      return 0;
    }
    const eventStat = lstatSync(eventDir);
    if (eventStat.isSymbolicLink() || !eventStat.isDirectory() || !isSameUid(eventStat.uid)) {
      return 0;
    }
    const eventRealDir = realpathSync(eventDir);
    if (!isStrictlyInside(attachmentsRealDir, eventRealDir)) {
      return 0;
    }

    let deleted = 0;
    for (const entry of readdirSync(eventDir)) {
      const entryPath = path.join(eventDir, entry);
      const st = lstatSync(entryPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        continue;
      }
      safeUnlink(entryPath);
      deleted += 1;
    }

    try {
      rmdirSync(eventDir);
    } catch {
      // Directory may be non-empty (e.g., skipped symlink) or already removed.
    }

    return deleted;
  }
}
