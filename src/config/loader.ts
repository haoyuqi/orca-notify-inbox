import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import path from 'node:path';
import { DEFAULT_LISTEN_HOST, DEFAULT_LISTEN_PORT, parsePrivateListenHost } from './listen-address.ts';
import { parseStrictJson, StrictJsonError } from './strict-json.ts';
import {
  ATTACHMENT_TYPE_VALUES,
  CURRENT_SCHEMA_VERSION,
  ConfigError,
  SEVERITY_VALUES,
  type AttachmentType,
  type CallerConfig,
  type CallerConversationPolicy,
  type CallerDefaults,
  type CallerDefaultsConversation,
  type CallerKeyConfig,
  type CallerPolicy,
  type ClickBehavior,
  type ConversationOverridesConfig,
  type GlobalConversationConfig,
  type ListenConfig,
  type LoadedConfigResult,
  type ModelOverrideConfig,
  type NotifyConfig,
  type Severity,
} from './types.ts';

export const MAX_CONFIG_FILE_BYTES = 64 * 1024;
export const MAX_CALLERS = 128;
export const MAX_KEYS_PER_CALLER = 5;
export const DEFAULT_RETENTION_DAYS = 30;
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 365;
export const MAX_TAGS = 16;
export const MAX_TAG_LENGTH = 64;
export const MAX_PROMPT_LENGTH = 4_096;

const CALLER_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const KEY_ID_RE = /^[A-Za-z0-9_-]{4,32}$/;
const TOKEN_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const OPTION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const PROVIDER_RE = /^[^/\s]+\/[^\s]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const PROMPT_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/u;
const ISO_DATETIME_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const RESERVED_NAMES = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const SEVERITY_SET = new Set<string>(SEVERITY_VALUES);
const ATTACHMENT_TYPE_SET = new Set<string>(ATTACHMENT_TYPE_VALUES);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ConfigError('CONFIG_UNKNOWN_FIELD', `Unknown field "${key}" in ${context}`);
    }
  }
}

function assertSafeDirectoryPath(raw: unknown, context: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) {
    throw new ConfigError('CONFIG_DANGEROUS_PATH', `${context} must be a non-empty path string`);
  }
  if (CONTROL_CHAR_RE.test(raw) || raw.includes('\0') || raw.includes('\\')) {
    throw new ConfigError('CONFIG_DANGEROUS_PATH', `${context} contains disallowed characters`);
  }
  if (!path.posix.isAbsolute(raw)) {
    throw new ConfigError('CONFIG_DANGEROUS_PATH', `${context} must be an absolute path`);
  }
  const segments = raw.split('/');
  if (segments.includes('..') || segments.includes('.')) {
    throw new ConfigError('CONFIG_DANGEROUS_PATH', `${context} must not contain relative segments`);
  }
  const normalized = path.posix.normalize(raw);
  if (normalized === '/' || normalized.length <= 1) {
    throw new ConfigError('CONFIG_DANGEROUS_PATH', `${context} must not point to filesystem root`);
  }
  return normalized;
}

function assertOptionId(raw: unknown, context: string): string {
  if (typeof raw !== 'string' || !OPTION_ID_RE.test(raw) || RESERVED_NAMES.has(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be a valid identifier`);
  }
  return raw;
}

function assertProvider(raw: unknown, context: string): string {
  if (typeof raw !== 'string' || raw.length > 256 || !PROVIDER_RE.test(raw) || CONTROL_CHAR_RE.test(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be a valid provider/model identifier`);
  }
  return raw;
}

function assertSource(raw: unknown, context: string): string {
  if (typeof raw !== 'string') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be a non-empty source string`);
  }
  return trimmed;
}

function assertIsoDatetime(raw: unknown, context: string): string {
  if (typeof raw !== 'string' || !ISO_DATETIME_OFFSET_RE.test(raw) || Number.isNaN(Date.parse(raw))) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be an ISO-8601 timestamp with timezone offset`);
  }
  return raw;
}

