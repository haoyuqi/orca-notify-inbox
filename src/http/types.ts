import type { AuthenticatedCaller } from '../auth/types.ts';
import type { CallerAuthenticator } from '../auth/caller-auth.ts';

export interface IngressLimiterOptions {
  readonly maxGlobalConnections?: number;
  readonly maxConnectionsPerIp?: number;
  readonly maxAuthFailuresPerMinute?: number;
  readonly authFailureWindowMs?: number;
  readonly authFailureEntryTtlMs?: number;
  readonly maxTrackedIps?: number;
  readonly maxConcurrentBodyReads?: number;
  readonly maxConcurrentBodyReadsPerCaller?: number;
  readonly clock?: () => number;
}

export interface AuthThrottleStatus {
  readonly throttled: boolean;
  readonly retryAfterSeconds?: number;
}

export interface IngressLimiterSnapshot {
  readonly activeGlobalConnections: number;
  readonly activeGlobalBodyReads: number;
  readonly trackedAuthFailureIps: number;
}

export interface HttpRequestMetadata {
  readonly method: 'POST' | 'GET';
  readonly path: string;
  readonly remoteAddress: string;
  readonly receivedAtMs: number;
}

export interface HttpJsonResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export type SubmitNotificationHandler = (
  caller: AuthenticatedCaller,
  body: unknown,
  meta: HttpRequestMetadata,
) => Promise<HttpJsonResponse> | HttpJsonResponse;

export type GetNotificationStatusHandler = (
  caller: AuthenticatedCaller,
  eventId: string,
  meta: HttpRequestMetadata,
) => Promise<HttpJsonResponse> | HttpJsonResponse;

export interface SubmitServerAddress {
  readonly host: string;
  readonly port: number;
  readonly family: 4 | 6;
}

export interface SubmitServerOptions {
  readonly host?: string;
  readonly port?: number;
  readonly authenticator: CallerAuthenticator;
  readonly onSubmit: SubmitNotificationHandler;
  readonly onGetStatus: GetNotificationStatusHandler;
  readonly limiter?: import('./ingress-limiter.ts').IngressLimiter;
  readonly headersTimeoutMs?: number;
  readonly bodyReadTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly keepAliveTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly maxHeaderSizeBytes?: number;
  readonly onInternalError?: (error: unknown) => void;
}
