import { createHash, timingSafeEqual } from 'node:crypto';
import { MAX_KEYS_PER_CALLER, isKeyUsable } from '../config/loader.ts';
import {
  ATTACHMENT_TYPE_VALUES,
  ConfigError,
  type AttachmentType,
  type CallerKeyConfig,
  type CallerPolicy,
  type NotifyConfig,
} from '../config/types.ts';
import type {
  AuthFailure,
  AuthResult,
  AuthenticateInput,
  AuthenticatedCaller,
  CallerIdentity,
  ParsedStructuredToken,
  ResolvedCallerPolicy,
} from './types.ts';

export const STRUCTURED_TOKEN_RE = /^pn_([A-Za-z0-9_-]{4,32})\.([A-Za-z0-9_-]{32,128})$/;
export const STANDARD_MAX_BODY_BYTES = 256 * 1024;
export const MAPPING_MAX_BODY_BYTES = 512 * 1024;
export const ATTACHMENT_MAX_BODY_BYTES = 12 * 1024 * 1024;

const BEARER_HEADER_RE = /^Bearer ([^\s,]+)$/i;
const KEY_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;
const TOKEN_HASH_RE = /^sha256:([0-9a-f]{64})$/;
const DUMMY_DIGEST = createHash('sha256').update('orca-notify-inbox-dummy-digest', 'utf8').digest();

interface IndexedKeyEntry {
  readonly callerId: string;
  readonly keyId: string;
  readonly ownerId: string;
  readonly enabled: boolean;
  readonly digest: Buffer;
  readonly revokedAtMs: number | undefined;
  readonly expiresAtMs: number | undefined;
  readonly caller: AuthenticatedCaller;
}

function unauthorizedResult(): AuthFailure {
  return { ok: false, status: 401, error: 'unauthorized' };
}