function assertStringArray(
  raw: unknown,
  context: string,
  validator: (item: unknown, itemCtx: string) => string,
  minLength = 0,
  maxLength = 128,
): string[] {
  if (!Array.isArray(raw) || raw.length < minLength || raw.length > maxLength) {
    throw new ConfigError(
      'CONFIG_INVALID_VALUE',
      `${context} must be an array with ${minLength}..${maxLength} items`,
    );
  }
  return raw.map((item, idx) => validator(item, `${context}[${idx}]`));
}

export function assertSecureDirectory(dirPath: string, label: string): void {
  if (!existsSync(dirPath)) {
    throw new ConfigError('CONFIG_NOT_FOUND', `Missing ${label} directory`);
  }
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink()) {
    throw new ConfigError('CONFIG_SYMLINK_REJECTED', `${label} directory must not be a symlink`);
  }
  if (!stat.isDirectory()) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${label} must be a directory`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new ConfigError('CONFIG_INSECURE_PERMISSIONS', `${label} directory must be owned by the current user`);
  }
  const mode = stat.mode & 0o777;
  if (mode !== 0o700) {
    throw new ConfigError(
      'CONFIG_INSECURE_PERMISSIONS',
      `${label} directory permissions must be 0700 (got 0${mode.toString(8)})`,
    );
  }
}

export function readSecureJsonFile(filePath: string, label: string): unknown {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new ConfigError('CONFIG_NOT_FOUND', `Missing ${label}`);
    }
    if (code === 'ELOOP') {
      throw new ConfigError('CONFIG_SYMLINK_REJECTED', `${label} must not be a symlink`);
    }
    throw new ConfigError('CONFIG_INSECURE_PERMISSIONS', `Cannot open ${label}: ${code ?? 'error'}`);
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${label} must be a regular file`);
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new ConfigError('CONFIG_INSECURE_PERMISSIONS', `${label} must be owned by the current user`);
    }
    const mode = stat.mode & 0o777;
    if (mode !== 0o600 && mode !== 0o400) {
      throw new ConfigError(
        'CONFIG_INSECURE_PERMISSIONS',
        `${label} permissions must be 0600 or 0400 (got 0${mode.toString(8)})`,
      );
    }
    if (stat.size > MAX_CONFIG_FILE_BYTES) {
      throw new ConfigError(
        'CONFIG_FILE_TOO_LARGE',
        `${label} exceeds maximum size of ${MAX_CONFIG_FILE_BYTES} bytes`,
      );
    }

    const buf = readFileSync(fd);
    if (buf.byteLength > MAX_CONFIG_FILE_BYTES) {
      throw new ConfigError(
        'CONFIG_FILE_TOO_LARGE',
        `${label} exceeds maximum size of ${MAX_CONFIG_FILE_BYTES} bytes`,
      );
    }
    try {
      return parseStrictJson(buf.toString('utf8'));
    } catch (err) {
      if (err instanceof StrictJsonError) {
        if (err.kind === 'duplicate_key') {
          throw new ConfigError('CONFIG_DUPLICATE_FIELD', `Duplicate JSON key in ${label}`);
        }
        if (err.kind === 'forbidden_key') {
          throw new ConfigError('CONFIG_FORBIDDEN_KEY', `Forbidden JSON key in ${label}`);
        }
      }
      throw new ConfigError('CONFIG_INVALID_JSON', `Invalid JSON syntax in ${label}`);
    }
  } finally {
    closeSync(fd);
  }
}

