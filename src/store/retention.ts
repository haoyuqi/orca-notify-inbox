import { existsSync, lstatSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  assertSecureDirectory,
} from '../config/loader.ts';
import type { Disposable } from '../worker/types.ts';
import type { EventStore } from './event-store.ts';
import {
  EventStoreError,
  type AttachmentMetadata,
  type SweepExpiredEventsOptions,
  type SweepResult,
} from './types.ts';

export const ONE_SHOT_FAILED_RETENTION_MS = 5 * 60_000;
export const DEFAULT_RETENTION_INTERVAL_MS = 15 * 60_000;
const MS_PER_DAY = 86_400_000;

export function assertValidRetentionDays(days: number): number {
  if (!Number.isInteger(days) || days < MIN_RETENTION_DAYS || days > MAX_RETENTION_DAYS) {
    throw new RangeError(
      `retentionDays must be an integer ${MIN_RETENTION_DAYS}..${MAX_RETENTION_DAYS}`,
    );
  }
  return days;
}

function toTimestampMs(now: Date | number | string | undefined): number {
  if (now === undefined) return Date.now();
  const ms = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(ms)) {
    throw new RangeError('now must be a valid date');
  }
  return ms;
}

function isStrictlyInsideDir(rootRealPath: string, targetPath: string): boolean {
  const rel = path.relative(rootRealPath, targetPath);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isInsideOrEqualDir(rootRealPath: string, targetPath: string): boolean {
  const rel = path.relative(rootRealPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function cleanupAttachmentFiles(
  stateDir: string,
  referencedAttachments: readonly AttachmentMetadata[],
): { readonly deletedAttachmentFiles: number; readonly skippedSymlinks: number } {
  const attachmentsDir = path.join(stateDir, 'attachments');
  if (!existsSync(attachmentsDir)) {
    return { deletedAttachmentFiles: 0, skippedSymlinks: 0 };
  }

  const dirStat = lstatSync(attachmentsDir);
  if (dirStat.isSymbolicLink()) {
    throw new EventStoreError(
      'STORE_SYMLINK_REJECTED',
      'attachments directory must not be a symlink',
    );
  }
  if (!dirStat.isDirectory()) {
    throw new EventStoreError('STORE_INVALID_PATH', 'attachments path must be a directory');
  }
  if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
    throw new EventStoreError(
      'STORE_INSECURE_PERMISSIONS',
      'attachments directory must be owned by current user',
    );
  }

  const attachmentsRealDir = realpathSync(attachmentsDir);
  const referencedRelativePaths = new Set<string>();

  for (const att of referencedAttachments) {
    if (typeof att.storedPath !== 'string' || att.storedPath.length === 0) continue;
    const candidate = path.isAbsolute(att.storedPath)
      ? path.resolve(att.storedPath)
      : path.resolve(attachmentsDir, att.storedPath);
    const relFromDir = path.relative(attachmentsDir, candidate);
    if (relFromDir.length > 0 && !relFromDir.startsWith('..') && !path.isAbsolute(relFromDir)) {
      referencedRelativePaths.add(relFromDir);
      continue;
    }
    const relFromReal = path.relative(attachmentsRealDir, candidate);
    if (relFromReal.length > 0 && !relFromReal.startsWith('..') && !path.isAbsolute(relFromReal)) {
      referencedRelativePaths.add(relFromReal);
    }
  }

  let deletedAttachmentFiles = 0;
  let skippedSymlinks = 0;
  const dirStack: string[] = [attachmentsDir];

  while (dirStack.length > 0) {
    const currentDir = dirStack.pop()!;
    const entries = readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      const st = lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (st.isDirectory()) {
        const subReal = realpathSync(entryPath);
        if (isStrictlyInsideDir(attachmentsRealDir, subReal)) {
          dirStack.push(entryPath);
        }
        continue;
      }
      if (!st.isFile()) {
        continue;
      }

      const parentReal = realpathSync(path.dirname(entryPath));
      if (!isInsideOrEqualDir(attachmentsRealDir, parentReal)) {
        continue;
      }
      const rel = path.relative(attachmentsDir, entryPath);
      if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }
      if (!referencedRelativePaths.has(rel)) {
        unlinkSync(entryPath);
        deletedAttachmentFiles += 1;
      }
    }
  }

  return { deletedAttachmentFiles, skippedSymlinks };
}

