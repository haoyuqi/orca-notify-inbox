import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import {
  DEFAULT_LISTEN_HOST,
  DEFAULT_LISTEN_PORT,
  normalizeRemoteAddress,
  parsePrivateListenHost,
  type ParsedListenHost,
} from '../config/listen-address.ts';
import { parseStrictJson, StrictJsonError } from '../config/strict-json.ts';
import type { CallerAuthenticator } from '../auth/caller-auth.ts';
import { IngressLimiter } from './ingress-limiter.ts';
import type {
  GetNotificationStatusHandler,
  HttpRequestMetadata,
  SubmitNotificationHandler,
  SubmitServerAddress,
  SubmitServerOptions,
} from './types.ts';

export const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_BODY_READ_TIMEOUT_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_HEADER_SIZE_BYTES = 16 * 1024;

const UUID_PATH_RE =
  /^\/v1\/notifications\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const JSON_CONTENT_TYPE_RE = /^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i;
const STRICT_CONTENT_LENGTH_RE = /^(?:0|[1-9]\d*)$/;

const EARLY_REJECTION_STATUSES = new Set([400, 401, 408, 411, 413, 415, 417, 429, 500, 503]);

export type SubmitServerErrorCode =
  | 'INVALID_LISTEN_HOST'
  | 'INVALID_LISTEN_PORT'
  | 'SERVER_ALREADY_LISTENING';

export class SubmitServerError extends Error {
  readonly code: SubmitServerErrorCode;

  constructor(code: SubmitServerErrorCode, message: string) {
    super(message);
    this.name = 'SubmitServerError';
    this.code = code;
  }
}

class BodyReadError extends Error {
  readonly status: number;
  readonly errorCode: string;

  constructor(status: number, errorCode: string) {
    super(errorCode);
    this.name = 'BodyReadError';
    this.status = status;
    this.errorCode = errorCode;
  }
}

interface InspectedHeaders {
  readonly hasExpect: boolean;
  readonly duplicateFramingHeader: boolean;
  readonly hostCount: number;
  readonly authorizationHeaders: string[];
  readonly contentLength: string | undefined;
  readonly contentType: string | undefined;
  readonly hasTransferEncoding: boolean;
}

type MatchedRoute =
  | { readonly kind: 'submit' }
  | { readonly kind: 'status'; readonly eventId: string }
  | { readonly kind: 'method_not_allowed'; readonly allow: 'POST' | 'GET' }
  | { readonly kind: 'not_found' };

function inspectRawHeaders(rawHeaders: readonly string[]): InspectedHeaders {
  let hasExpect = false;
  let hostCount = 0;
  let contentLengthCount = 0;
  let contentTypeCount = 0;
  let transferEncodingCount = 0;
  let contentLength: string | undefined;
  let contentType: string | undefined;
  const authorizationHeaders: string[] = [];

  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!.toLowerCase();
    const value = rawHeaders[i + 1]!;
    if (name === 'expect') {
      hasExpect = true;
    } else if (name === 'host') {
      hostCount += 1;
    } else if (name === 'authorization') {
      authorizationHeaders.push(value);
    } else if (name === 'content-length') {
      contentLengthCount += 1;
      contentLength = value.trim();
    } else if (name === 'content-type') {
      contentTypeCount += 1;
      contentType = value;
    } else if (name === 'transfer-encoding') {
      transferEncodingCount += 1;
    }
  }

  return {
    hasExpect,
    duplicateFramingHeader:
      hostCount > 1 ||
      contentLengthCount > 1 ||
      contentTypeCount > 1 ||
      transferEncodingCount > 1,
    hostCount,
    authorizationHeaders,
    contentLength,
    contentType,
    hasTransferEncoding: transferEncodingCount > 0,
  };
}

function matchRoute(rawUrl: string | undefined, method: string | undefined): MatchedRoute {
  if (
    !rawUrl ||
    !rawUrl.startsWith('/') ||
    rawUrl.includes('?') ||
    rawUrl.includes('#') ||
    rawUrl.includes('%') ||
    rawUrl.includes('\\') ||
    rawUrl.includes('..')
  ) {
    return { kind: 'not_found' };
  }

  if (rawUrl === '/v1/notifications') {
    if (method === 'POST') {
      return { kind: 'submit' };
    }
    return { kind: 'method_not_allowed', allow: 'POST' };
  }

  const statusMatch = UUID_PATH_RE.exec(rawUrl);
  if (statusMatch && statusMatch[1]) {
    if (method === 'GET') {
      return { kind: 'status', eventId: statusMatch[1].toLowerCase() };
    }
    return { kind: 'method_not_allowed', allow: 'GET' };
  }

  return { kind: 'not_found' };
}

