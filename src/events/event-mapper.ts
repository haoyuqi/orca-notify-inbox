import { MAX_TAG_LENGTH, MAX_TAGS } from '../config/loader.ts';
import { SEVERITY_VALUES, type NotifyConfig, type Severity } from '../config/types.ts';
import type { AuthenticatedCaller } from '../auth/types.ts';
import { authorizeEvent } from './authorization.ts';
import {
  MAX_BODY_LENGTH,
  MAX_EVENT_KEY_LENGTH,
  MAX_SOURCE_LENGTH,
  MAX_TITLE_LENGTH,
  applyCallerDefaults,
  validateStandardWireEvent,
} from './event-input.ts';
import type { AuthorizeEventResult, StandardWireEvent } from './types.ts';

export const MAX_MAPPING_PATH_LENGTH = 256;
export const MAX_MAPPING_PATH_SEGMENTS = 8;
export const MAX_MAPPING_TRAVERSAL_OPS = 16;
export const MAX_MAPPING_ARRAY_INDEX = 99;
export const MAX_MAPPING_FALLBACK_PATHS = 8;
export const MAX_MAPPING_TEMPLATE_LENGTH = 4_096;
export const MAX_MAPPING_TEMPLATE_REFS = 32;
export const MAX_MAPPING_TOTAL_PATH_REFS = 128;
export const MAX_MAPPING_VALUE_MAP_ENTRIES = 64;
export const MAX_MAPPING_VALUE_MAP_KEY_LENGTH = 128;
export const MAX_MAPPING_TAG_RULES = MAX_TAGS;
export const MAX_MAPPING_TAG_KEYS = 16;

const ALLOWED_MAPPING_FIELDS = new Set([
  'title',
  'body',
  'source',
  'severity',
  'timestamp',
  'eventKey',
  'sensitive',
  'silent',
  'tags',
]);

const FORBIDDEN_MAPPING_FIELDS = new Set([
  'conversation',
  'prompt',
  'attachments',
  'clickBehavior',
  'callerId',
  'ownerId',
  'caller',
  'keyId',
]);

const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const SEVERITY_SET = new Set<string>(SEVERITY_VALUES);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;
const MULTILINE_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const WHITESPACE_RE = /\s/u;
const INTEGER_SEGMENT_RE = /^-?\d+$/;
const NON_NEGATIVE_CANONICAL_INT_RE = /^(?:0|[1-9]\d*)$/;
const PROPERTY_WITH_BRACKETS_RE = /^([A-Za-z0-9_-]{1,64})((?:\[[^\]]*\])*)$/;

export type MappingPathOp =
  | { readonly kind: 'property'; readonly name: string }
  | { readonly kind: 'index'; readonly index: number }
  | { readonly kind: 'indexOrProperty'; readonly index: number; readonly name: string };

export type CompiledMappingPath = readonly MappingPathOp[];

type CompiledTemplatePart =
  | { readonly kind: 'literal'; readonly text: string }
  | { readonly kind: 'ref'; readonly path: CompiledMappingPath };

type CompiledTextRule =
  | {
      readonly kind: 'paths';
      readonly paths: readonly CompiledMappingPath[];
      readonly truncate: boolean;
      readonly maxLength: number;
    }
  | {
      readonly kind: 'template';
      readonly parts: readonly CompiledTemplatePart[];
      readonly truncate: boolean;
      readonly maxLength: number;
    };

interface CompiledValueMapRule<T> {
  readonly paths: readonly CompiledMappingPath[];
  readonly valueMap?: ReadonlyMap<string, T>;
  readonly defaultValue?: T;
}

type CompiledTagRule =
  | { readonly kind: 'static'; readonly value: string }
  | { readonly kind: 'path'; readonly paths: readonly CompiledMappingPath[] }
  | {
      readonly kind: 'key-value';
      readonly paths: readonly CompiledMappingPath[];
      readonly keys: readonly string[];
      readonly separator: '=' | ':';
    }
  | {
      readonly kind: 'single-key-value';
      readonly paths: readonly CompiledMappingPath[];
      readonly key: string;
      readonly separator: '=' | ':';
    };

export interface CompiledCallerMapping {
  readonly title: CompiledTextRule;
  readonly body: CompiledTextRule;
  readonly eventKey?: CompiledTextRule;
  readonly source?: CompiledValueMapRule<string>;
  readonly severity?: CompiledValueMapRule<Severity>;
  readonly timestamp?: readonly CompiledMappingPath[];
  readonly sensitive?: CompiledValueMapRule<boolean>;
  readonly silent?: CompiledValueMapRule<boolean>;
  readonly tags?: readonly CompiledTagRule[];
}

export class MappingCompileError extends Error {
  readonly path: string;
  readonly code = 'invalid_mapping_config' as const;

  constructor(path: string, message: string) {
    super(message);
    this.name = 'MappingCompileError';
    this.path = path;
  }
}