function parseListenConfig(raw: unknown): ListenConfig {
  if (raw === undefined) {
    return { host: DEFAULT_LISTEN_HOST, port: DEFAULT_LISTEN_PORT, family: 4 };
  }
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', 'config.listen must be an object');
  }
  assertAllowedKeys(raw, new Set(['host', 'port']), 'config.listen');

  const rawHost = raw.host === undefined ? DEFAULT_LISTEN_HOST : raw.host;
  if (typeof rawHost !== 'string') {
    throw new ConfigError('CONFIG_INVALID_VALUE', 'config.listen.host must be a string');
  }
  const parsedHost = parsePrivateListenHost(rawHost);
  if (!parsedHost) {
    throw new ConfigError(
      'CONFIG_INVALID_VALUE',
      'config.listen.host must be a private IPv4 or IPv6 literal',
    );
  }

  const rawPort = raw.port === undefined ? DEFAULT_LISTEN_PORT : raw.port;
  if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new ConfigError('CONFIG_INVALID_VALUE', 'config.listen.port must be an integer 1..65535');
  }

  return { host: parsedHost.host, port: rawPort, family: parsedHost.family };
}

function parseGlobalConversation(raw: unknown): GlobalConversationConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', 'config.conversation must be an object');
  }
  assertAllowedKeys(raw, new Set(['cwd', 'provider', 'modeId', 'thinkingOptionId']), 'config.conversation');
  const cwd = assertSafeDirectoryPath(raw.cwd, 'config.conversation.cwd');
  const provider = assertProvider(raw.provider, 'config.conversation.provider');
  const result: GlobalConversationConfig = {
    cwd,
    provider,
    ...(raw.modeId !== undefined ? { modeId: assertOptionId(raw.modeId, 'config.conversation.modeId') } : {}),
    ...(raw.thinkingOptionId !== undefined
      ? { thinkingOptionId: assertOptionId(raw.thinkingOptionId, 'config.conversation.thinkingOptionId') }
      : {}),
  };
  return result;
}

function parseConversationOverrides(raw: unknown): ConversationOverridesConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', 'config.conversationOverrides must be an object');
  }
  assertAllowedKeys(raw, new Set(['projects', 'models']), 'config.conversationOverrides');

  let projects: Record<string, string> | undefined;
  if (raw.projects !== undefined) {
    if (!isPlainObject(raw.projects)) {
      throw new ConfigError('CONFIG_INVALID_VALUE', 'config.conversationOverrides.projects must be an object');
    }
    projects = Object.create(null) as Record<string, string>;
    for (const [projectId, projectPath] of Object.entries(raw.projects)) {
      assertOptionId(projectId, 'config.conversationOverrides.projects key');
      projects[projectId] = assertSafeDirectoryPath(
        projectPath,
        `config.conversationOverrides.projects.${projectId}`,
      );
    }
  }

  let models: Record<string, ModelOverrideConfig> | undefined;
  if (raw.models !== undefined) {
    if (!isPlainObject(raw.models)) {
      throw new ConfigError('CONFIG_INVALID_VALUE', 'config.conversationOverrides.models must be an object');
    }
    models = Object.create(null) as Record<string, ModelOverrideConfig>;
    for (const [providerKey, spec] of Object.entries(raw.models)) {
      assertProvider(providerKey, 'config.conversationOverrides.models key');
      if (!isPlainObject(spec)) {
        throw new ConfigError(
          'CONFIG_INVALID_VALUE',
          `config.conversationOverrides.models.${providerKey} must be an object`,
        );
      }
      assertAllowedKeys(
        spec,
        new Set(['modeIds', 'thinkingOptionIds']),
        `config.conversationOverrides.models.${providerKey}`,
      );
      models[providerKey] = {
        ...(spec.modeIds !== undefined
          ? {
              modeIds: assertStringArray(
                spec.modeIds,
                `config.conversationOverrides.models.${providerKey}.modeIds`,
                assertOptionId,
              ),
            }
          : {}),
        ...(spec.thinkingOptionIds !== undefined
          ? {
              thinkingOptionIds: assertStringArray(
                spec.thinkingOptionIds,
                `config.conversationOverrides.models.${providerKey}.thinkingOptionIds`,
                assertOptionId,
              ),
            }
          : {}),
      };
    }
  }

  return {
    ...(projects !== undefined ? { projects } : {}),
    ...(models !== undefined ? { models } : {}),
  };
}