function sendJsonResponse(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }

  const isEarlyRejection = EARLY_REJECTION_STATUSES.has(status);
  const serialized = JSON.stringify(body === undefined ? null : body);
  const payload = Buffer.from(serialized, 'utf8');

  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', String(payload.byteLength));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');

  if (isEarlyRejection) {
    res.setHeader('Connection', 'close');
    res.shouldKeepAlive = false;
  }

  res.writeHead(status);
  res.end(payload);

  if (isEarlyRejection && !req.complete && req.socket && !req.socket.destroyed) {
    const socket = req.socket;
    const lingerTimer = setTimeout(() => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }, 1_000);
    lingerTimer.unref();
    socket.once('close', () => clearTimeout(lingerTimer));
  }
}

async function readStrictJsonBody(
  req: IncomingMessage,
  expectedLength: number,
  maxBodyBytes: number,
  timeoutMs: number,
  releaseBodySlot: () => void,
): Promise<unknown> {
  try {
    const rawBuffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const finishReject = (err: BodyReadError) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const finishResolve = (buf: Buffer) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(buf);
      };

      const timer = setTimeout(() => {
        req.pause();
        finishReject(new BodyReadError(408, 'request_timeout'));
      }, timeoutMs);
      timer.unref();

      const onData = (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        totalBytes += buf.byteLength;
        if (totalBytes > maxBodyBytes) {
          req.pause();
          finishReject(new BodyReadError(413, 'payload_too_large'));
          return;
        }
        if (totalBytes > expectedLength) {
          req.pause();
          finishReject(new BodyReadError(400, 'bad_request'));
          return;
        }
        chunks.push(buf);
      };

      const onEnd = () => {
        if (!req.complete || totalBytes !== expectedLength) {
          finishReject(new BodyReadError(400, 'bad_request'));
          return;
        }
        finishResolve(Buffer.concat(chunks, totalBytes));
      };

      const onAborted = () => {
        finishReject(new BodyReadError(400, 'bad_request'));
      };

      const onClose = () => {
        if (!settled) {
          finishReject(new BodyReadError(400, 'bad_request'));
        }
      };

      const onError = () => {
        finishReject(new BodyReadError(400, 'bad_request'));
      };

      const cleanup = () => {
        clearTimeout(timer);
        req.off('data', onData);
        req.off('end', onEnd);
        req.off('aborted', onAborted);
        req.off('close', onClose);
        req.off('error', onError);
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('aborted', onAborted);
      req.on('close', onClose);
      req.on('error', onError);
    });

    let decoded: string;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer);
    } catch {
      throw new BodyReadError(400, 'invalid_json');
    }

    try {
      return parseStrictJson(decoded);
    } catch (error) {
      if (error instanceof StrictJsonError) {
        throw new BodyReadError(400, error.kind);
      }
      throw new BodyReadError(400, 'invalid_json');
    }
  } finally {
    releaseBodySlot();
  }
}

function validateListenTarget(rawHost: string, port: number): ParsedListenHost {
  const parsedHost = parsePrivateListenHost(rawHost);
  if (!parsedHost) {
    throw new SubmitServerError(
      'INVALID_LISTEN_HOST',
      'HTTP listen host must be a private IPv4 or IPv6 literal',
    );
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new SubmitServerError(
      'INVALID_LISTEN_PORT',
      'HTTP listen port must be an integer between 0 and 65535',
    );
  }
  return parsedHost;
}

/**
 * Hardened HTTP/1.1 ingress server bound strictly to a private IPv4/IPv6
 * literal with connection/body-read limiting, pre-auth throttling, strict
 * framing checks, and bounded graceful shutdown.
 */
export class SubmitHttpServer {
  readonly #parsedHost: ParsedListenHost;
  readonly #requestedPort: number;
  readonly #limiter: IngressLimiter;
  readonly #onSubmit: SubmitNotificationHandler;
  readonly #onGetStatus: GetNotificationStatusHandler;
  readonly #bodyReadTimeoutMs: number;
  readonly #closeTimeoutMs: number;
  readonly #onInternalError: ((error: unknown) => void) | undefined;
  readonly #server: Server;
  readonly #activeSockets = new Set<Socket>();

  #authenticator: CallerAuthenticator;
  #listeningAddress: SubmitServerAddress | undefined;
  #closePromise: Promise<void> | undefined;