/**
 * Sweep expired events and orphaned attachment files strictly within `store.stateDir`.
 */
export function sweepExpiredEvents(
  store: EventStore,
  options: SweepExpiredEventsOptions = {},
): SweepResult {
  const retentionDays = assertValidRetentionDays(options.retentionDays ?? DEFAULT_RETENTION_DAYS);
  const nowMs = toTimestampMs(options.now);
  const cutoffIso = new Date(nowMs - retentionDays * MS_PER_DAY).toISOString();
  const oneShotCutoffIso = new Date(nowMs - ONE_SHOT_FAILED_RETENTION_MS).toISOString();

  assertSecureDirectory(store.stateDir, 'state');

  const { deletedVisibleCount, deletedOneShotFailedCount } = store.purgeExpiredEvents(
    cutoffIso,
    oneShotCutoffIso,
    options.inFlightEventIds,
  );
  const referencedAttachments = store.listReferencedAttachments();
  const { deletedAttachmentFiles, skippedSymlinks } = cleanupAttachmentFiles(
    store.stateDir,
    referencedAttachments,
  );

  return {
    deletedVisibleCount,
    deletedOneShotFailedCount,
    deletedAttachmentFiles,
    skippedSymlinks,
    cutoffIso,
    oneShotCutoffIso,
  };
}

export interface RetentionManagerOptions {
  readonly retentionDays?: number;
  readonly intervalMs?: number;
  readonly getInFlightEventIds?: () => ReadonlySet<string>;
  readonly onSweep?: (result: SweepResult) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * Periodic retention sweeper integrating with the worker lifecycle (`Disposable`).
 */
export class RetentionManager implements Disposable {
  private readonly store: EventStore;
  private readonly intervalMs: number;
  private readonly getInFlightEventIds: (() => ReadonlySet<string>) | undefined;
  private readonly onSweep: ((result: SweepResult) => void) | undefined;
  private readonly onError: ((error: unknown) => void) | undefined;
  private retentionDays: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(store: EventStore, options: RetentionManagerOptions = {}) {
    this.store = store;
    this.retentionDays = assertValidRetentionDays(options.retentionDays ?? DEFAULT_RETENTION_DAYS);
    const intervalMs = options.intervalMs ?? DEFAULT_RETENTION_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError('intervalMs must be a positive number');
    }
    this.intervalMs = intervalMs;
    this.getInFlightEventIds = options.getInFlightEventIds;
    this.onSweep = options.onSweep;
    this.onError = options.onError;
  }

  getRetentionDays(): number {
    return this.retentionDays;
  }

  setRetentionDays(days: number): void {
    this.retentionDays = assertValidRetentionDays(days);
  }

  isRunning(): boolean {
    return this.timer !== null && !this.disposed;
  }

  start(): void {
    if (this.disposed || this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => {
      if (this.disposed) return;
      try {
        const result = this.sweepNow();
        this.onSweep?.(result);
      } catch (error) {
        this.onError?.(error);
      }
    }, this.intervalMs);
    this.timer.unref?.();
  }

  sweepNow(now?: Date | number | string): SweepResult {
    const inFlightEventIds = this.getInFlightEventIds?.();
    return sweepExpiredEvents(this.store, {
      retentionDays: this.retentionDays,
      ...(now !== undefined ? { now } : {}),
      ...(inFlightEventIds !== undefined ? { inFlightEventIds } : {}),
    });
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
  }
}
