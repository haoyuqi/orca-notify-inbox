import { randomUUID, timingSafeEqual } from 'node:crypto';
import { AttachmentStore } from '../attachments/attachment-store.ts';
import { validateAndDecodeAttachments } from '../attachments/image-validator.ts';
import { AttachmentValidationError, type ValidatedAttachment } from '../attachments/types.ts';
import { canAccessCallerData } from '../auth/caller-auth.ts';
import type { AuthenticatedCaller } from '../auth/types.ts';
import type { NotifyConfig } from '../config/types.ts';
import { authorizeEvent } from '../events/authorization.ts';
import { applyCallerDefaults, validateStandardWireEvent } from '../events/event-input.ts';
import {
  EventPolicyError,
  EventValidationError,
  type AuthorizedEvent,
  type CanonicalEvent,
  type StandardWireEvent,
  type WireConversationOverride,
} from '../events/types.ts';
import type {
  GetNotificationStatusHandler,
  HttpJsonResponse,
  SubmitNotificationHandler,
} from '../http/types.ts';
import type { EventStore } from '../store/event-store.ts';
import { ONE_SHOT_FAILED_RETENTION_MS } from '../store/retention.ts';
import type { AttachmentMetadata, StoredEvent } from '../store/types.ts';
import { RateLimiter } from './rate-limiter.ts';
import type {
  DeliveryAdapter,
  NotificationStatusDto,
  RateLimitSnapshot,
  SubmissionServiceOptions,
} from './types.ts';

export const DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER = 200;
export const DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL = 1_000;
export const DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER = 50;
export const DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL = 200;

function assertValidTimestamp(nowMs: number): number {
  if (!Number.isFinite(nowMs)) {
    throw new RangeError('nowMs must be a finite timestamp');
  }
  return nowMs;
}

