import { randomUUID } from 'node:crypto';
import type { AuthenticatedCaller } from '../auth/types.ts';
import { AttachmentValidationError } from '../attachments/types.ts';
import { MAX_PROMPT_LENGTH, MAX_TAG_LENGTH, MAX_TAGS } from '../config/loader.ts';
import {
  SEVERITY_VALUES,
  type CallerDefaultsConversation,
  type ClickBehavior,
  type Severity,
} from '../config/types.ts';
import {
  EventValidationError,
  type CanonicalEvent,
  type StandardWireEvent,
  type WireAttachment,
  type WireConversationOverride,
} from './types.ts';

export const MAX_TITLE_LENGTH = 160;
export const MAX_BODY_LENGTH = 32_768;
export const MAX_EVENT_KEY_LENGTH = 128;
export const MAX_SOURCE_LENGTH = 128;
export const MAX_ATTACHMENTS = 2;
export const MAX_ATTACHMENT_FILENAME_LENGTH = 128;
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENT_BASE64_LENGTH = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;

const STANDARD_WIRE_FIELDS = new Set([
  'title',
  'body',
  'source',
  'severity',
  'timestamp',
  'eventKey',
  'sensitive',
  'silent',
  'tags',
  'clickBehavior',
  'conversation',
  'prompt',
  'attachments',
]);

const FORGED_IDENTITY_FIELDS = new Set([
  'callerId',
  'ownerId',
  'caller',
  'keyId',
]);

const CONVERSATION_FIELDS = new Set([
  'project',
  'provider',
  'modeId',
  'thinkingOptionId',
]);

const ATTACHMENT_FIELDS = new Set([
  'filename',
  'mimeType',
  'contentBase64',
]);

const RESERVED_NAMES = new Set(['.', '..', '__proto__', 'constructor', 'prototype']);
const SEVERITY_SET = new Set<string>(SEVERITY_VALUES);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
// Allows horizontal tab (\t), line feed (\n), and carriage return (\r) in body/prompt text.
const MULTILINE_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const OPTION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const PROVIDER_RE = /^[^/\s]+\/[^\s]+$/;
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,62}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/;
const ATTACHMENT_FILENAME_DISALLOWED_RE = /[/\\\u0000-\u001f\u007f]/u;
const ISO_DATETIME_OFFSET_RE =
  /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2}):(?<second>\d{2})(?:\.\d{1,9})?(?:Z|[+-](?<offsetHour>\d{2}):(?<offsetMinute>\d{2}))$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedFields(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORGED_IDENTITY_FIELDS.has(key)) {
      throw new EventValidationError(`Forbidden identity field "${key}" in ${context}`);
    }
    if (!allowed.has(key)) {
      throw new EventValidationError(`Unknown field "${key}" in ${context}`);
    }
  }
}