export class MappingInputError extends Error {
  readonly status = 400 as const;
  readonly code = 'invalid_mapping_input' as const;

  constructor(message: string) {
    super(message);
    this.name = 'MappingInputError';
  }
}

interface CompileBudget {
  refs: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  errorPath: string,
): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_SEGMENTS.has(key)) {
      throw new MappingCompileError(`${errorPath}.${key}`, `Forbidden key "${key}"`);
    }
    if (!allowed.has(key)) {
      throw new MappingCompileError(`${errorPath}.${key}`, `Unknown field "${key}"`);
    }
  }
}

function parseTagSeparator(raw: unknown, errorPath: string): '=' | ':' {
  if (raw === undefined) {
    return '=';
  }
  if (raw === '=' || raw === ':') {
    return raw;
  }
  throw new MappingCompileError(errorPath, 'Tag separator must be "=" or ":"');
}

function parseNonEmptyTagIdentifier(raw: unknown, errorPath: string): string {
  if (typeof raw !== 'string') {
    throw new MappingCompileError(errorPath, 'Tag key must be a string');
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_TAG_LENGTH ||
    CONTROL_CHAR_RE.test(trimmed) ||
    FORBIDDEN_SEGMENTS.has(trimmed)
  ) {
    throw new MappingCompileError(errorPath, 'Invalid tag key');
  }
  return trimmed;
}

export function compileMappingPath(rawPath: unknown, errorPath: string): CompiledMappingPath {
  if (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath.length > MAX_MAPPING_PATH_LENGTH ||
    WHITESPACE_RE.test(rawPath) ||
    CONTROL_CHAR_RE.test(rawPath)
  ) {
    throw new MappingCompileError(errorPath, 'Invalid mapping path');
  }

  const segments = rawPath.split('.');
  if (segments.length > MAX_MAPPING_PATH_SEGMENTS) {
    throw new MappingCompileError(
      errorPath,
      `Mapping path exceeds maximum depth of ${MAX_MAPPING_PATH_SEGMENTS} segments`,
    );
  }

  const ops: MappingPathOp[] = [];
  for (const segment of segments) {
    if (segment.length === 0) {
      throw new MappingCompileError(errorPath, 'Mapping path contains an empty segment');
    }

    if (INTEGER_SEGMENT_RE.test(segment)) {
      if (segment.startsWith('-')) {
        throw new MappingCompileError(errorPath, 'Negative array index is not allowed in mapping path');
      }
      if (!NON_NEGATIVE_CANONICAL_INT_RE.test(segment)) {
        throw new MappingCompileError(errorPath, 'Invalid numeric segment in mapping path');
      }
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index > MAX_MAPPING_ARRAY_INDEX) {
        throw new MappingCompileError(
          errorPath,
          `Array index must be between 0 and ${MAX_MAPPING_ARRAY_INDEX}`,
        );
      }
      ops.push({ kind: 'indexOrProperty', index, name: segment });
      if (ops.length > MAX_MAPPING_TRAVERSAL_OPS) {
        throw new MappingCompileError(errorPath, 'Mapping path exceeds maximum traversal operations');
      }
      continue;
    }

    const match = PROPERTY_WITH_BRACKETS_RE.exec(segment);
    if (!match || !match[1]) {
      throw new MappingCompileError(errorPath, 'Invalid mapping path segment');
    }

    const propertyName = match[1];
    if (FORBIDDEN_SEGMENTS.has(propertyName)) {
      throw new MappingCompileError(errorPath, `Forbidden mapping path segment "${propertyName}"`);
    }
    ops.push({ kind: 'property', name: propertyName });

    const brackets = match[2];
    if (brackets && brackets.length > 0) {
      let pos = 0;
      while (pos < brackets.length) {
        const closeIdx = brackets.indexOf(']', pos + 1);
        if (brackets[pos] !== '[' || closeIdx === -1) {
          throw new MappingCompileError(errorPath, 'Invalid bracket expression in mapping path');
        }
        const rawIndex = brackets.slice(pos + 1, closeIdx);
        if (rawIndex.startsWith('-')) {
          throw new MappingCompileError(errorPath, 'Negative array index is not allowed in mapping path');
        }
        if (!NON_NEGATIVE_CANONICAL_INT_RE.test(rawIndex)) {
          throw new MappingCompileError(errorPath, 'Invalid array index in mapping path');
        }
        const index = Number(rawIndex);
        if (!Number.isInteger(index) || index < 0 || index > MAX_MAPPING_ARRAY_INDEX) {
          throw new MappingCompileError(
            errorPath,
            `Array index must be between 0 and ${MAX_MAPPING_ARRAY_INDEX}`,
          );
        }
        ops.push({ kind: 'index', index });
        pos = closeIdx + 1;
      }
    }

    if (ops.length > MAX_MAPPING_TRAVERSAL_OPS) {
      throw new MappingCompileError(errorPath, 'Mapping path exceeds maximum traversal operations');
    }
  }

  return ops;
}

