import type { NotifyConfig } from '../config/types.ts';
import type { EventStore } from '../store/event-store.ts';
import type { EventStatus, StoredEvent } from '../store/types.ts';

export interface RateLimitSnapshot {
  readonly scope: 'plugin';
  readonly limit: number;
  readonly remaining: number;
  readonly resetAt: string;
  readonly retryAfterSeconds?: number;
}

export type RateLimitConsumeResult =
  | {
      readonly allowed: true;
      readonly rateLimit: RateLimitSnapshot;
    }
  | {
      readonly allowed: false;
      readonly retryAfterSeconds: number;
      readonly rateLimit: RateLimitSnapshot;
    };

export interface RateLimiterOptions {
  readonly globalCapacity?: number;
  readonly globalRefillIntervalMs?: number;
  readonly callerCapacity?: number;
  readonly callerRefillIntervalMs?: number;
  readonly maxTrackedCallers?: number;
  readonly clock?: () => number;
}

export type DeliveryOutcome = 'sent' | 'deduplicated' | 'rate_limited' | 'failed';

export type MobileReceiptStatus = 'unconfirmed';

export interface DeliveryResult {
  readonly outcome: DeliveryOutcome;
  readonly retryAfterSeconds?: number;
  readonly desktopDisplayed?: boolean;
  readonly hostAccepted?: boolean;
  readonly mobileReceipt?: MobileReceiptStatus;
  readonly outcomeUncertain?: boolean;
  readonly reason?: string;
}

export type DeliveryAdapter = (
  event: StoredEvent,
) => Promise<DeliveryResult | void> | DeliveryResult | void;

export interface NotificationStatusDto {
  readonly id: string;
  readonly status: EventStatus;
  readonly acceptedAt: string | null;
  readonly openedAt: string | null;
  readonly rateLimit: RateLimitSnapshot;
}

export interface SubmissionServiceOptions {
  readonly eventStore: EventStore;
  readonly attachmentStore?: import('../attachments/attachment-store.ts').AttachmentStore;
  readonly deliver: DeliveryAdapter;
  readonly rateLimiter?: import('./rate-limiter.ts').RateLimiter;
  readonly globalConfig?: NotifyConfig;
  readonly getConfig?: () => NotifyConfig | undefined;
  readonly clock?: () => number;
  readonly maxExplicitFailedPerCaller?: number;
  readonly maxExplicitFailedGlobal?: number;
  readonly maxOneShotFailedPerCaller?: number;
  readonly maxOneShotFailedGlobal?: number;
  readonly oneShotFailedRetentionMs?: number;
}