function parseSingleLineString(
  raw: unknown,
  field: string,
  minLength: number,
  maxLength: number,
): string {
  if (typeof raw !== 'string') {
    throw new EventValidationError(`${field} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength || CONTROL_CHAR_RE.test(trimmed)) {
    throw new EventValidationError(
      `${field} must be ${minLength}..${maxLength} characters without control characters`,
    );
  }
  return trimmed;
}

function parseMultilineString(
  raw: unknown,
  field: string,
  minLength: number,
  maxLength: number,
): string {
  if (typeof raw !== 'string') {
    throw new EventValidationError(`${field} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength || MULTILINE_CONTROL_CHAR_RE.test(trimmed)) {
    throw new EventValidationError(
      `${field} must be ${minLength}..${maxLength} characters without disallowed control characters`,
    );
  }
  return trimmed;
}

function parseIsoTimestampWithOffset(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new EventValidationError('timestamp must be an ISO-8601 string with timezone offset');
  }
  const match = ISO_DATETIME_OFFSET_RE.exec(raw);
  if (!match || !match.groups) {
    throw new EventValidationError('timestamp must be an ISO-8601 datetime with explicit timezone offset');
  }

  const year = Number(match.groups.year);
  const month = Number(match.groups.month);
  const day = Number(match.groups.day);
  const hour = Number(match.groups.hour);
  const minute = Number(match.groups.minute);
  const second = Number(match.groups.second);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new EventValidationError('timestamp contains out-of-range calendar or time fields');
  }

  const utcDate = new Date(Date.UTC(year, month - 1, day));
  if (
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day
  ) {
    throw new EventValidationError('timestamp contains an invalid calendar date');
  }

  if (match.groups.offsetHour !== undefined && match.groups.offsetMinute !== undefined) {
    const offsetHour = Number(match.groups.offsetHour);
    const offsetMinute = Number(match.groups.offsetMinute);
    if (offsetHour > 23 || offsetMinute > 59) {
      throw new EventValidationError('timestamp contains an invalid timezone offset');
    }
  }

  if (Number.isNaN(Date.parse(raw))) {
    throw new EventValidationError('timestamp could not be parsed');
  }

  return raw;
}

function parseOptionId(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || !OPTION_ID_RE.test(raw) || RESERVED_NAMES.has(raw)) {
    throw new EventValidationError(`${field} must be a valid option identifier`);
  }
  return raw;
}

function parseProvider(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.length > 256 || !PROVIDER_RE.test(raw) || CONTROL_CHAR_RE.test(raw)) {
    throw new EventValidationError(`${field} must be a valid provider/model identifier`);
  }
  return raw;
}

function parseConversationOverride(raw: unknown): WireConversationOverride {
  if (!isPlainObject(raw)) {
    throw new EventValidationError('conversation must be an object');
  }
  assertAllowedFields(raw, CONVERSATION_FIELDS, 'event.conversation');

  return {
    ...(raw.project !== undefined ? { project: parseOptionId(raw.project, 'conversation.project') } : {}),
    ...(raw.provider !== undefined ? { provider: parseProvider(raw.provider, 'conversation.provider') } : {}),
    ...(raw.modeId !== undefined ? { modeId: parseOptionId(raw.modeId, 'conversation.modeId') } : {}),
    ...(raw.thinkingOptionId !== undefined
      ? { thinkingOptionId: parseOptionId(raw.thinkingOptionId, 'conversation.thinkingOptionId') }
      : {}),
  };
}

function parseAttachment(raw: unknown, index: number): WireAttachment {
  const ctx = `event.attachments[${index}]`;
  if (!isPlainObject(raw)) {
    throw new EventValidationError(`${ctx} must be an object`);
  }
  assertAllowedFields(raw, ATTACHMENT_FIELDS, ctx);

  if (typeof raw.filename !== 'string') {
    throw new EventValidationError(`${ctx}.filename must be a string`);
  }
  const filename = raw.filename.trim();
  if (
    filename.length === 0 ||
    filename.length > MAX_ATTACHMENT_FILENAME_LENGTH ||
    ATTACHMENT_FILENAME_DISALLOWED_RE.test(filename) ||
    RESERVED_NAMES.has(filename)
  ) {
    throw new EventValidationError(`${ctx}.filename is invalid`);
  }

  if (typeof raw.mimeType !== 'string') {
    throw new EventValidationError(`${ctx}.mimeType must be a string`);
  }
  const mimeType = raw.mimeType.trim().toLowerCase();
  if (!MIME_TYPE_RE.test(mimeType)) {
    throw new EventValidationError(`${ctx}.mimeType must be a valid MIME type`);
  }

  if (typeof raw.contentBase64 !== 'string') {
    throw new EventValidationError(`${ctx}.contentBase64 must be a string`);
  }
  if (raw.contentBase64.length === 0 || CONTROL_CHAR_RE.test(raw.contentBase64)) {
    throw new EventValidationError(
      `${ctx}.contentBase64 must be a non-empty base64 string without control characters`,
    );
  }
  if (raw.contentBase64.length > MAX_ATTACHMENT_BASE64_LENGTH) {
    throw new AttachmentValidationError(
      'attachment_too_large',
      `${ctx}.contentBase64 exceeds maximum allowed attachment size`,
      413,
    );
  }

  return {
    filename,
    mimeType,
    contentBase64: raw.contentBase64,
  };
}

