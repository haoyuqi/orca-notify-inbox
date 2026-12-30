import { normalizeRemoteAddress } from '../config/listen-address.ts';
import type {
  AuthThrottleStatus,
  IngressLimiterOptions,
  IngressLimiterSnapshot,
} from './types.ts';

export const DEFAULT_MAX_GLOBAL_CONNECTIONS = 64;
export const DEFAULT_MAX_CONNECTIONS_PER_IP = 16;
export const DEFAULT_MAX_AUTH_FAILURES_PER_MINUTE = 20;
export const DEFAULT_AUTH_FAILURE_WINDOW_MS = 60_000;
export const DEFAULT_AUTH_FAILURE_ENTRY_TTL_MS = 5 * 60_000;
export const DEFAULT_MAX_TRACKED_IPS = 1_024;
export const DEFAULT_MAX_CONCURRENT_BODY_READS = 8;
export const DEFAULT_MAX_CONCURRENT_BODY_READS_PER_CALLER = 2;

interface AuthFailureEntry {
  timestamps: number[];
  lastSeen: number;
}

function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) {
    throw new RangeError(`Ingress limiter limit must be a positive number, received ${value}`);
  }
  return Math.floor(value);
}

/**
 * Enforces connection caps, bounded-LRU pre-auth failure throttling, and
 * concurrent body-read caps at the HTTP ingress boundary.
 */
export class IngressLimiter {
  readonly #maxGlobalConnections: number;
  readonly #maxConnectionsPerIp: number;
  readonly #maxAuthFailuresPerMinute: number;
  readonly #authFailureWindowMs: number;
  readonly #authFailureEntryTtlMs: number;
  readonly #maxTrackedIps: number;
  readonly #maxConcurrentBodyReads: number;
  readonly #maxConcurrentBodyReadsPerCaller: number;
  readonly #clock: () => number;

  #activeGlobalConnections = 0;
  readonly #connectionsByIp = new Map<string, number>();
  readonly #authFailuresByIp = new Map<string, AuthFailureEntry>();
  #activeGlobalBodyReads = 0;
  readonly #bodyReadsByCaller = new Map<string, number>();