  constructor(options: SubmitServerOptions) {
    const rawHost = options.host ?? DEFAULT_LISTEN_HOST;
    const port = options.port ?? DEFAULT_LISTEN_PORT;
    this.#parsedHost = validateListenTarget(rawHost, port);
    this.#requestedPort = port;
    this.#authenticator = options.authenticator;
    this.#limiter = options.limiter ?? new IngressLimiter();
    this.#onSubmit = options.onSubmit;
    this.#onGetStatus = options.onGetStatus;
    this.#bodyReadTimeoutMs = options.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS;
    this.#closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.#onInternalError = options.onInternalError;

    const headersTimeoutMs = options.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
    const requestTimeoutMs =
      options.requestTimeoutMs ?? Math.max(DEFAULT_REQUEST_TIMEOUT_MS, headersTimeoutMs);

    this.#server = createServer({
      maxHeaderSize: options.maxHeaderSizeBytes ?? DEFAULT_MAX_HEADER_SIZE_BYTES,
    });
    this.#server.headersTimeout = headersTimeoutMs;
    this.#server.requestTimeout = requestTimeoutMs;
    this.#server.keepAliveTimeout = options.keepAliveTimeoutMs ?? DEFAULT_KEEP_ALIVE_TIMEOUT_MS;

    this.#attachServerHandlers();
  }

  get limiter(): IngressLimiter {
    return this.#limiter;
  }

  getAddress(): SubmitServerAddress | undefined {
    return this.#listeningAddress;
  }

  setAuthenticator(authenticator: CallerAuthenticator): void {
    this.#authenticator = authenticator;
  }

  async listen(): Promise<SubmitServerAddress> {
    if (this.#listeningAddress || this.#server.listening) {
      throw new SubmitServerError('SERVER_ALREADY_LISTENING', 'Submit server is already listening');
    }

    const validatedHost = validateListenTarget(this.#parsedHost.host, this.#requestedPort);

    return await new Promise<SubmitServerAddress>((resolve, reject) => {
      const onError = (err: Error) => {
        this.#server.off('listening', onListening);
        reject(err);
      };

      const onListening = () => {
        this.#server.off('error', onError);
        const addr = this.#server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Unexpected server address format'));
          return;
        }
        this.#listeningAddress = {
          host: addr.address,
          port: addr.port,
          family: validatedHost.family,
        };
        resolve(this.#listeningAddress);
      };

      this.#server.once('error', onError);
      this.#server.once('listening', onListening);
      this.#server.listen({
        host: validatedHost.host,
        port: this.#requestedPort,
        exclusive: true,
      });
    });
  }

  async close(): Promise<void> {
    if (this.#closePromise) {
      return this.#closePromise;
    }
    if (!this.#server.listening && !this.#listeningAddress) {
      return;
    }

    this.#closePromise = new Promise<void>((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceTimer);
        this.#listeningAddress = undefined;
        resolve();
      };

      const forceTimer = setTimeout(() => {
        this.#server.closeAllConnections?.();
        for (const socket of this.#activeSockets) {
          if (!socket.destroyed) {
            socket.destroy();
          }
        }
        done();
      }, this.#closeTimeoutMs);
      forceTimer.unref();

      this.#server.close(() => done());
      this.#server.closeIdleConnections?.();
    });

    return this.#closePromise;
  }

  #attachServerHandlers(): void {
    this.#server.on('connection', (socket: Socket) => {
      const release = this.#limiter.admitConnection(socket.remoteAddress);
      if (!release) {
        socket.destroy();
        return;
      }

      this.#activeSockets.add(socket);
      const cleanup = () => {
        this.#activeSockets.delete(socket);
        release();
      };
      socket.once('close', cleanup);
      socket.once('error', cleanup);
    });

    this.#server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
      sendJsonResponse(req, res, 417, { error: 'expectation_failed' });
    });

    this.#server.on('checkExpectation', (req: IncomingMessage, res: ServerResponse) => {
      sendJsonResponse(req, res, 417, { error: 'expectation_failed' });
    });

    this.#server.on('clientError', (err: Error & { code?: string }, socket) => {
      if (err.code === 'ECONNRESET' || !socket.writable) {
        if (!socket.destroyed) {
          socket.destroy();
        }
        return;
      }

      const isTimeout =
        err.code === 'ERR_HTTP_HEADERS_TIMEOUT' || err.code === 'ERR_HTTP_REQUEST_TIMEOUT';
      const statusLine = isTimeout ? '408 Request Timeout' : '400 Bad Request';
      socket.end(
        `HTTP/1.1 ${statusLine}\r\n` +
          'X-Content-Type-Options: nosniff\r\n' +
          'Cache-Control: no-store\r\n' +
          'Connection: close\r\n' +
          'Content-Length: 0\r\n\r\n',
        () => {
          if (!socket.destroyed) {
            socket.destroy();
          }
        },
      );
    });

    this.#server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      void this.#handleRequest(req, res).catch((error) => {
        this.#onInternalError?.(error);
        sendJsonResponse(req, res, 500, { error: 'internal_error' });
      });
    });
  }

  async #handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const headers = inspectRawHeaders(req.rawHeaders);

    if (headers.hasExpect) {
      sendJsonResponse(req, res, 417, { error: 'expectation_failed' });
      return;
    }

    if (headers.duplicateFramingHeader) {
      sendJsonResponse(req, res, 400, { error: 'bad_request' });
      return;
    }

    if (req.httpVersionMajor === 1 && req.httpVersionMinor >= 1 && headers.hostCount !== 1) {
      sendJsonResponse(req, res, 400, { error: 'bad_request' });
      return;
    }

    const route = matchRoute(req.url, req.method);
    if (route.kind === 'not_found') {
      sendJsonResponse(req, res, 404, { error: 'not_found' });
      return;
    }
    if (route.kind === 'method_not_allowed') {
      sendJsonResponse(req, res, 405, { error: 'method_not_allowed' }, { Allow: route.allow });
      return;
    }

    const remoteAddress = normalizeRemoteAddress(req.socket.remoteAddress);
    const throttle = this.#limiter.isAuthThrottled(remoteAddress);
    if (throttle.throttled) {
      sendJsonResponse(
        req,
        res,
        429,
        { error: 'ingress_rate_limited' },
        { 'Retry-After': String(throttle.retryAfterSeconds ?? 1) },
      );
      return;
    }

    const authorizationHeader =
      headers.authorizationHeaders.length === 0
        ? undefined
        : headers.authorizationHeaders.length === 1
          ? headers.authorizationHeaders[0]
          : headers.authorizationHeaders;

    const authResult = this.#authenticator.authenticate({ authorizationHeader });
    if (!authResult.ok) {
      this.#limiter.recordAuthFailure(remoteAddress);
      sendJsonResponse(req, res, 401, { error: 'unauthorized' });
      return;
    }

    const meta: HttpRequestMetadata = {
      method: route.kind === 'submit' ? 'POST' : 'GET',
      path: req.url ?? '/',
      remoteAddress,
      receivedAtMs: Date.now(),
    };

    if (route.kind === 'status') {
      if (
        headers.hasTransferEncoding ||
        (headers.contentLength !== undefined && headers.contentLength !== '0')
      ) {
        sendJsonResponse(req, res, 400, { error: 'bad_request' });
        return;
      }

      const result = await this.#onGetStatus(authResult.caller, route.eventId, meta);
      sendJsonResponse(req, res, result.status, result.body, result.headers);
      return;
    }

    if (headers.contentType === undefined || !JSON_CONTENT_TYPE_RE.test(headers.contentType.trim())) {
      sendJsonResponse(req, res, 415, { error: 'unsupported_media_type' });
      return;
    }

    if (headers.hasTransferEncoding || headers.contentLength === undefined) {
      sendJsonResponse(req, res, 411, { error: 'length_required' });
      return;
    }

    if (!STRICT_CONTENT_LENGTH_RE.test(headers.contentLength)) {
      sendJsonResponse(req, res, 400, { error: 'bad_request' });
      return;
    }

    const contentLength = Number(headers.contentLength);
    if (!Number.isSafeInteger(contentLength)) {
      sendJsonResponse(req, res, 400, { error: 'bad_request' });
      return;
    }

    if (contentLength > authResult.caller.maxBodyBytes) {
      sendJsonResponse(req, res, 413, { error: 'payload_too_large' });
      return;
    }

    const releaseBodySlot = this.#limiter.admitBodyRead(authResult.callerId);
    if (!releaseBodySlot) {
      sendJsonResponse(req, res, 429, { error: 'ingress_rate_limited' });
      return;
    }

    let parsedBody: unknown;
    try {
      parsedBody = await readStrictJsonBody(
        req,
        contentLength,
        authResult.caller.maxBodyBytes,
        this.#bodyReadTimeoutMs,
        releaseBodySlot,
      );
    } catch (error) {
      if (error instanceof BodyReadError) {
        sendJsonResponse(req, res, error.status, { error: error.errorCode });
        return;
      }
      throw error;
    }

    const result = await this.#onSubmit(authResult.caller, parsedBody, meta);
    sendJsonResponse(req, res, result.status, result.body, result.headers);
  }
}

export function createSubmitServer(options: SubmitServerOptions): SubmitHttpServer {
  return new SubmitHttpServer(options);
}