function parseTags(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length > MAX_TAGS) {
    throw new EventValidationError(`tags must be an array of at most ${MAX_TAGS} items`);
  }
  return raw.map((item, idx) => parseSingleLineString(item, `tags[${idx}]`, 1, MAX_TAG_LENGTH));
}

export function validateStandardWireEvent(raw: unknown): StandardWireEvent {
  if (!isPlainObject(raw)) {
    throw new EventValidationError('Event payload must be a JSON object');
  }
  assertAllowedFields(raw, STANDARD_WIRE_FIELDS, 'event');

  const title = parseSingleLineString(raw.title, 'title', 1, MAX_TITLE_LENGTH);
  const body = parseMultilineString(raw.body, 'body', 1, MAX_BODY_LENGTH);

  const source = raw.source !== undefined ? parseSingleLineString(raw.source, 'source', 1, MAX_SOURCE_LENGTH) : undefined;
  const eventKey =
    raw.eventKey !== undefined ? parseSingleLineString(raw.eventKey, 'eventKey', 1, MAX_EVENT_KEY_LENGTH) : undefined;
  const timestamp = raw.timestamp !== undefined ? parseIsoTimestampWithOffset(raw.timestamp) : undefined;

  let severity: Severity | undefined;
  if (raw.severity !== undefined) {
    if (typeof raw.severity !== 'string' || !SEVERITY_SET.has(raw.severity)) {
      throw new EventValidationError('severity must be one of info, warning, error, critical');
    }
    severity = raw.severity as Severity;
  }

  if (raw.sensitive !== undefined && typeof raw.sensitive !== 'boolean') {
    throw new EventValidationError('sensitive must be a boolean');
  }
  if (raw.silent !== undefined && typeof raw.silent !== 'boolean') {
    throw new EventValidationError('silent must be a boolean');
  }

  const tags = raw.tags !== undefined ? parseTags(raw.tags) : undefined;

  let clickBehavior: ClickBehavior | undefined;
  if (raw.clickBehavior !== undefined) {
    if (raw.clickBehavior !== 'details' && raw.clickBehavior !== 'conversation') {
      throw new EventValidationError('clickBehavior must be "details" or "conversation"');
    }
    clickBehavior = raw.clickBehavior;
  }

  const conversation = raw.conversation !== undefined ? parseConversationOverride(raw.conversation) : undefined;
  const prompt = raw.prompt !== undefined ? parseMultilineString(raw.prompt, 'prompt', 1, MAX_PROMPT_LENGTH) : undefined;

  let attachments: readonly WireAttachment[] | undefined;
  if (raw.attachments !== undefined) {
    if (!Array.isArray(raw.attachments) || raw.attachments.length > MAX_ATTACHMENTS) {
      throw new EventValidationError(`attachments must be an array of at most ${MAX_ATTACHMENTS} items`);
    }
    attachments = raw.attachments.map((item, idx) => parseAttachment(item, idx));
  }

  return {
    title,
    body,
    ...(source !== undefined ? { source } : {}),
    ...(severity !== undefined ? { severity } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(eventKey !== undefined ? { eventKey } : {}),
    ...(raw.sensitive !== undefined ? { sensitive: raw.sensitive } : {}),
    ...(raw.silent !== undefined ? { silent: raw.silent } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(clickBehavior !== undefined ? { clickBehavior } : {}),
    ...(conversation !== undefined ? { conversation } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    ...(attachments !== undefined ? { attachments } : {}),
  };
}

function mergeTags(
  defaultTags: readonly string[] | undefined,
  wireTags: readonly string[] | undefined,
): readonly string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const list of [defaultTags, wireTags]) {
    if (!list) continue;
    for (const raw of list) {
      const normalized = raw.trim();
      if (normalized.length === 0) continue;
      if (!seen.has(normalized)) {
        seen.add(normalized);
        merged.push(normalized);
      }
    }
  }
  if (merged.length > MAX_TAGS) {
    throw new EventValidationError(`Merged tags exceed maximum of ${MAX_TAGS} items`);
  }
  return merged;
}

function mergeConversationOverrides(
  defaultsConv: CallerDefaultsConversation | undefined,
  requestConv: WireConversationOverride | undefined,
): WireConversationOverride | undefined {
  if (!defaultsConv && !requestConv) {
    return undefined;
  }
  const project = requestConv?.project ?? defaultsConv?.project;
  const provider = requestConv?.provider ?? defaultsConv?.provider;
  // Clear default mode/thinking options when the request switches to a different provider.
  const providerChanged = Boolean(
    requestConv?.provider !== undefined &&
      defaultsConv?.provider !== undefined &&
      requestConv.provider !== defaultsConv.provider,
  );
  const modeId = requestConv?.modeId ?? (providerChanged ? undefined : defaultsConv?.modeId);
  const thinkingOptionId =
    requestConv?.thinkingOptionId ?? (providerChanged ? undefined : defaultsConv?.thinkingOptionId);

  if (
    requestConv === undefined &&
    project === undefined &&
    provider === undefined &&
    modeId === undefined &&
    thinkingOptionId === undefined
  ) {
    return undefined;
  }

  return {
    ...(project !== undefined ? { project } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
  };
}

export function applyCallerDefaults(
  wireEvent: StandardWireEvent,
  caller: AuthenticatedCaller,
  nowMs: number = Date.now(),
): CanonicalEvent {
  if (!Number.isFinite(nowMs)) {
    throw new EventValidationError('nowMs must be a finite timestamp');
  }

  const defaults = caller.defaults;
  const explicitEventKey = wireEvent.eventKey !== undefined;
  const eventKey = wireEvent.eventKey ?? randomUUID();
  const source = wireEvent.source ?? defaults?.source ?? caller.callerId;
  const severity: Severity = wireEvent.severity ?? defaults?.severity ?? 'info';
  const timestamp = wireEvent.timestamp ?? new Date(nowMs).toISOString();
  const requestedSensitive = wireEvent.sensitive ?? defaults?.sensitive ?? false;
  // Monotonic upgrade: caller policy can enforce sensitive=true but never downgrade true->false.
  const sensitive = caller.policy.requireSensitive || requestedSensitive;
  const silent = wireEvent.silent ?? defaults?.silent ?? false;
  const tags = mergeTags(defaults?.tags, wireEvent.tags);
  const clickBehavior: ClickBehavior = wireEvent.clickBehavior ?? defaults?.clickBehavior ?? 'details';

  const customPrompt = wireEvent.prompt !== undefined;
  const prompt = customPrompt
    ? wireEvent.prompt
    : clickBehavior === 'conversation'
      ? defaults?.prompt
      : undefined;

  const conversation =
    clickBehavior === 'conversation'
      ? mergeConversationOverrides(defaults?.conversation, wireEvent.conversation)
      : wireEvent.conversation;

  const attachments = wireEvent.attachments ?? [];

  return {
    callerId: caller.callerId,
    keyId: caller.keyId,
    ownerId: caller.ownerId,
    eventKey,
    explicitEventKey,
    source,
    title: wireEvent.title,
    body: wireEvent.body,
    severity,
    timestamp,
    sensitive,
    silent,
    tags,
    clickBehavior,
    ...(conversation !== undefined ? { conversation } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
    customPrompt,
    attachments,
  };
}