function parseTimestampMs(raw: string | undefined, context: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be a valid timestamp`);
  }
  return ms;
}

/**
 * Extracts a bearer token only when a single Authorization header is present
 * with the form `Bearer <token>` (case-insensitive scheme, single space, no
 * extra tokens, whitespace, or comma-separated duplicates).
 */
export function extractSingleBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | undefined {
  if (authorizationHeader === undefined) {
    return undefined;
  }

  let headerValue: string;
  if (Array.isArray(authorizationHeader)) {
    if (authorizationHeader.length !== 1) {
      return undefined;
    }
    const only = authorizationHeader[0];
    if (typeof only !== 'string') {
      return undefined;
    }
    headerValue = only;
  } else if (typeof authorizationHeader === 'string') {
    headerValue = authorizationHeader;
  } else {
    return undefined;
  }

  const match = BEARER_HEADER_RE.exec(headerValue);
  if (!match || !match[1]) {
    return undefined;
  }
  return match[1];
}

export function hashSubmissionToken(token: string): string {
  return `sha256:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

export function parseStructuredToken(token: string): ParsedStructuredToken | undefined {
  const match = STRUCTURED_TOKEN_RE.exec(token);
  if (!match || !match[1] || !match[2]) {
    return undefined;
  }
  return {
    keyId: match[1],
    secret: match[2],
  };
}

/**
 * Derives an opaque ownership identifier bound to the caller ID, key ID, and
 * configured token digest so deleting a caller or replacing/revoking a key
 * prevents reusing the old caller identity against historical records.
 */
export function deriveCallerOwnerId(
  callerId: string,
  key: Pick<CallerKeyConfig, 'id' | 'tokenHash'>,
): string {
  const digest = createHash('sha256')
    .update(`orca-notify-inbox:caller-owner:v1\0${callerId}\0${key.id}\0${key.tokenHash}`, 'utf8')
    .digest('hex');
  return `owner_${digest.slice(0, 32)}`;
}

export function resolveCallerPolicy(callerId: string, policy?: CallerPolicy): ResolvedCallerPolicy {
  const conv = policy?.conversation;
  const allowedAttachmentTypes: AttachmentType[] =
    policy?.allowAttachments === false
      ? []
      : policy?.allowedAttachmentTypes
        ? [...policy.allowedAttachmentTypes]
        : policy?.allowAttachments === true
          ? [...ATTACHMENT_TYPE_VALUES]
          : [];

  return {
    allowedSources: policy?.allowedSources ? [...policy.allowedSources] : [callerId],
    allowAttachments: policy?.allowAttachments === false ? false : allowedAttachmentTypes.length > 0,
    allowedAttachmentTypes,
    maxSeverity: policy?.maxSeverity ?? 'critical',
    requireSensitive: policy?.requireSensitive ?? false,
    allowSilentCritical: policy?.allowSilentCritical ?? false,
    conversation: conv
      ? {
          enabled: conv.enabled,
          ...(conv.allowPrompt !== undefined ? { allowPrompt: conv.allowPrompt } : {}),
          ...(conv.allowedProjects !== undefined ? { allowedProjects: [...conv.allowedProjects] } : {}),
          ...(conv.allowedModels !== undefined ? { allowedModels: [...conv.allowedModels] } : {}),
          ...(conv.allowedModeIds !== undefined ? { allowedModeIds: [...conv.allowedModeIds] } : {}),
        }
      : { enabled: false },
  };
}

/**
 * Verifies whether an authenticated caller still holds active ownership over a
 * historical record under the currently active configuration.
 */
export function canAccessCallerData(
  authenticatedCaller: CallerIdentity,
  recordOwnerId: string,
  activeConfig: NotifyConfig,
  nowMs: number = Date.now(),
): boolean {
  if (
    !recordOwnerId ||
    !authenticatedCaller.ownerId ||
    !authenticatedCaller.callerId ||
    !authenticatedCaller.keyId ||
    !Number.isFinite(nowMs)
  ) {
    return false;
  }

  const callerOwnerBuf = Buffer.from(authenticatedCaller.ownerId, 'utf8');
  const recordOwnerBuf = Buffer.from(recordOwnerId, 'utf8');
  if (callerOwnerBuf.length !== recordOwnerBuf.length || !timingSafeEqual(callerOwnerBuf, recordOwnerBuf)) {
    return false;
  }

  if (!Object.hasOwn(activeConfig.callers, authenticatedCaller.callerId)) {
    return false;
  }
  const caller = activeConfig.callers[authenticatedCaller.callerId];
  if (!caller || !caller.enabled || caller.keys.length > MAX_KEYS_PER_CALLER) {
    return false;
  }

  const matchingKey = caller.keys.find((key) => key.id === authenticatedCaller.keyId);
  if (!matchingKey) {
    return false;
  }

  const expectedOwnerId = deriveCallerOwnerId(authenticatedCaller.callerId, matchingKey);
  const expectedBuf = Buffer.from(expectedOwnerId, 'utf8');
  if (expectedBuf.length !== callerOwnerBuf.length || !timingSafeEqual(expectedBuf, callerOwnerBuf)) {
    return false;
  }

  if (matchingKey.revokedAt !== undefined && !Number.isFinite(Date.parse(matchingKey.revokedAt))) {
    return false;
  }
  if (matchingKey.expiresAt !== undefined && !Number.isFinite(Date.parse(matchingKey.expiresAt))) {
    return false;
  }

  return isKeyUsable(matchingKey, nowMs);
}

export class CallerAuthenticator {
  readonly #structuredByKeyId = new Map<string, IndexedKeyEntry>();
  readonly #legacyByHexDigest = new Map<string, IndexedKeyEntry>();

  constructor(config: NotifyConfig) {
    const seenKeyIds = new Set<string>();
    const seenTokenHashes = new Set<string>();

    for (const [callerId, caller] of Object.entries(config.callers)) {
      if (caller.keys.length > MAX_KEYS_PER_CALLER) {
        throw new ConfigError(
          'CONFIG_INVALID_VALUE',
          `callers/${callerId}.json exceeds maximum of ${MAX_KEYS_PER_CALLER} keys`,
        );
      }

      const policy = resolveCallerPolicy(callerId, caller.policy);
      const maxBodyBytes = caller.mapping
        ? MAPPING_MAX_BODY_BYTES
        : policy.allowAttachments
          ? ATTACHMENT_MAX_BODY_BYTES
          : STANDARD_MAX_BODY_BYTES;

      for (const key of caller.keys) {
        if (!KEY_ID_RE.test(key.id)) {
          throw new ConfigError('CONFIG_INVALID_VALUE', `Invalid key id "${key.id}" for caller "${callerId}"`);
        }
        const hashMatch = TOKEN_HASH_RE.exec(key.tokenHash);
        if (!hashMatch || !hashMatch[1]) {
          throw new ConfigError('CONFIG_INVALID_VALUE', `Invalid tokenHash for key "${key.id}"`);
        }
        if (seenKeyIds.has(key.id)) {
          throw new ConfigError('CONFIG_DUPLICATE_KEY_ID', `Duplicate key id "${key.id}" across callers`);
        }
        seenKeyIds.add(key.id);
        if (seenTokenHashes.has(key.tokenHash)) {
          throw new ConfigError('CONFIG_DUPLICATE_TOKEN_HASH', 'Duplicate tokenHash across callers');
        }
        seenTokenHashes.add(key.tokenHash);

        const hexDigest = hashMatch[1];
        const expiresAtMs = parseTimestampMs(key.expiresAt, `callers/${callerId}.json key "${key.id}" expiresAt`);
        const revokedAtMs = parseTimestampMs(key.revokedAt, `callers/${callerId}.json key "${key.id}" revokedAt`);
        const ownerId = deriveCallerOwnerId(callerId, key);

        const authenticatedCaller: AuthenticatedCaller = {
          callerId,
          keyId: key.id,
          ownerId,
          policy,
          ...(caller.defaults !== undefined ? { defaults: caller.defaults } : {}),
          ...(caller.mapping !== undefined ? { mapping: caller.mapping } : {}),
          maxBodyBytes,
        };

        const entry: IndexedKeyEntry = {
          callerId,
          keyId: key.id,
          ownerId,
          enabled: caller.enabled === true,
          digest: Buffer.from(hexDigest, 'hex'),
          revokedAtMs,
          expiresAtMs,
          caller: authenticatedCaller,
        };

        if (key.legacy === true) {
          this.#legacyByHexDigest.set(hexDigest, entry);
        } else {
          this.#structuredByKeyId.set(key.id, entry);
        }
      }
    }
  }

  authenticate({ authorizationHeader, nowMs = Date.now() }: AuthenticateInput): AuthResult {
    if (!Number.isFinite(nowMs)) {
      return unauthorizedResult();
    }

    const token = extractSingleBearerToken(authorizationHeader);
    if (!token) {
      return unauthorizedResult();
    }

    const suppliedDigest = createHash('sha256').update(token, 'utf8').digest();
    const parsed = parseStructuredToken(token);
    const entry = parsed
      ? this.#structuredByKeyId.get(parsed.keyId)
      : this.#legacyByHexDigest.get(suppliedDigest.toString('hex'));

    if (!entry) {
      timingSafeEqual(suppliedDigest, DUMMY_DIGEST);
      return unauthorizedResult();
    }

    const digestMatches =
      suppliedDigest.length === entry.digest.length && timingSafeEqual(suppliedDigest, entry.digest);
    const notRevoked = entry.revokedAtMs === undefined || entry.revokedAtMs > nowMs;
    const notExpired = entry.expiresAtMs === undefined || entry.expiresAtMs > nowMs;

    if (!digestMatches || !entry.enabled || !notRevoked || !notExpired) {
      return unauthorizedResult();
    }

    return {
      ok: true,
      callerId: entry.callerId,
      keyId: entry.keyId,
      ownerId: entry.ownerId,
      caller: entry.caller,
    };
  }
}