function addCandidateStrings(
  raw: unknown,
  errorPath: string,
  requireArray: boolean,
  out: unknown[],
): void {
  if (requireArray) {
    if (!Array.isArray(raw)) {
      throw new MappingCompileError(errorPath, 'paths must be a non-empty array of path strings');
    }
    if (raw.length === 0 || raw.length > MAX_MAPPING_FALLBACK_PATHS) {
      throw new MappingCompileError(
        errorPath,
        `paths must contain 1..${MAX_MAPPING_FALLBACK_PATHS} items`,
      );
    }
    out.push(...raw);
    return;
  }

  if (typeof raw === 'string') {
    out.push(raw);
    return;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.length > MAX_MAPPING_FALLBACK_PATHS) {
      throw new MappingCompileError(
        errorPath,
        `Path list must contain 1..${MAX_MAPPING_FALLBACK_PATHS} items`,
      );
    }
    out.push(...raw);
    return;
  }
  throw new MappingCompileError(errorPath, 'Expected a path string or array of path strings');
}

function compileCandidatePathsFromRule(
  rule: Record<string, unknown>,
  errorPath: string,
  budget: CompileBudget,
): readonly CompiledMappingPath[] {
  const hasPath = rule.path !== undefined;
  const hasPaths = rule.paths !== undefined;
  if (hasPath && hasPaths) {
    throw new MappingCompileError(errorPath, 'Rule cannot specify both "path" and "paths"');
  }
  if (!hasPath && !hasPaths) {
    throw new MappingCompileError(errorPath, 'Rule must specify "path" or "paths"');
  }

  const rawCandidates: unknown[] = [];
  if (hasPath) {
    addCandidateStrings(rule.path, `${errorPath}.path`, false, rawCandidates);
  }
  if (hasPaths) {
    addCandidateStrings(rule.paths, `${errorPath}.paths`, true, rawCandidates);
  }
  if (rule.fallback !== undefined) {
    addCandidateStrings(rule.fallback, `${errorPath}.fallback`, false, rawCandidates);
  }

  if (rawCandidates.length === 0 || rawCandidates.length > MAX_MAPPING_FALLBACK_PATHS) {
    throw new MappingCompileError(
      errorPath,
      `Candidate paths must contain 1..${MAX_MAPPING_FALLBACK_PATHS} entries`,
    );
  }

  const compiled: CompiledMappingPath[] = [];
  for (const candidate of rawCandidates) {
    budget.refs += 1;
    if (budget.refs > MAX_MAPPING_TOTAL_PATH_REFS) {
      throw new MappingCompileError(
        errorPath,
        `Mapping exceeds maximum of ${MAX_MAPPING_TOTAL_PATH_REFS} total path references`,
      );
    }
    compiled.push(compileMappingPath(candidate, errorPath));
  }
  return compiled;
}

function compileTemplate(
  rawTemplate: unknown,
  errorPath: string,
  budget: CompileBudget,
): readonly CompiledTemplatePart[] {
  if (
    typeof rawTemplate !== 'string' ||
    rawTemplate.length === 0 ||
    rawTemplate.length > MAX_MAPPING_TEMPLATE_LENGTH ||
    MULTILINE_CONTROL_CHAR_RE.test(rawTemplate)
  ) {
    throw new MappingCompileError(
      errorPath,
      `template must be a non-empty string of at most ${MAX_MAPPING_TEMPLATE_LENGTH} characters`,
    );
  }

  const parts: CompiledTemplatePart[] = [];
  let refCount = 0;
  let cursor = 0;

  while (cursor < rawTemplate.length) {
    const open = rawTemplate.indexOf('{{', cursor);
    if (open === -1) {
      const tail = rawTemplate.slice(cursor);
      if (tail.includes('}}')) {
        throw new MappingCompileError(errorPath, 'Unmatched closing "}}" in template');
      }
      if (tail.length > 0) {
        parts.push({ kind: 'literal', text: tail });
      }
      break;
    }

    const prefix = rawTemplate.slice(cursor, open);
    if (prefix.includes('}}')) {
      throw new MappingCompileError(errorPath, 'Unmatched closing "}}" in template');
    }
    if (prefix.length > 0) {
      parts.push({ kind: 'literal', text: prefix });
    }

    const close = rawTemplate.indexOf('}}', open + 2);
    if (close === -1) {
      throw new MappingCompileError(errorPath, 'Unclosed "{{" placeholder in template');
    }

    const inner = rawTemplate.slice(open + 2, close);
    if (inner.includes('{{')) {
      throw new MappingCompileError(errorPath, 'Nested "{{" placeholder is not allowed in template');
    }

    refCount += 1;
    budget.refs += 1;
    if (refCount > MAX_MAPPING_TEMPLATE_REFS) {
      throw new MappingCompileError(
        errorPath,
        `Template exceeds maximum of ${MAX_MAPPING_TEMPLATE_REFS} placeholders`,
      );
    }
    if (budget.refs > MAX_MAPPING_TOTAL_PATH_REFS) {
      throw new MappingCompileError(
        errorPath,
        `Mapping exceeds maximum of ${MAX_MAPPING_TOTAL_PATH_REFS} total path references`,
      );
    }

    parts.push({
      kind: 'ref',
      path: compileMappingPath(inner.trim(), errorPath),
    });
    cursor = close + 2;
  }

  return parts;
}