function parseCallerKey(raw: unknown, context: string): CallerKeyConfig {
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be an object`);
  }
  assertAllowedKeys(raw, new Set(['id', 'tokenHash', 'legacy', 'expiresAt', 'revokedAt']), context);
  if (typeof raw.id !== 'string' || !KEY_ID_RE.test(raw.id)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.id must match key ID format`);
  }
  if (typeof raw.tokenHash !== 'string' || !TOKEN_HASH_RE.test(raw.tokenHash)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.tokenHash must be a sha256:<64-hex> digest`);
  }
  if (raw.legacy !== undefined && raw.legacy !== true) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.legacy must be true when present`);
  }
  return {
    id: raw.id,
    tokenHash: raw.tokenHash,
    ...(raw.legacy === true ? { legacy: true as const } : {}),
    ...(raw.expiresAt !== undefined ? { expiresAt: assertIsoDatetime(raw.expiresAt, `${context}.expiresAt`) } : {}),
    ...(raw.revokedAt !== undefined ? { revokedAt: assertIsoDatetime(raw.revokedAt, `${context}.revokedAt`) } : {}),
  };
}

function parseCallerConversationPolicy(raw: unknown, context: string): CallerConversationPolicy {
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be an object`);
  }
  assertAllowedKeys(
    raw,
    new Set(['enabled', 'allowPrompt', 'allowedProjects', 'allowedModels', 'allowedModeIds']),
    context,
  );
  if (typeof raw.enabled !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.enabled must be a boolean`);
  }
  if (raw.allowPrompt !== undefined && typeof raw.allowPrompt !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.allowPrompt must be a boolean`);
  }
  return {
    enabled: raw.enabled,
    ...(raw.allowPrompt !== undefined ? { allowPrompt: raw.allowPrompt } : {}),
    ...(raw.allowedProjects !== undefined
      ? { allowedProjects: assertStringArray(raw.allowedProjects, `${context}.allowedProjects`, assertOptionId, 1) }
      : {}),
    ...(raw.allowedModels !== undefined
      ? { allowedModels: assertStringArray(raw.allowedModels, `${context}.allowedModels`, assertProvider, 1) }
      : {}),
    ...(raw.allowedModeIds !== undefined
      ? { allowedModeIds: assertStringArray(raw.allowedModeIds, `${context}.allowedModeIds`, assertOptionId, 1) }
      : {}),
  };
}

function parseCallerPolicy(raw: unknown, context: string): CallerPolicy | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be an object`);
  }
  assertAllowedKeys(
    raw,
    new Set([
      'allowedSources',
      'allowAttachments',
      'allowedAttachmentTypes',
      'maxSeverity',
      'requireSensitive',
      'allowSilentCritical',
      'conversation',
    ]),
    context,
  );
  if (raw.allowAttachments !== undefined && typeof raw.allowAttachments !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.allowAttachments must be a boolean`);
  }
  if (raw.requireSensitive !== undefined && typeof raw.requireSensitive !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.requireSensitive must be a boolean`);
  }
  if (raw.allowSilentCritical !== undefined && typeof raw.allowSilentCritical !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.allowSilentCritical must be a boolean`);
  }
  let maxSeverity: Severity | undefined;
  if (raw.maxSeverity !== undefined) {
    if (typeof raw.maxSeverity !== 'string' || !SEVERITY_SET.has(raw.maxSeverity)) {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.maxSeverity is invalid`);
    }
    maxSeverity = raw.maxSeverity as Severity;
  }
  let allowedAttachmentTypes: AttachmentType[] | undefined;
  if (raw.allowedAttachmentTypes !== undefined) {
    allowedAttachmentTypes = assertStringArray(
      raw.allowedAttachmentTypes,
      `${context}.allowedAttachmentTypes`,
      (item, itemCtx) => {
        if (typeof item !== 'string' || !ATTACHMENT_TYPE_SET.has(item)) {
          throw new ConfigError('CONFIG_INVALID_VALUE', `${itemCtx} is not a supported attachment MIME type`);
        }
        return item;
      },
      1,
      ATTACHMENT_TYPE_VALUES.length,
    ) as AttachmentType[];
  }
  return {
    ...(raw.allowedSources !== undefined
      ? { allowedSources: assertStringArray(raw.allowedSources, `${context}.allowedSources`, assertSource, 1) }
      : {}),
    ...(raw.allowAttachments !== undefined ? { allowAttachments: raw.allowAttachments } : {}),
    ...(allowedAttachmentTypes !== undefined ? { allowedAttachmentTypes } : {}),
    ...(maxSeverity !== undefined ? { maxSeverity } : {}),
    ...(raw.requireSensitive !== undefined ? { requireSensitive: raw.requireSensitive } : {}),
    ...(raw.allowSilentCritical !== undefined ? { allowSilentCritical: raw.allowSilentCritical } : {}),
    ...(raw.conversation !== undefined
      ? { conversation: parseCallerConversationPolicy(raw.conversation, `${context}.conversation`) }
      : {}),
  };
}