  constructor(options: IngressLimiterOptions = {}) {
    this.#maxGlobalConnections = normalizePositiveLimit(
      options.maxGlobalConnections,
      DEFAULT_MAX_GLOBAL_CONNECTIONS,
    );
    this.#maxConnectionsPerIp = normalizePositiveLimit(
      options.maxConnectionsPerIp,
      DEFAULT_MAX_CONNECTIONS_PER_IP,
    );
    this.#maxAuthFailuresPerMinute = normalizePositiveLimit(
      options.maxAuthFailuresPerMinute,
      DEFAULT_MAX_AUTH_FAILURES_PER_MINUTE,
    );
    this.#authFailureWindowMs = normalizePositiveLimit(
      options.authFailureWindowMs,
      DEFAULT_AUTH_FAILURE_WINDOW_MS,
    );
    this.#authFailureEntryTtlMs = normalizePositiveLimit(
      options.authFailureEntryTtlMs,
      DEFAULT_AUTH_FAILURE_ENTRY_TTL_MS,
    );
    this.#maxTrackedIps = normalizePositiveLimit(
      options.maxTrackedIps,
      DEFAULT_MAX_TRACKED_IPS,
    );
    this.#maxConcurrentBodyReads = normalizePositiveLimit(
      options.maxConcurrentBodyReads,
      DEFAULT_MAX_CONCURRENT_BODY_READS,
    );
    this.#maxConcurrentBodyReadsPerCaller = normalizePositiveLimit(
      options.maxConcurrentBodyReadsPerCaller,
      DEFAULT_MAX_CONCURRENT_BODY_READS_PER_CALLER,
    );
    this.#clock = options.clock ?? (() => performance.now());
  }

  /**
   * Attempts to admit a new TCP connection for the normalized remote IP.
   * Returns an idempotent release callback, or undefined when capped.
   */
  admitConnection(rawRemoteAddress: string | undefined): (() => void) | undefined {
    const ip = normalizeRemoteAddress(rawRemoteAddress);
    const currentIpCount = this.#connectionsByIp.get(ip) ?? 0;
    if (
      this.#activeGlobalConnections >= this.#maxGlobalConnections ||
      currentIpCount >= this.#maxConnectionsPerIp
    ) {
      return undefined;
    }

    this.#activeGlobalConnections += 1;
    this.#connectionsByIp.set(ip, currentIpCount + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeGlobalConnections = Math.max(0, this.#activeGlobalConnections - 1);
      const count = this.#connectionsByIp.get(ip) ?? 0;
      if (count <= 1) {
        this.#connectionsByIp.delete(ip);
      } else {
        this.#connectionsByIp.set(ip, count - 1);
      }
    };
  }

  /**
   * Checks whether the normalized remote IP is currently throttled due to
   * repeated pre-authentication failures within the sliding window.
   */
  isAuthThrottled(rawRemoteAddress: string | undefined): AuthThrottleStatus {
    const ip = normalizeRemoteAddress(rawRemoteAddress);
    const now = this.#clock();
    this.#pruneExpiredFailures(now);

    const entry = this.#authFailuresByIp.get(ip);
    if (!entry) {
      return { throttled: false };
    }

    this.#pruneTimestamps(entry, now);
    if (entry.timestamps.length >= this.#maxAuthFailuresPerMinute) {
      const oldest = entry.timestamps[0]!;
      const retryAfterMs = Math.max(1_000, this.#authFailureWindowMs - (now - oldest));
      return {
        throttled: true,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1_000),
      };
    }

    return { throttled: false };
  }

  /**
   * Records a pre-authentication failure for the normalized remote IP using a
   * bounded LRU map with TTL eviction.
   */
  recordAuthFailure(rawRemoteAddress: string | undefined): void {
    const ip = normalizeRemoteAddress(rawRemoteAddress);
    const now = this.#clock();
    this.#pruneExpiredFailures(now);

    const existing = this.#authFailuresByIp.get(ip);
    if (existing) {
      this.#authFailuresByIp.delete(ip);
      this.#pruneTimestamps(existing, now);
      existing.timestamps.push(now);
      existing.lastSeen = now;
      this.#authFailuresByIp.set(ip, existing);
      return;
    }

    if (this.#authFailuresByIp.size >= this.#maxTrackedIps) {
      const oldestKey = this.#authFailuresByIp.keys().next().value;
      if (oldestKey !== undefined) {
        this.#authFailuresByIp.delete(oldestKey);
      }
    }

    this.#authFailuresByIp.set(ip, {
      timestamps: [now],
      lastSeen: now,
    });
  }

  /**
   * Attempts to acquire a concurrent body-read slot for an authenticated caller.
   * Returns an idempotent release callback, or undefined when capped.
   */
  admitBodyRead(callerId: string): (() => void) | undefined {
    const currentCallerReads = this.#bodyReadsByCaller.get(callerId) ?? 0;
    if (
      this.#activeGlobalBodyReads >= this.#maxConcurrentBodyReads ||
      currentCallerReads >= this.#maxConcurrentBodyReadsPerCaller
    ) {
      return undefined;
    }

    this.#activeGlobalBodyReads += 1;
    this.#bodyReadsByCaller.set(callerId, currentCallerReads + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeGlobalBodyReads = Math.max(0, this.#activeGlobalBodyReads - 1);
      const count = this.#bodyReadsByCaller.get(callerId) ?? 0;
      if (count <= 1) {
        this.#bodyReadsByCaller.delete(callerId);
      } else {
        this.#bodyReadsByCaller.set(callerId, count - 1);
      }
    };
  }

  getSnapshot(): IngressLimiterSnapshot {
    return {
      activeGlobalConnections: this.#activeGlobalConnections,
      activeGlobalBodyReads: this.#activeGlobalBodyReads,
      trackedAuthFailureIps: this.#authFailuresByIp.size,
    };
  }

  #pruneTimestamps(entry: AuthFailureEntry, now: number): void {
    const cutoff = now - this.#authFailureWindowMs;
    while (entry.timestamps.length > 0 && entry.timestamps[0]! <= cutoff) {
      entry.timestamps.shift();
    }
  }

  #pruneExpiredFailures(now: number): void {
    const expiryCutoff = now - this.#authFailureEntryTtlMs;
    for (const [ip, entry] of this.#authFailuresByIp) {
      if (entry.lastSeen <= expiryCutoff) {
        this.#authFailuresByIp.delete(ip);
      } else {
        break;
      }
    }
  }
}