function compileTextRule(
  rawRule: unknown,
  errorPath: string,
  allowTruncate: boolean,
  fieldMaxLength: number,
  budget: CompileBudget,
): CompiledTextRule {
  if (!isPlainObject(rawRule)) {
    throw new MappingCompileError(errorPath, 'Text mapping rule must be an object');
  }

  const allowedKeys = allowTruncate
    ? new Set(['path', 'paths', 'fallback', 'template', 'truncate', 'maxLength'])
    : new Set(['path', 'paths', 'fallback', 'template']);

  if (!allowTruncate && (rawRule.truncate !== undefined || rawRule.maxLength !== undefined)) {
    throw new MappingCompileError(
      errorPath,
      'Truncation (truncate/maxLength) is only supported on title and body',
    );
  }

  assertAllowedKeys(rawRule, allowedKeys, errorPath);

  let truncate = false;
  let maxLength = fieldMaxLength;
  if (allowTruncate) {
    if (rawRule.truncate !== undefined && typeof rawRule.truncate !== 'boolean') {
      throw new MappingCompileError(`${errorPath}.truncate`, 'truncate must be a boolean');
    }
    if (rawRule.maxLength !== undefined) {
      if (
        typeof rawRule.maxLength !== 'number' ||
        !Number.isInteger(rawRule.maxLength) ||
        rawRule.maxLength < 1 ||
        rawRule.maxLength > fieldMaxLength
      ) {
        throw new MappingCompileError(
          `${errorPath}.maxLength`,
          `maxLength must be an integer between 1 and ${fieldMaxLength}`,
        );
      }
      if (rawRule.truncate === false) {
        throw new MappingCompileError(
          `${errorPath}.maxLength`,
          'maxLength cannot be specified when truncate is false',
        );
      }
      maxLength = rawRule.maxLength;
      truncate = true;
    } else if (rawRule.truncate === true) {
      truncate = true;
    }
  }

  const hasTemplate = rawRule.template !== undefined;
  const hasPathLike =
    rawRule.path !== undefined || rawRule.paths !== undefined || rawRule.fallback !== undefined;

  if (hasTemplate && hasPathLike) {
    throw new MappingCompileError(
      errorPath,
      'Text rule cannot combine "template" with "path", "paths", or "fallback"',
    );
  }
  if (!hasTemplate && !hasPathLike) {
    throw new MappingCompileError(errorPath, 'Text rule must specify "path", "paths", or "template"');
  }

  if (hasTemplate) {
    return {
      kind: 'template',
      parts: compileTemplate(rawRule.template, `${errorPath}.template`, budget),
      truncate,
      maxLength,
    };
  }

  return {
    kind: 'paths',
    paths: compileCandidatePathsFromRule(rawRule, errorPath, budget),
    truncate,
    maxLength,
  };
}