function parseCallerDefaults(raw: unknown, context: string): CallerDefaults | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context} must be an object`);
  }
  assertAllowedKeys(
    raw,
    new Set(['source', 'severity', 'sensitive', 'silent', 'tags', 'clickBehavior', 'conversation', 'prompt']),
    context,
  );
  let severity: Severity | undefined;
  if (raw.severity !== undefined) {
    if (typeof raw.severity !== 'string' || !SEVERITY_SET.has(raw.severity)) {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.severity is invalid`);
    }
    severity = raw.severity as Severity;
  }
  if (raw.sensitive !== undefined && typeof raw.sensitive !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.sensitive must be a boolean`);
  }
  if (raw.silent !== undefined && typeof raw.silent !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.silent must be a boolean`);
  }
  let clickBehavior: ClickBehavior | undefined;
  if (raw.clickBehavior !== undefined) {
    if (raw.clickBehavior !== 'details' && raw.clickBehavior !== 'conversation') {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.clickBehavior must be "details" or "conversation"`);
    }
    clickBehavior = raw.clickBehavior;
  }
  let tags: string[] | undefined;
  if (raw.tags !== undefined) {
    tags = assertStringArray(
      raw.tags,
      `${context}.tags`,
      (item, itemCtx) => {
        if (typeof item !== 'string') {
          throw new ConfigError('CONFIG_INVALID_VALUE', `${itemCtx} must be a string`);
        }
        const trimmed = item.trim();
        if (trimmed.length === 0 || trimmed.length > MAX_TAG_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
          throw new ConfigError('CONFIG_INVALID_VALUE', `${itemCtx} is invalid`);
        }
        return trimmed;
      },
      0,
      MAX_TAGS,
    );
  }
  let conversation: CallerDefaultsConversation | undefined;
  if (raw.conversation !== undefined) {
    if (!isPlainObject(raw.conversation)) {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.conversation must be an object`);
    }
    assertAllowedKeys(
      raw.conversation,
      new Set(['project', 'provider', 'modeId', 'thinkingOptionId']),
      `${context}.conversation`,
    );
    conversation = {
      ...(raw.conversation.project !== undefined
        ? { project: assertOptionId(raw.conversation.project, `${context}.conversation.project`) }
        : {}),
      ...(raw.conversation.provider !== undefined
        ? { provider: assertProvider(raw.conversation.provider, `${context}.conversation.provider`) }
        : {}),
      ...(raw.conversation.modeId !== undefined
        ? { modeId: assertOptionId(raw.conversation.modeId, `${context}.conversation.modeId`) }
        : {}),
      ...(raw.conversation.thinkingOptionId !== undefined
        ? { thinkingOptionId: assertOptionId(raw.conversation.thinkingOptionId, `${context}.conversation.thinkingOptionId`) }
        : {}),
    };
  }
  let prompt: string | undefined;
  if (raw.prompt !== undefined) {
    if (typeof raw.prompt !== 'string') {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.prompt must be a string`);
    }
    const trimmed = raw.prompt.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_PROMPT_LENGTH || PROMPT_CONTROL_CHAR_RE.test(trimmed)) {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${context}.prompt is invalid`);
    }
    prompt = trimmed;
  }

  return {
    ...(raw.source !== undefined ? { source: assertSource(raw.source, `${context}.source`) } : {}),
    ...(severity !== undefined ? { severity } : {}),
    ...(raw.sensitive !== undefined ? { sensitive: raw.sensitive } : {}),
    ...(raw.silent !== undefined ? { silent: raw.silent } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(clickBehavior !== undefined ? { clickBehavior } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

function parseCallerFile(raw: unknown, callerId: string): CallerConfig {
  const ctx = `callers/${callerId}.json`;
  if (!isPlainObject(raw)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${ctx} must be a JSON object`);
  }
  if (raw.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw new ConfigError(
      'CONFIG_INVALID_VERSION',
      `${ctx} requires schemaVersion ${CURRENT_SCHEMA_VERSION}`,
    );
  }
  assertAllowedKeys(
    raw,
    new Set(['schemaVersion', 'enabled', 'keys', 'policy', 'defaults', 'mapping']),
    ctx,
  );
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new ConfigError('CONFIG_INVALID_VALUE', `${ctx}.enabled must be a boolean`);
  }
  if (!Array.isArray(raw.keys) || raw.keys.length > MAX_KEYS_PER_CALLER) {
    throw new ConfigError(
      'CONFIG_INVALID_VALUE',
      `${ctx}.keys must be an array of at most ${MAX_KEYS_PER_CALLER} keys`,
    );
  }
  const keys = raw.keys.map((k, idx) => parseCallerKey(k, `${ctx}.keys[${idx}]`));
  const policy = parseCallerPolicy(raw.policy, `${ctx}.policy`);
  const defaults = parseCallerDefaults(raw.defaults, `${ctx}.defaults`);

  let mapping: Record<string, unknown> | undefined;
  if (raw.mapping !== undefined) {
    if (!isPlainObject(raw.mapping)) {
      throw new ConfigError('CONFIG_INVALID_VALUE', `${ctx}.mapping must be an object`);
    }
    if (policy?.conversation?.allowPrompt === true) {
      throw new ConfigError(
        'CONFIG_INVALID_VALUE',
        `${ctx} cannot combine mapping with policy.conversation.allowPrompt`,
      );
    }
    mapping = raw.mapping;
  }

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    enabled: raw.enabled ?? true,
    keys,
    ...(policy !== undefined ? { policy } : {}),
    ...(defaults !== undefined ? { defaults } : {}),
    ...(mapping !== undefined ? { mapping } : {}),
  };
}

export function isKeyUsable(key: CallerKeyConfig, nowMs: number = Date.now()): boolean {
  if (key.revokedAt !== undefined && Date.parse(key.revokedAt) <= nowMs) {
    return false;
  }
  if (key.expiresAt !== undefined && Date.parse(key.expiresAt) <= nowMs) {
    return false;
  }
  return true;
}

export function countUsableSubmissionKeys(config: NotifyConfig, nowMs: number = Date.now()): number {
  let count = 0;
  for (const caller of Object.values(config.callers)) {
    if (!caller.enabled) continue;
    for (const key of caller.keys) {
      if (isKeyUsable(key, nowMs)) {
        count += 1;
      }
    }
  }
  return count;
}

export function hasUsableSubmissionCredentials(config: NotifyConfig, nowMs: number = Date.now()): boolean {
  return countUsableSubmissionKeys(config, nowMs) > 0;
}

export function loadConfig(stateDir: string, options: { readonly nowMs?: number } = {}): LoadedConfigResult {
  assertSecureDirectory(stateDir, 'state');

  const rawGlobal = readSecureJsonFile(path.join(stateDir, 'config.json'), 'config.json');
  if (!isPlainObject(rawGlobal)) {
    throw new ConfigError('CONFIG_INVALID_VALUE', 'config.json must be a JSON object');
  }
  if (rawGlobal.schemaVersion !== CURRENT_SCHEMA_VERSION) {
    throw new ConfigError(
      'CONFIG_INVALID_VERSION',
      `config.json requires schemaVersion ${CURRENT_SCHEMA_VERSION}`,
    );
  }
  assertAllowedKeys(
    rawGlobal,
    new Set(['schemaVersion', 'listen', 'retentionDays', 'conversation', 'conversationOverrides']),
    'config.json',
  );

  const listen = parseListenConfig(rawGlobal.listen);
  let retentionDays = DEFAULT_RETENTION_DAYS;
  if (rawGlobal.retentionDays !== undefined) {
    if (
      typeof rawGlobal.retentionDays !== 'number' ||
      !Number.isInteger(rawGlobal.retentionDays) ||
      rawGlobal.retentionDays < MIN_RETENTION_DAYS ||
      rawGlobal.retentionDays > MAX_RETENTION_DAYS
    ) {
      throw new ConfigError(
        'CONFIG_INVALID_VALUE',
        `config.retentionDays must be an integer ${MIN_RETENTION_DAYS}..${MAX_RETENTION_DAYS}`,
      );
    }
    retentionDays = rawGlobal.retentionDays;
  }

  const conversation = parseGlobalConversation(rawGlobal.conversation);
  const conversationOverrides = parseConversationOverrides(rawGlobal.conversationOverrides);

  const callers: Record<string, CallerConfig> = Object.create(null) as Record<string, CallerConfig>;
  const callersDir = path.join(stateDir, 'callers');
  const seenKeyIds = new Set<string>();
  const seenTokenHashes = new Set<string>();

  if (existsSync(callersDir)) {
    assertSecureDirectory(callersDir, 'callers');
    const entries = readdirSync(callersDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const jsonEntries = entries.filter((entry) => entry.name.endsWith('.json'));
    if (jsonEntries.length > MAX_CALLERS) {
      throw new ConfigError(
        'CONFIG_TOO_MANY_CALLERS',
        `Found ${jsonEntries.length} caller configs, exceeding maximum of ${MAX_CALLERS}`,
      );
    }

    for (const entry of jsonEntries) {
      if (entry.isSymbolicLink()) {
        throw new ConfigError(
          'CONFIG_SYMLINK_REJECTED',
          `callers/${entry.name} must not be a symlink`,
        );
      }
      const callerId = entry.name.slice(0, -'.json'.length);
      if (!CALLER_ID_RE.test(callerId) || RESERVED_NAMES.has(callerId)) {
        throw new ConfigError('CONFIG_INVALID_VALUE', `Invalid caller ID filename: ${entry.name}`);
      }
      const rawCaller = readSecureJsonFile(path.join(callersDir, entry.name), `callers/${entry.name}`);
      const caller = parseCallerFile(rawCaller, callerId);

      for (const key of caller.keys) {
        if (seenKeyIds.has(key.id)) {
          throw new ConfigError('CONFIG_DUPLICATE_KEY_ID', `Duplicate key id "${key.id}" across callers`);
        }
        seenKeyIds.add(key.id);
        if (seenTokenHashes.has(key.tokenHash)) {
          throw new ConfigError('CONFIG_DUPLICATE_TOKEN_HASH', 'Duplicate tokenHash across callers');
        }
        seenTokenHashes.add(key.tokenHash);
      }

      callers[callerId] = caller;
    }
  }

  const config: NotifyConfig = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    listen,
    retentionDays,
    ...(conversation !== undefined ? { conversation } : {}),
    ...(conversationOverrides !== undefined ? { conversationOverrides } : {}),
    callers,
  };

  const usableKeyCount = countUsableSubmissionKeys(config, options.nowMs);
  return {
    config,
    shouldListen: usableKeyCount > 0,
    usableKeyCount,
    callerCount: Object.keys(callers).length,
  };
}
