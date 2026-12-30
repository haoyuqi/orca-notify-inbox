import type {
  RateLimitConsumeResult,
  RateLimitSnapshot,
  RateLimiterOptions,
} from './types.ts';

export const DEFAULT_GLOBAL_DELIVERY_CAPACITY = 10;
export const DEFAULT_GLOBAL_REFILL_INTERVAL_MS = 6_000;
export const DEFAULT_CALLER_DELIVERY_CAPACITY = 3;
export const DEFAULT_CALLER_REFILL_INTERVAL_MS = 12_000;
export const DEFAULT_MAX_TRACKED_RATE_LIMIT_CALLERS = 1_024;

function assertPositiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

function assertValidTimestamp(nowMs: number): number {
  if (!Number.isFinite(nowMs)) {
    throw new RangeError('nowMs must be a finite timestamp');
  }
  return nowMs;
}

class TokenBucket {
  readonly capacity: number;
  readonly refillIntervalMs: number;
  tokens: number;
  lastRefillMs: number;

  constructor(capacity: number, refillIntervalMs: number, initialNowMs: number) {
    this.capacity = capacity;
    this.refillIntervalMs = refillIntervalMs;
    this.tokens = capacity;
    this.lastRefillMs = initialNowMs;
  }

  refill(nowMs: number): void {
    if (this.tokens >= this.capacity) {
      this.tokens = this.capacity;
      this.lastRefillMs = nowMs;
      return;
    }

    const elapsed = Math.max(0, nowMs - this.lastRefillMs);
    const gained = Math.floor(elapsed / this.refillIntervalMs);
    if (gained <= 0) {
      return;
    }

    if (this.tokens + gained >= this.capacity) {
      this.tokens = this.capacity;
      this.lastRefillMs = nowMs;
    } else {
      this.tokens += gained;
      this.lastRefillMs += gained * this.refillIntervalMs;
    }
  }

  msUntilNextToken(nowMs: number): number {
    if (this.tokens >= this.capacity) {
      return 0;
    }
    const elapsed = Math.max(0, nowMs - this.lastRefillMs);
    return Math.max(0, this.refillIntervalMs - elapsed);
  }

  msUntilTokens(targetTokens: number, nowMs: number): number {
    const target = Math.min(this.capacity, targetTokens);
    const missing = target - this.tokens;
    if (missing <= 0) {
      return 0;
    }
    return this.msUntilNextToken(nowMs) + (missing - 1) * this.refillIntervalMs;
  }

  consumeOne(nowMs: number): void {
    if (this.tokens >= this.capacity) {
      this.lastRefillMs = nowMs;
    }
    this.tokens -= 1;
  }
}

/**
 * Dual-bucket in-memory delivery rate limiter enforcing a global plugin bucket
 * (10 capacity, +1 per 6s) and per-caller bucket (3 capacity, +1 per 12s) while
 * exposing only the smaller remaining balance under `scope: 'plugin'`.
 */
export class RateLimiter {
  readonly #globalCapacity: number;
  readonly #globalRefillIntervalMs: number;
  readonly #callerCapacity: number;
  readonly #callerRefillIntervalMs: number;
  readonly #maxTrackedCallers: number;
  readonly #effectiveLimit: number;
  readonly #clock: () => number;
  readonly #globalBucket: TokenBucket;
  readonly #callerBuckets = new Map<string, TokenBucket>();

