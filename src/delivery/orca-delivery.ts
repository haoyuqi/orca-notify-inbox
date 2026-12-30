import { truncateUtf16Safe } from '../events/event-mapper.ts';
import type { StoredEvent } from '../store/types.ts';
import type { OrcaWorkerContext } from '../worker/types.ts';
import type { DeliveryAdapter, DeliveryResult } from './types.ts';

export const MAX_PUSH_BODY_PREVIEW_CHARS = 120;
export const GENERIC_SENSITIVE_PUSH_TITLE = 'Orca Notify Inbox';
export const GENERIC_SENSITIVE_PUSH_BODY = 'Open Orca to view this notification.';
export const DEFAULT_HOST_CALL_TIMEOUT_MS = 10_000;

export type NativeNotificationPayload = {
  readonly title: string;
  readonly body: string;
};

export interface OrcaDeliveryOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onDeliveryOutcome?: (
    eventId: string,
    outcome: DeliveryResult,
  ) => void | Promise<void>;
}

interface NotificationsShowResponse {
  readonly delivered?: boolean;
}

class DeliveryTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryTimeoutError';
  }
}

const RATE_LIMIT_ERROR_CODES = new Set([
  'rate_limited',
  'too_many_requests',
  'rate-limited',
  'too-many-requests',
  'e_rate_limited',
]);

const TIMEOUT_ERROR_CODES = new Set([
  'etimedout',
  'timed_out',
  'timeout',
  'delivery_timeout',
  'abort_err',
  'err_aborted',
  'ecanceled',
  'err_canceled',
]);

/**
 * Builds the minimal payload sent to Orca's native `notifications.show` API.
 * Sensitive events are strictly redacted to generic text; standard events omit
 * attachments, host paths, tags, and source metadata, with body truncated
 * UTF-16-safely to 120 code units.
 */
export function buildNativeNotificationPayload(
  event: Pick<StoredEvent, 'title' | 'body' | 'sensitive'>,
): NativeNotificationPayload {
  if (event.sensitive === true) {
    return {
      title: GENERIC_SENSITIVE_PUSH_TITLE,
      body: GENERIC_SENSITIVE_PUSH_BODY,
    };
  }

  return {
    title: event.title,
    body: truncateUtf16Safe(event.body, MAX_PUSH_BODY_PREVIEW_CHARS),
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  return value as Record<string, unknown>;
}

function extractRetryAfterSeconds(rec: Record<string, unknown>): number | undefined {
  const raw = rec.retryAfterSeconds ?? rec.retryAfter;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.ceil(raw);
  }
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.ceil(parsed);
    }
  }
  return undefined;
}

function normalizeCode(rec: Record<string, unknown>): string | null {
  return typeof rec.code === 'string' ? rec.code.trim().toLowerCase() : null;
}

function classifyHostError(error: unknown): DeliveryResult {
  if (error instanceof DeliveryTimeoutError) {
    return {
      outcome: 'failed',
      reason: 'delivery_timeout',
      outcomeUncertain: true,
      mobileReceipt: 'unconfirmed',
    };
  }

  const rec = asRecord(error);
  if (rec) {
    const code = normalizeCode(rec);
    const status = typeof rec.status === 'number' ? rec.status : rec.statusCode;

    if (status === 429 || (code !== null && RATE_LIMIT_ERROR_CODES.has(code))) {
      const retryAfterSeconds = extractRetryAfterSeconds(rec);
      return {
        outcome: 'rate_limited',
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        hostAccepted: false,
        desktopDisplayed: false,
        mobileReceipt: 'unconfirmed',
      };
    }

    const name = typeof rec.name === 'string' ? rec.name : '';
    if (
      rec.outcomeUncertain === true ||
      status === 408 ||
      status === 504 ||
      name === 'AbortError' ||
      name === 'TimeoutError' ||
      (code !== null && TIMEOUT_ERROR_CODES.has(code))
    ) {
      return {
        outcome: 'failed',
        reason: 'delivery_timeout',
        outcomeUncertain: true,
        mobileReceipt: 'unconfirmed',
      };
    }
  }

  return {
    outcome: 'failed',
    reason: 'host_error',
    hostAccepted: false,
    desktopDisplayed: false,
    mobileReceipt: 'unconfirmed',
  };
}

async function callHostWithTimeout<T>(
  invoke: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  const hostPromise = Promise.resolve().then(invoke);
  // Prevent unhandled rejection if a hung host call rejects after timeout/abort wins.
  hostPromise.catch(() => {});

  if (timeoutMs === 0 && !signal) {
    return hostPromise;
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DeliveryTimeoutError('Native notification delivery aborted'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DeliveryTimeoutError(`Native notification delivery timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
    }

    hostPromise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

async function emitDeliveryOutcome(
  hook: OrcaDeliveryOptions['onDeliveryOutcome'],
  eventId: string,
  outcome: DeliveryResult,
): Promise<void> {
  if (!hook) {
    return;
  }
  try {
    await hook(eventId, outcome);
  } catch {
    // Observability hooks must never alter or fail delivery outcomes.
  }
}

/**
 * Creates a `DeliveryAdapter` backed by Orca's `notifications.show` host method.
 *
 * Boundary semantics: Orca's `notifications.show` returns `{ delivered: boolean }`
 * solely for the local desktop banner. Even when `delivered` is `false` (for example
 * on headless Electron Serve), Orca's dispatch layer still relays the push to paired
 * mobile/remote clients. Any non-throwing resolution is therefore treated as
 * `outcome: 'sent'` (`hostAccepted: true`) with `mobileReceipt: 'unconfirmed'`.
 */
export function createOrcaDeliveryAdapter(
  orca: OrcaWorkerContext | null | undefined,
  options: OrcaDeliveryOptions = {},
): DeliveryAdapter {
  const timeoutMs = options.timeoutMs ?? DEFAULT_HOST_CALL_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('timeoutMs must be a non-negative number');
  }

  return async (event: StoredEvent): Promise<DeliveryResult> => {
    if (
      !orca?.host ||
      typeof orca.host.has !== 'function' ||
      typeof orca.host.call !== 'function' ||
      !orca.host.has('notifications.show')
    ) {
      const unavailable: DeliveryResult = {
        outcome: 'failed',
        reason: 'host_unavailable',
        hostAccepted: false,
        desktopDisplayed: false,
        mobileReceipt: 'unconfirmed',
      };
      await emitDeliveryOutcome(options.onDeliveryOutcome, event.id, unavailable);
      return unavailable;
    }

    if (options.signal?.aborted) {
      const aborted: DeliveryResult = {
        outcome: 'failed',
        reason: 'delivery_timeout',
        hostAccepted: false,
        desktopDisplayed: false,
        outcomeUncertain: false,
        mobileReceipt: 'unconfirmed',
      };
      await emitDeliveryOutcome(options.onDeliveryOutcome, event.id, aborted);
      return aborted;
    }

    const payload = buildNativeNotificationPayload(event);

    let result: DeliveryResult;
    try {
      const res = await callHostWithTimeout(
        () => orca.host!.call<NotificationsShowResponse>('notifications.show', payload),
        timeoutMs,
        options.signal,
      );
      result = {
        outcome: 'sent',
        hostAccepted: true,
        desktopDisplayed: Boolean(res?.delivered),
        mobileReceipt: 'unconfirmed',
      };
    } catch (error) {
      result = classifyHostError(error);
    }

    await emitDeliveryOutcome(options.onDeliveryOutcome, event.id, result);
    return result;
  };
}
