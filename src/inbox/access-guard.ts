import { timingSafeEqual } from 'node:crypto';
import {
  INBOX_ACCESS_ACTIONS,
  INBOX_PANEL_ID,
  INBOX_PLUGIN_ID,
  type AuthorizedInboxPrincipal,
  type InboxAccessAction,
  type InboxAccessCheckResult,
  type InboxAccessContext,
  type InboxAccessErrorCode,
  type InboxAccessGuardOptions,
} from './types.ts';

const SANITIZED_ERROR_MESSAGES: Readonly<Record<InboxAccessErrorCode, string>> = Object.freeze({
  http_token_forbidden: 'HTTP submission tokens cannot access inbox resources',
  wrong_host: 'Request does not match the active host',
  unauthorized_device: 'Device is not paired or authorized for this host',
  revoked_device: 'Device or session access has been revoked',
  unauthorized_panel: 'Surface is not authorized to access inbox resources',
});

const ACCESS_ACTION_SET = new Set<string>(INBOX_ACCESS_ACTIONS);

const HTTP_STATUS_PATH_RE =
  /^\/v1\/notifications\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function constantTimeStringEqual(left: string, right: string): boolean {
  if (!left || !right) {
    return false;
  }
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function hasHttpTokenMarker(context: InboxAccessContext): boolean {
  return (
    context.authKind === 'http_token' ||
    isNonEmptyString(context.bearerToken) ||
    isNonEmptyString(context.callerToken) ||
    isNonEmptyString(context.authorizationHeader) ||
    isNonEmptyString(context.callerId)
  );
}

export class InboxAccessError extends Error {
  readonly code: InboxAccessErrorCode;
  readonly status = 403 as const;

  constructor(code: InboxAccessErrorCode) {
    super(SANITIZED_ERROR_MESSAGES[code]);
    this.name = 'InboxAccessError';
    this.code = code;
  }
}

/**
 * Verifies the strict HTTP caller token boundary: submission tokens may only
 * access `POST /v1/notifications` and `GET /v1/notifications/<uuid>`.
 */
export function isHttpSubmissionRouteAllowed(method: string, rawUrl: string): boolean {
  if (
    !method ||
    !rawUrl ||
    !rawUrl.startsWith('/') ||
    rawUrl.includes('?') ||
    rawUrl.includes('#') ||
    rawUrl.includes('%') ||
    rawUrl.includes('\\') ||
    rawUrl.includes('..')
  ) {
    return false;
  }
  if (rawUrl === '/v1/notifications') {
    return method === 'POST';
  }
  if (HTTP_STATUS_PATH_RE.test(rawUrl)) {
    return method === 'GET';
  }
  return false;
}

/**
 * Strictly guards inbox listings, details, read-state mutations, attachments,
 * subscriptions, and conversation handoff actions to authorized Orca host +
 * paired device + authorized panel/surface contexts.
 */
export class InboxAccessGuard {
  readonly hostId: string;
  readonly pluginId: string;
  readonly panelId: string;
  private readonly authorizedHostSurfaces: ReadonlySet<string>;
  private readonly pairedDevices = new Set<string>();
  private readonly revokedDevices = new Set<string>();
  private readonly revokedSessions = new Set<string>();
  private readonly isDevicePairedCallback: ((deviceId: string) => boolean) | undefined;
  private readonly isDeviceRevokedCallback:
    | ((deviceId: string, sessionId?: string) => boolean)
    | undefined;

  constructor(options: InboxAccessGuardOptions) {
    if (!isNonEmptyString(options.hostId)) {
      throw new RangeError('hostId must be a non-empty string');
    }
    this.hostId = options.hostId;
    this.pluginId = options.pluginId ?? INBOX_PLUGIN_ID;
    this.panelId = options.panelId ?? INBOX_PANEL_ID;
    this.authorizedHostSurfaces = new Set(options.authorizedHostSurfaces ?? []);
    for (const id of options.pairedDeviceIds ?? []) {
      if (isNonEmptyString(id)) {
        this.pairedDevices.add(id);
      }
    }
    for (const id of options.revokedDeviceIds ?? []) {
      if (isNonEmptyString(id)) {
        this.revokedDevices.add(id);
      }
    }
    for (const id of options.revokedSessionIds ?? []) {
      if (isNonEmptyString(id)) {
        this.revokedSessions.add(id);
      }
    }
    this.isDevicePairedCallback = options.isDevicePaired;
    this.isDeviceRevokedCallback = options.isDeviceRevoked;
  }

  pairDevice(deviceId: string): void {
    if (!isNonEmptyString(deviceId)) {
      throw new RangeError('deviceId must be a non-empty string');
    }
    this.pairedDevices.add(deviceId);
    this.revokedDevices.delete(deviceId);
  }

  unpairDevice(deviceId: string): void {
    this.pairedDevices.delete(deviceId);
  }

  revokeDevice(deviceId: string): void {
    if (!isNonEmptyString(deviceId)) {
      throw new RangeError('deviceId must be a non-empty string');
    }
    this.revokedDevices.add(deviceId);
  }

  revokeSession(sessionId: string): void {
    if (!isNonEmptyString(sessionId)) {
      throw new RangeError('sessionId must be a non-empty string');
    }
    this.revokedSessions.add(sessionId);
  }

  checkAccess(context: InboxAccessContext, action: InboxAccessAction): InboxAccessCheckResult {
    try {
      const principal = this.assertAuthorized(context, action);
      return { ok: true, principal };
    } catch (error) {
      if (error instanceof InboxAccessError) {
        return { ok: false, status: error.status, error: error.code };
      }
      throw error;
    }
  }

  assertAuthorized(
    context: InboxAccessContext,
    action: InboxAccessAction,
  ): AuthorizedInboxPrincipal {
    if (!isPlainObject(context)) {
      throw new InboxAccessError('unauthorized_device');
    }

    if (hasHttpTokenMarker(context)) {
      throw new InboxAccessError('http_token_forbidden');
    }

    if (context.authKind !== undefined && context.authKind !== 'orca_device') {
      throw new InboxAccessError('unauthorized_device');
    }

    if (!isNonEmptyString(context.hostId) || !constantTimeStringEqual(context.hostId, this.hostId)) {
      throw new InboxAccessError('wrong_host');
    }

    if (!isNonEmptyString(context.deviceId)) {
      throw new InboxAccessError('unauthorized_device');
    }
    const deviceId = context.deviceId;
    const sessionId = isNonEmptyString(context.sessionId) ? context.sessionId : undefined;

    if (
      context.revoked === true ||
      this.revokedDevices.has(deviceId) ||
      (sessionId !== undefined && this.revokedSessions.has(sessionId)) ||
      this.isDeviceRevokedCallback?.(deviceId, sessionId) === true
    ) {
      throw new InboxAccessError('revoked_device');
    }

    if (context.paired === false) {
      throw new InboxAccessError('unauthorized_device');
    }

    const paired = this.isDevicePairedCallback
      ? this.isDevicePairedCallback(deviceId)
      : this.pairedDevices.has(deviceId);
    if (!paired) {
      throw new InboxAccessError('unauthorized_device');
    }

    if (context.pluginId !== this.pluginId) {
      throw new InboxAccessError('unauthorized_panel');
    }

    const hasValidPanel = context.panelId === this.panelId;
    const hasWrongPanel = context.panelId !== undefined && !hasValidPanel;
    const authorizedSurface =
      isNonEmptyString(context.surface) && this.authorizedHostSurfaces.has(context.surface)
        ? context.surface
        : null;

    if (hasWrongPanel || (!hasValidPanel && authorizedSurface === null)) {
      throw new InboxAccessError('unauthorized_panel');
    }

    if (!ACCESS_ACTION_SET.has(action)) {
      throw new InboxAccessError('unauthorized_panel');
    }

    return Object.freeze({
      hostId: this.hostId,
      deviceId,
      sessionId: sessionId ?? null,
      pluginId: this.pluginId,
      panelId: hasValidPanel ? this.panelId : null,
      surface: authorizedSurface,
      action,
    });
  }
}