  constructor(options: RateLimiterOptions = {}) {
    this.#globalCapacity = assertPositiveInteger(
      options.globalCapacity ?? DEFAULT_GLOBAL_DELIVERY_CAPACITY,
      'globalCapacity',
    );
    this.#globalRefillIntervalMs = assertPositiveInteger(
      options.globalRefillIntervalMs ?? DEFAULT_GLOBAL_REFILL_INTERVAL_MS,
      'globalRefillIntervalMs',
    );
    this.#callerCapacity = assertPositiveInteger(
      options.callerCapacity ?? DEFAULT_CALLER_DELIVERY_CAPACITY,
      'callerCapacity',
    );
    this.#callerRefillIntervalMs = assertPositiveInteger(
      options.callerRefillIntervalMs ?? DEFAULT_CALLER_REFILL_INTERVAL_MS,
      'callerRefillIntervalMs',
    );
    this.#maxTrackedCallers = assertPositiveInteger(
      options.maxTrackedCallers ?? DEFAULT_MAX_TRACKED_RATE_LIMIT_CALLERS,
      'maxTrackedCallers',
    );
    this.#effectiveLimit = Math.min(this.#globalCapacity, this.#callerCapacity);
    this.#clock = options.clock ?? Date.now;
    this.#globalBucket = new TokenBucket(
      this.#globalCapacity,
      this.#globalRefillIntervalMs,
      assertValidTimestamp(this.#clock()),
    );
  }

  consume(callerId: string, nowMs: number = this.#clock()): RateLimitConsumeResult {
    const ts = assertValidTimestamp(nowMs);
    this.#globalBucket.refill(ts);
    const callerBucket = this.#getOrCreateCallerBucket(callerId, ts);
    callerBucket.refill(ts);

    if (this.#globalBucket.tokens < 1 || callerBucket.tokens < 1) {
      const waitMs = Math.max(
        this.#globalBucket.tokens < 1 ? this.#globalBucket.msUntilNextToken(ts) : 0,
        callerBucket.tokens < 1 ? callerBucket.msUntilNextToken(ts) : 0,
      );
      const retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
      const rateLimit = this.#buildSnapshot(callerBucket, ts, retryAfterSeconds);
      return {
        allowed: false,
        retryAfterSeconds,
        rateLimit,
      };
    }

    this.#globalBucket.consumeOne(ts);
    callerBucket.consumeOne(ts);

    return {
      allowed: true,
      rateLimit: this.#buildSnapshot(callerBucket, ts),
    };
  }

  peek(callerId: string, nowMs: number = this.#clock()): RateLimitSnapshot {
    const ts = assertValidTimestamp(nowMs);
    this.#globalBucket.refill(ts);
    const callerBucket = this.#callerBuckets.get(callerId);
    if (callerBucket) {
      callerBucket.refill(ts);
      if (callerBucket.tokens >= callerBucket.capacity) {
        this.#callerBuckets.delete(callerId);
      }
    }
    return this.#buildSnapshot(callerBucket, ts);
  }

  #getOrCreateCallerBucket(callerId: string, nowMs: number): TokenBucket {
    const existing = this.#callerBuckets.get(callerId);
    if (existing) {
      // Refresh LRU insertion order.
      this.#callerBuckets.delete(callerId);
      this.#callerBuckets.set(callerId, existing);
      return existing;
    }

    this.#pruneIfNeeded(nowMs);
    const bucket = new TokenBucket(
      this.#callerCapacity,
      this.#callerRefillIntervalMs,
      nowMs,
    );
    this.#callerBuckets.set(callerId, bucket);
    return bucket;
  }

  #pruneIfNeeded(nowMs: number): void {
    if (this.#callerBuckets.size < this.#maxTrackedCallers) {
      return;
    }
    for (const [id, bucket] of this.#callerBuckets) {
      bucket.refill(nowMs);
      if (bucket.tokens >= bucket.capacity) {
        this.#callerBuckets.delete(id);
      }
    }
    while (this.#callerBuckets.size >= this.#maxTrackedCallers) {
      const oldestKey = this.#callerBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.#callerBuckets.delete(oldestKey);
    }
  }

  #buildSnapshot(
    callerBucket: TokenBucket | undefined,
    nowMs: number,
    explicitRetryAfterSeconds?: number,
  ): RateLimitSnapshot {
    const callerTokens = callerBucket ? callerBucket.tokens : this.#callerCapacity;
    const remaining = Math.min(this.#globalBucket.tokens, callerTokens);

    const globalResetMs = this.#globalBucket.msUntilTokens(this.#effectiveLimit, nowMs);
    const callerResetMs = callerBucket
      ? callerBucket.msUntilTokens(this.#effectiveLimit, nowMs)
      : 0;
    const resetAt = new Date(nowMs + Math.max(globalResetMs, callerResetMs)).toISOString();

    let retryAfterSeconds = explicitRetryAfterSeconds;
    if (retryAfterSeconds === undefined && remaining === 0) {
      const waitMs = Math.max(
        this.#globalBucket.tokens < 1 ? this.#globalBucket.msUntilNextToken(nowMs) : 0,
        callerBucket && callerBucket.tokens < 1 ? callerBucket.msUntilNextToken(nowMs) : 0,
      );
      retryAfterSeconds = Math.max(1, Math.ceil(waitMs / 1000));
    }

    return {
      scope: 'plugin',
      limit: this.#effectiveLimit,
      remaining,
      resetAt,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }
}