function constantTimeOwnerMatch(callerOwnerId: string, recordOwnerId: string): boolean {
  if (!callerOwnerId || !recordOwnerId) {
    return false;
  }
  const a = Buffer.from(callerOwnerId, 'utf8');
  const b = Buffer.from(recordOwnerId, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function toStatusDto(event: StoredEvent, rateLimit: RateLimitSnapshot): NotificationStatusDto {
  return {
    id: event.id,
    status: event.status,
    acceptedAt: event.acceptedAt,
    openedAt: event.openedAt,
    rateLimit,
  };
}

function storedToCanonical(stored: StoredEvent, caller: AuthenticatedCaller): CanonicalEvent {
  const conversation: WireConversationOverride | undefined = stored.conversationTarget
    ? {
        ...(stored.conversationTarget.project !== undefined
          ? { project: stored.conversationTarget.project }
          : {}),
        ...(stored.conversationTarget.provider !== undefined
          ? { provider: stored.conversationTarget.provider }
          : {}),
        ...(stored.conversationTarget.modeId !== undefined
          ? { modeId: stored.conversationTarget.modeId }
          : {}),
        ...(stored.conversationTarget.thinkingOptionId !== undefined
          ? { thinkingOptionId: stored.conversationTarget.thinkingOptionId }
          : {}),
      }
    : undefined;

  return {
    callerId: caller.callerId,
    keyId: caller.keyId,
    ownerId: stored.ownerId,
    eventKey: stored.idempotencyKey,
    explicitEventKey: stored.explicitEventKey,
    source: stored.source,
    title: stored.title,
    body: stored.body,
    severity: stored.severity,
    timestamp: stored.createdAt,
    sensitive: stored.sensitive,
    silent: stored.silent,
    tags: stored.tags,
    clickBehavior: stored.clickBehavior,
    ...(conversation !== undefined ? { conversation } : {}),
    ...(stored.conversationPrompt !== null ? { prompt: stored.conversationPrompt } : {}),
    customPrompt: stored.customPrompt,
    attachments: stored.attachments.map((att) => ({
      filename: att.filename,
      mimeType: att.mimeType,
      contentBase64: '',
    })),
  };
}

/**
 * Coordinates wire validation, caller authorization, failed-event backlog caps,
 * idempotent replay/retry deduplication, concurrent in-flight sharing, delivery
 * rate limiting, and allowlisted status queries.
 */
export class SubmissionService {
  readonly #eventStore: EventStore;
  readonly #attachmentStore: AttachmentStore;
  readonly #rateLimiter: RateLimiter;
  readonly #deliver: DeliveryAdapter;
  readonly #getConfig: () => NotifyConfig | undefined;
  readonly #clock: () => number;
  readonly #maxExplicitFailedPerCaller: number;
  readonly #maxExplicitFailedGlobal: number;
  readonly #maxOneShotFailedPerCaller: number;
  readonly #maxOneShotFailedGlobal: number;
  readonly #oneShotFailedRetentionMs: number;
  readonly #inFlightByKey = new Map<string, Promise<HttpJsonResponse>>();
  readonly #inFlightEventIds = new Set<string>();

  constructor(options: SubmissionServiceOptions) {
    this.#eventStore = options.eventStore;
    this.#attachmentStore = options.attachmentStore ?? new AttachmentStore(options.eventStore.stateDir);
    this.#rateLimiter = options.rateLimiter ?? new RateLimiter();
    this.#deliver = options.deliver;
    this.#getConfig = options.getConfig ?? (() => options.globalConfig);
    this.#clock = options.clock ?? Date.now;
    this.#maxExplicitFailedPerCaller =
      options.maxExplicitFailedPerCaller ?? DEFAULT_MAX_EXPLICIT_FAILED_PER_CALLER;
    this.#maxExplicitFailedGlobal =
      options.maxExplicitFailedGlobal ?? DEFAULT_MAX_EXPLICIT_FAILED_GLOBAL;
    this.#maxOneShotFailedPerCaller =
      options.maxOneShotFailedPerCaller ?? DEFAULT_MAX_ONE_SHOT_FAILED_PER_CALLER;
    this.#maxOneShotFailedGlobal =
      options.maxOneShotFailedGlobal ?? DEFAULT_MAX_ONE_SHOT_FAILED_GLOBAL;
    this.#oneShotFailedRetentionMs =
      options.oneShotFailedRetentionMs ?? ONE_SHOT_FAILED_RETENTION_MS;
  }

  get attachmentStore(): AttachmentStore {
    return this.#attachmentStore;
  }

  get rateLimiter(): RateLimiter {
    return this.#rateLimiter;
  }

  getInFlightEventIds(): ReadonlySet<string> {
    return new Set(this.#inFlightEventIds);
  }

  toHttpHandlers(): {
    readonly onSubmit: SubmitNotificationHandler;
    readonly onGetStatus: GetNotificationStatusHandler;
  } {
    return {
      onSubmit: (caller, body) => this.submitNotification(caller, body),
      onGetStatus: (caller, eventId) => this.getNotificationStatus(caller, eventId),
    };
  }

  async submitNotification(
    caller: AuthenticatedCaller,
    rawBody: unknown,
    nowMs?: number,
  ): Promise<HttpJsonResponse> {
    const hasExplicitNow = nowMs !== undefined;
    const ts = assertValidTimestamp(hasExplicitNow ? nowMs : this.#clock());

    let wireEvent: StandardWireEvent;
    try {
      wireEvent = validateStandardWireEvent(rawBody);
    } catch (error) {
      if (error instanceof EventValidationError) {
        return {
          status: 400,
          body: { error: error.code, code: error.code },
        };
      }
      if (error instanceof AttachmentValidationError) {
        return {
          status: error.status,
          body: { error: error.code, code: error.code },
        };
      }
      throw error;
    }

    const canonical = applyCallerDefaults(wireEvent, caller, ts);

    if (!canonical.explicitEventKey) {
      return this.#admitAndDeliverNew(caller, canonical, ts, hasExplicitNow);
    }

    const dedupKey = `${caller.ownerId}\0${canonical.eventKey}`;
    const existingFlight = this.#inFlightByKey.get(dedupKey);
    if (existingFlight) {
      return existingFlight;
    }

    const flightPromise = this.#submitExplicit(caller, canonical, ts, hasExplicitNow).finally(
      () => {
        if (this.#inFlightByKey.get(dedupKey) === flightPromise) {
          this.#inFlightByKey.delete(dedupKey);
        }
      },
    );
    this.#inFlightByKey.set(dedupKey, flightPromise);
    return flightPromise;
  }

  getNotificationStatus(
    caller: AuthenticatedCaller,
    eventId: string,
    nowMs?: number,
  ): HttpJsonResponse {
    const ts = assertValidTimestamp(nowMs !== undefined ? nowMs : this.#clock());
    const event = this.#eventStore.getById(eventId);
    if (!event) {
      return { status: 404, body: { error: 'not_found' } };
    }

    const activeConfig = this.#getConfig();
    const authorized =
      activeConfig !== undefined
        ? canAccessCallerData(caller, event.ownerId, activeConfig, ts)
        : constantTimeOwnerMatch(caller.ownerId, event.ownerId);

    if (!authorized) {
      return { status: 404, body: { error: 'not_found' } };
    }

    return {
      status: 200,
      body: toStatusDto(event, this.#rateLimiter.peek(caller.callerId, ts)),
    };
  }

  async #submitExplicit(
    caller: AuthenticatedCaller,
    canonical: CanonicalEvent,
    ts: number,
    hasExplicitNow: boolean,
  ): Promise<HttpJsonResponse> {
    const existing = this.#eventStore.getByOwnerAndKey(caller.ownerId, canonical.eventKey);
    if (existing) {
      return this.#handleExistingEvent(caller, existing, ts, hasExplicitNow);
    }
    return this.#admitAndDeliverNew(caller, canonical, ts, hasExplicitNow);
  }

  async #admitAndDeliverNew(
    caller: AuthenticatedCaller,
    canonical: CanonicalEvent,
    ts: number,
    hasExplicitNow: boolean,
  ): Promise<HttpJsonResponse> {
    const authResult = this.#authorize(canonical, caller);
    if (!authResult.ok) {
      return authResult.response;
    }

    // Strictly decode and validate all attachments inside isolated worker threads
    // before writing any files, admitting the event, or consuming rate-limit quota.
    let validatedAttachments: ValidatedAttachment[] = [];
    if (authResult.event.attachments.length > 0) {
      try {
        validatedAttachments = await validateAndDecodeAttachments(authResult.event.attachments);
      } catch (error) {
        if (error instanceof AttachmentValidationError) {
          return {
            status: error.status,
            body: { error: error.code, code: error.code },
          };
        }
        throw error;
      }
    }

    const eventId = randomUUID();
    let attachmentMetadata: AttachmentMetadata[] = [];
    if (validatedAttachments.length > 0) {
      try {
        attachmentMetadata = this.#attachmentStore.writeEventAttachments(
          eventId,
          validatedAttachments,
        );
      } catch {
        this.#attachmentStore.deleteEventAttachments(eventId);
        return {
          status: 503,
          body: {
            error: 'attachment_storage_failed',
            code: 'attachment_storage_failed',
          },
        };
      }
    }

    let admission;
    try {
      admission = this.#admitNewEvent(authResult.event, ts, eventId, attachmentMetadata);
    } catch (error) {
      if (attachmentMetadata.length > 0) {
        this.#attachmentStore.deleteEventAttachments(eventId);
      }
      throw error;
    }

    if (admission.status !== 'created' && attachmentMetadata.length > 0) {
      this.#attachmentStore.deleteEventAttachments(eventId);
    }

    if (admission.status === 'capacity_reached') {
      return {
        status: 503,
        body: {
          error: 'storage_capacity_reached',
          code: 'storage_capacity_reached',
          rateLimit: this.#rateLimiter.peek(caller.callerId, ts),
        },
      };
    }

    if (admission.status === 'existing') {
      return this.#handleExistingEvent(caller, admission.event, ts, hasExplicitNow);
    }

    return this.#deliverAndAccept(caller, admission.event, authResult.event, ts, hasExplicitNow, 201);
  }

  async #handleExistingEvent(
    caller: AuthenticatedCaller,
    existing: StoredEvent,
    ts: number,
    hasExplicitNow: boolean,
  ): Promise<HttpJsonResponse> {
    if (existing.status === 'accepted' || existing.status === 'opened') {
      return {
        status: 200,
        body: toStatusDto(existing, this.#rateLimiter.peek(caller.callerId, ts)),
      };
    }

    // Re-authorize the stored original snapshot against the caller's CURRENT policy;
    // never overwrite the failed snapshot with modified retry payload fields.
    const storedCanonical = storedToCanonical(existing, caller);
    const authResult = this.#authorize(storedCanonical, caller);
    if (!authResult.ok) {
      return authResult.response;
    }

    return this.#deliverAndAccept(caller, existing, authResult.event, ts, hasExplicitNow, 200);
  }

  #authorize(
    canonical: CanonicalEvent,
    caller: AuthenticatedCaller,
  ): { readonly ok: true; readonly event: AuthorizedEvent } | { readonly ok: false; readonly response: HttpJsonResponse } {
    try {
      const result = authorizeEvent(canonical, caller, this.#getConfig());
      return { ok: true, event: result.event };
    } catch (error) {
      if (error instanceof EventPolicyError) {
        return {
          ok: false,
          response: {
            status: 403,
            body: { error: error.code, code: error.code },
          },
        };
      }
      throw error;
    }
  }

  #admitNewEvent(
    authorized: AuthorizedEvent,
    ts: number,
    eventId: string,
    attachments: readonly AttachmentMetadata[],
  ) {
    const createdAtIso = new Date(ts).toISOString();
    const oneShotCutoffIso = new Date(ts - this.#oneShotFailedRetentionMs).toISOString();
    return this.#eventStore.admitEvent(
      {
        id: eventId,
        ownerId: authorized.ownerId,
        idempotencyKey: authorized.eventKey,
        explicitEventKey: authorized.explicitEventKey,
        source: authorized.source,
        severity: authorized.severity,
        title: authorized.title,
        body: authorized.body,
        sensitive: authorized.sensitive,
        silent: authorized.silent,
        tags: authorized.tags,
        clickBehavior: authorized.clickBehavior,
        attachments,
        conversationTarget: authorized.conversationTarget ?? null,
        conversationPrompt: authorized.prompt ?? null,
        customPrompt: authorized.customPrompt,
        createdAt: createdAtIso,
      },
      {
        maxExplicitFailedPerCaller: this.#maxExplicitFailedPerCaller,
        maxExplicitFailedGlobal: this.#maxExplicitFailedGlobal,
        maxOneShotFailedPerCaller: this.#maxOneShotFailedPerCaller,
        maxOneShotFailedGlobal: this.#maxOneShotFailedGlobal,
        oneShotCutoffIso,
        inFlightEventIds: this.#inFlightEventIds,
      },
    );
  }

  async #deliverAndAccept(
    caller: AuthenticatedCaller,
    storedEvent: StoredEvent,
    authorized: AuthorizedEvent,
    ts: number,
    hasExplicitNow: boolean,
    successStatus: 200 | 201,
  ): Promise<HttpJsonResponse> {
    const quota = this.#rateLimiter.consume(caller.callerId, ts);
    if (!quota.allowed) {
      if (!storedEvent.explicitEventKey) {
        this.#eventStore.deleteFailedOneShot(storedEvent.id);
        this.#attachmentStore.deleteEventAttachments(storedEvent.id);
      }
      return {
        status: 429,
        headers: { 'Retry-After': String(quota.retryAfterSeconds) },
        body: {
          error: 'rate_limited',
          code: 'rate_limited',
          retryAfterSeconds: quota.retryAfterSeconds,
          rateLimit: quota.rateLimit,
        },
      };
    }

    this.#inFlightEventIds.add(storedEvent.id);
    try {
      if (!storedEvent.silent) {
        const eventForDelivery: StoredEvent =
          authorized.sensitive && !storedEvent.sensitive
            ? { ...storedEvent, sensitive: true }
            : storedEvent;
        let deliveryResult;
        try {
          deliveryResult = await this.#deliver(eventForDelivery);
        } catch {
          return {
            status: 503,
            body: {
              error: 'delivery_failed',
              code: 'delivery_failed',
              rateLimit: quota.rateLimit,
            },
          };
        }

        if (deliveryResult?.outcome === 'rate_limited') {
          if (!storedEvent.explicitEventKey) {
            this.#eventStore.deleteFailedOneShot(storedEvent.id);
            this.#attachmentStore.deleteEventAttachments(storedEvent.id);
          }
          const retryAfterSeconds =
            typeof deliveryResult.retryAfterSeconds === 'number' &&
            Number.isFinite(deliveryResult.retryAfterSeconds) &&
            deliveryResult.retryAfterSeconds > 0
              ? Math.ceil(deliveryResult.retryAfterSeconds)
              : undefined;
          return {
            status: 429,
            ...(retryAfterSeconds !== undefined
              ? { headers: { 'Retry-After': String(retryAfterSeconds) } }
              : {}),
            body: {
              error: 'rate_limited',
              code: 'rate_limited',
              ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
              rateLimit: quota.rateLimit,
            },
          };
        }

        if (deliveryResult?.outcome === 'failed') {
          return {
            status: 503,
            body: {
              error: 'delivery_failed',
              code: 'delivery_failed',
              rateLimit: quota.rateLimit,
            },
          };
        }
      }

      const acceptedAtMs = hasExplicitNow ? ts : this.#clock();
      const accepted = this.#eventStore.markAccepted(
        storedEvent.id,
        new Date(acceptedAtMs).toISOString(),
      );
      if (!accepted) {
        return {
          status: 503,
          body: {
            error: 'delivery_failed',
            code: 'delivery_failed',
            rateLimit: quota.rateLimit,
          },
        };
      }

      return {
        status: successStatus,
        body: toStatusDto(accepted, quota.rateLimit),
      };
    } finally {
      this.#inFlightEventIds.delete(storedEvent.id);
    }
  }
}