function compileValueMapRule<T>(
  rawRule: unknown,
  errorPath: string,
  budget: CompileBudget,
  parseMappedValue: (value: unknown, valuePath: string) => T,
): CompiledValueMapRule<T> {
  if (!isPlainObject(rawRule)) {
    throw new MappingCompileError(errorPath, 'Mapping rule must be an object');
  }
  assertAllowedKeys(rawRule, new Set(['path', 'paths', 'fallback', 'valueMap', 'default']), errorPath);

  const paths = compileCandidatePathsFromRule(rawRule, errorPath, budget);

  let valueMap: Map<string, T> | undefined;
  if (rawRule.valueMap !== undefined) {
    if (!isPlainObject(rawRule.valueMap)) {
      throw new MappingCompileError(`${errorPath}.valueMap`, 'valueMap must be an object');
    }
    const keys = Object.getOwnPropertyNames(rawRule.valueMap);
    if (keys.length === 0 || keys.length > MAX_MAPPING_VALUE_MAP_ENTRIES) {
      throw new MappingCompileError(
        `${errorPath}.valueMap`,
        `valueMap must contain 1..${MAX_MAPPING_VALUE_MAP_ENTRIES} entries`,
      );
    }
    valueMap = new Map<string, T>();
    for (const key of keys) {
      if (FORBIDDEN_SEGMENTS.has(key)) {
        throw new MappingCompileError(`${errorPath}.valueMap`, `Forbidden key "${key}" in valueMap`);
      }
      if (key.length === 0 || key.length > MAX_MAPPING_VALUE_MAP_KEY_LENGTH || CONTROL_CHAR_RE.test(key)) {
        throw new MappingCompileError(`${errorPath}.valueMap`, 'Invalid valueMap key');
      }
      valueMap.set(key, parseMappedValue(rawRule.valueMap[key], `${errorPath}.valueMap[${key}]`));
    }
  }

  const defaultValue =
    rawRule.default !== undefined
      ? parseMappedValue(rawRule.default, `${errorPath}.default`)
      : undefined;

  return {
    paths,
    ...(valueMap !== undefined ? { valueMap } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

function parseSourceValue(raw: unknown, errorPath: string): string {
  if (typeof raw !== 'string') {
    throw new MappingCompileError(errorPath, 'Mapped source value must be a string');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SOURCE_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    throw new MappingCompileError(
      errorPath,
      `Mapped source value must be 1..${MAX_SOURCE_LENGTH} characters without control characters`,
    );
  }
  return trimmed;
}

function parseSeverityValue(raw: unknown, errorPath: string): Severity {
  if (typeof raw !== 'string' || !SEVERITY_SET.has(raw)) {
    throw new MappingCompileError(
      errorPath,
      'Mapped severity value must be one of info, warning, error, critical',
    );
  }
  return raw as Severity;
}

function parseBooleanValue(raw: unknown, errorPath: string): boolean {
  if (typeof raw !== 'boolean') {
    throw new MappingCompileError(errorPath, 'Mapped boolean value must be a boolean');
  }
  return raw;
}

function compileTimestampRule(
  rawRule: unknown,
  errorPath: string,
  budget: CompileBudget,
): readonly CompiledMappingPath[] {
  if (!isPlainObject(rawRule)) {
    throw new MappingCompileError(errorPath, 'timestamp rule must be an object');
  }
  assertAllowedKeys(rawRule, new Set(['path', 'paths', 'fallback']), errorPath);
  return compileCandidatePathsFromRule(rawRule, errorPath, budget);
}

function compileTagRules(
  rawTags: unknown,
  errorPath: string,
  budget: CompileBudget,
): readonly CompiledTagRule[] {
  if (!Array.isArray(rawTags) || rawTags.length === 0 || rawTags.length > MAX_MAPPING_TAG_RULES) {
    throw new MappingCompileError(
      errorPath,
      `tags must be an array of 1..${MAX_MAPPING_TAG_RULES} rules`,
    );
  }

  return rawTags.map((rule, index) => {
    const rulePath = `${errorPath}[${index}]`;
    if (typeof rule === 'string') {
      const trimmed = rule.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_TAG_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
        throw new MappingCompileError(rulePath, 'Invalid static tag string');
      }
      return { kind: 'static', value: trimmed };
    }

    if (!isPlainObject(rule)) {
      throw new MappingCompileError(rulePath, 'Tag rule must be a string or an object');
    }

    if (rule.value !== undefined) {
      assertAllowedKeys(rule, new Set(['value']), rulePath);
      if (typeof rule.value !== 'string') {
        throw new MappingCompileError(`${rulePath}.value`, 'Static tag value must be a string');
      }
      const trimmed = rule.value.trim();
      if (trimmed.length === 0 || trimmed.length > MAX_TAG_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
        throw new MappingCompileError(`${rulePath}.value`, 'Invalid static tag string');
      }
      return { kind: 'static', value: trimmed };
    }

    if (rule.format !== undefined) {
      assertAllowedKeys(
        rule,
        new Set(['path', 'paths', 'fallback', 'format', 'keys', 'separator']),
        rulePath,
      );
      if (rule.format !== 'key-value') {
        throw new MappingCompileError(`${rulePath}.format`, 'Tag format must be "key-value"');
      }
      if (!Array.isArray(rule.keys) || rule.keys.length === 0 || rule.keys.length > MAX_MAPPING_TAG_KEYS) {
        throw new MappingCompileError(
          `${rulePath}.keys`,
          `Tag key-value rule must specify 1..${MAX_MAPPING_TAG_KEYS} keys`,
        );
      }
      const keys = rule.keys.map((key, keyIdx) =>
        parseNonEmptyTagIdentifier(key, `${rulePath}.keys[${keyIdx}]`),
      );
      const separator = parseTagSeparator(rule.separator, `${rulePath}.separator`);
      const paths = compileCandidatePathsFromRule(rule, rulePath, budget);
      return { kind: 'key-value', paths, keys, separator };
    }

    if (rule.key !== undefined) {
      assertAllowedKeys(rule, new Set(['key', 'path', 'paths', 'fallback', 'separator']), rulePath);
      const key = parseNonEmptyTagIdentifier(rule.key, `${rulePath}.key`);
      const separator = parseTagSeparator(rule.separator, `${rulePath}.separator`);
      const paths = compileCandidatePathsFromRule(rule, rulePath, budget);
      return { kind: 'single-key-value', paths, key, separator };
    }

    assertAllowedKeys(rule, new Set(['path', 'paths', 'fallback']), rulePath);
    const paths = compileCandidatePathsFromRule(rule, rulePath, budget);
    return { kind: 'path', paths };
  });
}

export function compileCallerMapping(
  rawMapping: unknown,
  basePath = 'mapping',
): CompiledCallerMapping {
  if (!isPlainObject(rawMapping)) {
    throw new MappingCompileError(basePath, 'Caller mapping must be a plain object');
  }

  for (const key of Object.getOwnPropertyNames(rawMapping)) {
    if (FORBIDDEN_SEGMENTS.has(key)) {
      throw new MappingCompileError(`${basePath}.${key}`, `Forbidden mapping key "${key}"`);
    }
    if (FORBIDDEN_MAPPING_FIELDS.has(key)) {
      throw new MappingCompileError(
        `${basePath}.${key}`,
        `Mapping field "${key}" is forbidden for declarative webhook mappings`,
      );
    }
    if (!ALLOWED_MAPPING_FIELDS.has(key)) {
      throw new MappingCompileError(`${basePath}.${key}`, `Unknown mapping field "${key}"`);
    }
  }

  if (rawMapping.title === undefined) {
    throw new MappingCompileError(`${basePath}.title`, 'Caller mapping requires a "title" rule');
  }
  if (rawMapping.body === undefined) {
    throw new MappingCompileError(`${basePath}.body`, 'Caller mapping requires a "body" rule');
  }

  const budget: CompileBudget = { refs: 0 };

  const title = compileTextRule(rawMapping.title, `${basePath}.title`, true, MAX_TITLE_LENGTH, budget);
  const body = compileTextRule(rawMapping.body, `${basePath}.body`, true, MAX_BODY_LENGTH, budget);
  const eventKey =
    rawMapping.eventKey !== undefined
      ? compileTextRule(rawMapping.eventKey, `${basePath}.eventKey`, false, MAX_EVENT_KEY_LENGTH, budget)
      : undefined;
  const source =
    rawMapping.source !== undefined
      ? compileValueMapRule(rawMapping.source, `${basePath}.source`, budget, parseSourceValue)
      : undefined;
  const severity =
    rawMapping.severity !== undefined
      ? compileValueMapRule(rawMapping.severity, `${basePath}.severity`, budget, parseSeverityValue)
      : undefined;
  const timestamp =
    rawMapping.timestamp !== undefined
      ? compileTimestampRule(rawMapping.timestamp, `${basePath}.timestamp`, budget)
      : undefined;
  const sensitive =
    rawMapping.sensitive !== undefined
      ? compileValueMapRule(rawMapping.sensitive, `${basePath}.sensitive`, budget, parseBooleanValue)
      : undefined;
  const silent =
    rawMapping.silent !== undefined
      ? compileValueMapRule(rawMapping.silent, `${basePath}.silent`, budget, parseBooleanValue)
      : undefined;
  const tags =
    rawMapping.tags !== undefined
      ? compileTagRules(rawMapping.tags, `${basePath}.tags`, budget)
      : undefined;

  return {
    title,
    body,
    ...(eventKey !== undefined ? { eventKey } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(severity !== undefined ? { severity } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(sensitive !== undefined ? { sensitive } : {}),
    ...(silent !== undefined ? { silent } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

function readPath(root: Record<string, unknown>, path: CompiledMappingPath): unknown {
  let current: unknown = root;
  for (const op of path) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (op.kind === 'property') {
      if (typeof current !== 'object' || Array.isArray(current)) {
        return undefined;
      }
      if (!Object.hasOwn(current, op.name)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[op.name];
    } else if (op.kind === 'index') {
      if (!Array.isArray(current)) {
        return undefined;
      }
      if (op.index < 0 || op.index >= current.length) {
        return undefined;
      }
      current = current[op.index];
    } else {
      if (Array.isArray(current)) {
        if (op.index < 0 || op.index >= current.length) {
          return undefined;
        }
        current = current[op.index];
      } else if (typeof current === 'object') {
        if (!Object.hasOwn(current, op.name)) {
          return undefined;
        }
        current = (current as Record<string, unknown>)[op.name];
      } else {
        return undefined;
      }
    }
  }
  return current;
}

function extractFirstPresent(
  root: Record<string, unknown>,
  paths: readonly CompiledMappingPath[],
): unknown {
  for (const path of paths) {
    const value = readPath(root, path);
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

function scalarToString(value: unknown, requireSafeInteger = false): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new MappingInputError('Mapped numeric value must be finite');
    }
    if (requireSafeInteger && (!Number.isInteger(value) || !Number.isSafeInteger(value))) {
      throw new MappingInputError('Mapped numeric identifier must be a safe integer');
    }
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  throw new MappingInputError('Mapped path must resolve to a scalar value');
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (maxUnits <= 0) {
    return '';
  }
  if (text.length <= maxUnits) {
    return text;
  }
  let cut = maxUnits;
  const lastCode = text.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return text.slice(0, cut);
}

/**
 * Truncates `text` to at most `maxLength` UTF-16 code units without splitting
 * a surrogate pair, appending an ellipsis within the limit when truncated.
 */
export function truncateUtf16Safe(
  text: string,
  maxLength: number,
  forceEllipsis = false,
): string {
  if (maxLength <= 0) {
    return '';
  }
  if (!forceEllipsis && text.length <= maxLength) {
    return text;
  }
  if (maxLength === 1) {
    return sliceUtf16Safe(text, 1);
  }
  return `${sliceUtf16Safe(text, maxLength - 1)}…`;
}

function evaluateTextRule(
  root: Record<string, unknown>,
  rule: CompiledTextRule,
  requireSafeInteger = false,
): string | undefined {
  if (rule.kind === 'paths') {
    for (const path of rule.paths) {
      const value = readPath(root, path);
      if (value === undefined || value === null) {
        continue;
      }
      const trimmed = scalarToString(value, requireSafeInteger).trim();
      if (trimmed.length === 0) {
        continue;
      }
      if (rule.truncate) {
        return truncateUtf16Safe(trimmed, rule.maxLength);
      }
      if (trimmed.length > rule.maxLength) {
        throw new MappingInputError(`Mapped text exceeds maximum length of ${rule.maxLength}`);
      }
      return trimmed;
    }
    return undefined;
  }

  const budget = rule.maxLength + 1;
  let result = '';
  let pendingWhitespace = '';
  let seenNonWhitespace = false;
  let overflowed = false;

  for (const part of rule.parts) {
    let chunk: string;
    if (part.kind === 'literal') {
      chunk = part.text;
    } else {
      const value = readPath(root, part.path);
      if (value === undefined || value === null) {
        throw new MappingInputError('Missing required template reference value');
      }
      chunk = scalarToString(value, requireSafeInteger);
      if (chunk.trim().length === 0) {
        throw new MappingInputError('Empty template reference value');
      }
    }

    if (overflowed) {
      continue;
    }

    if (!seenNonWhitespace) {
      chunk = chunk.trimStart();
      if (chunk.length === 0) {
        continue;
      }
      seenNonWhitespace = true;
    } else if (chunk.trim().length === 0) {
      if (pendingWhitespace.length < budget) {
        pendingWhitespace += chunk;
      }
      continue;
    }

    const combinedChunk = pendingWhitespace.length > 0 ? `${pendingWhitespace}${chunk}` : chunk;
    pendingWhitespace = '';

    if (result.length + combinedChunk.length > budget) {
      if (!rule.truncate) {
        throw new MappingInputError(`Mapped text exceeds maximum length of ${rule.maxLength}`);
      }
      const remaining = Math.max(0, budget - result.length);
      result += sliceUtf16Safe(combinedChunk, remaining);
      overflowed = true;
      continue;
    }

    result += combinedChunk;
  }

  const trimmed = result.trimEnd();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (rule.truncate) {
    return truncateUtf16Safe(trimmed, rule.maxLength, overflowed);
  }
  if (trimmed.length > rule.maxLength) {
    throw new MappingInputError(`Mapped text exceeds maximum length of ${rule.maxLength}`);
  }
  return trimmed;
}

function evaluateValueMapRule<T>(
  root: Record<string, unknown>,
  rule: CompiledValueMapRule<T>,
  expectDirect: (value: unknown) => T | undefined,
  fieldLabel: string,
): T | undefined {
  const value = extractFirstPresent(root, rule.paths);
  if (value === undefined) {
    return rule.defaultValue;
  }

  if (rule.valueMap) {
    const key = scalarToString(value);
    if (rule.valueMap.has(key)) {
      return rule.valueMap.get(key);
    }
    if (rule.defaultValue !== undefined) {
      return rule.defaultValue;
    }
    throw new MappingInputError(`Unmapped ${fieldLabel} value "${key}"`);
  }

  const direct = expectDirect(value);
  if (direct === undefined) {
    return rule.defaultValue;
  }
  return direct;
}

function evaluateTags(
  root: Record<string, unknown>,
  rules: readonly CompiledTagRule[],
): readonly string[] | undefined {
  const tags: string[] = [];

  for (const rule of rules) {
    if (rule.kind === 'static') {
      tags.push(rule.value);
      continue;
    }

    if (rule.kind === 'path') {
      const value = extractFirstPresent(root, rule.paths);
      if (value === undefined) {
        continue;
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.length > 0) {
          tags.push(trimmed);
        }
      } else if (Array.isArray(value)) {
        for (const item of value) {
          if (typeof item !== 'string') {
            throw new MappingInputError('Mapped tag array must contain only strings');
          }
          const trimmed = item.trim();
          if (trimmed.length > 0) {
            tags.push(trimmed);
          }
        }
      } else {
        throw new MappingInputError('Mapped tag path must resolve to a string or array of strings');
      }
      continue;
    }

    if (rule.kind === 'single-key-value') {
      const value = extractFirstPresent(root, rule.paths);
      if (value === undefined) {
        continue;
      }
      const rendered = scalarToString(value).trim();
      if (rendered.length > 0) {
        tags.push(`${rule.key}${rule.separator}${rendered}`);
      }
      continue;
    }

    const value = extractFirstPresent(root, rule.paths);
    if (value === undefined) {
      continue;
    }
    if (!isPlainObject(value)) {
      throw new MappingInputError('Key-value tag path must resolve to a JSON object');
    }
    for (const key of rule.keys) {
      if (!Object.hasOwn(value, key)) {
        continue;
      }
      const entryValue = value[key];
      if (entryValue === undefined || entryValue === null) {
        continue;
      }
      const rendered = scalarToString(entryValue).trim();
      if (rendered.length > 0) {
        tags.push(`${key}${rule.separator}${rendered}`);
      }
    }
  }

  return tags.length > 0 ? tags : undefined;
}

export function executeCompiledMapping(
  compiled: CompiledCallerMapping,
  rawPayload: unknown,
): StandardWireEvent {
  if (!isPlainObject(rawPayload)) {
    throw new MappingInputError('Webhook payload must be a plain JSON object');
  }

  const title = evaluateTextRule(rawPayload, compiled.title);
  if (title === undefined || title.length === 0) {
    throw new MappingInputError('Missing or empty mapped title');
  }

  const body = evaluateTextRule(rawPayload, compiled.body);
  if (body === undefined || body.length === 0) {
    throw new MappingInputError('Missing or empty mapped body');
  }

  const eventKey = compiled.eventKey
    ? evaluateTextRule(rawPayload, compiled.eventKey, true)
    : undefined;

  const source = compiled.source
    ? evaluateValueMapRule(
        rawPayload,
        compiled.source,
        (value) => {
          if (typeof value !== 'string') {
            throw new MappingInputError('Mapped source must be a string');
          }
          const trimmed = value.trim();
          return trimmed.length > 0 ? trimmed : undefined;
        },
        'source',
      )
    : undefined;

  const severity = compiled.severity
    ? evaluateValueMapRule(
        rawPayload,
        compiled.severity,
        (value) => {
          if (typeof value !== 'string' || !SEVERITY_SET.has(value)) {
            throw new MappingInputError('Mapped severity must be info, warning, error, or critical');
          }
          return value as Severity;
        },
        'severity',
      )
    : undefined;

  let timestamp: string | undefined;
  if (compiled.timestamp) {
    const rawTime = extractFirstPresent(rawPayload, compiled.timestamp);
    if (rawTime !== undefined) {
      if (typeof rawTime !== 'string') {
        throw new MappingInputError('Mapped timestamp must be an ISO-8601 string');
      }
      const trimmed = rawTime.trim();
      if (trimmed.length > 0) {
        timestamp = trimmed;
      }
    }
  }

  const sensitive = compiled.sensitive
    ? evaluateValueMapRule(
        rawPayload,
        compiled.sensitive,
        (value) => {
          if (typeof value !== 'boolean') {
            throw new MappingInputError('Mapped sensitive flag must be a boolean');
          }
          return value;
        },
        'sensitive',
      )
    : undefined;

  const silent = compiled.silent
    ? evaluateValueMapRule(
        rawPayload,
        compiled.silent,
        (value) => {
          if (typeof value !== 'boolean') {
            throw new MappingInputError('Mapped silent flag must be a boolean');
          }
          return value;
        },
        'silent',
      )
    : undefined;

  const tags = compiled.tags ? evaluateTags(rawPayload, compiled.tags) : undefined;

  return {
    title,
    body,
    ...(source !== undefined ? { source } : {}),
    ...(severity !== undefined ? { severity } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    ...(eventKey !== undefined ? { eventKey } : {}),
    ...(sensitive !== undefined ? { sensitive } : {}),
    ...(silent !== undefined ? { silent } : {}),
    ...(tags !== undefined ? { tags } : {}),
  };
}

/**
 * Evaluates a compiled caller mapping against a webhook payload, then runs the
 * resulting event through standard wire validation, caller default merging, and
 * least-privilege policy authorization.
 */
export function mapAndAuthorizeWebhookEvent(
  compiled: CompiledCallerMapping,
  rawPayload: unknown,
  caller: AuthenticatedCaller,
  globalConfig?: NotifyConfig,
  nowMs?: number,
): AuthorizeEventResult {
  const mappedWireEvent = executeCompiledMapping(compiled, rawPayload);
  const validatedWireEvent = validateStandardWireEvent(mappedWireEvent);
  const canonicalEvent = applyCallerDefaults(validatedWireEvent, caller, nowMs);
  return authorizeEvent(canonicalEvent, caller, globalConfig);
}
