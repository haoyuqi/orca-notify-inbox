import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CURRENT_SCHEMA_VERSION,
  EventPolicyError,
  EventValidationError,
  MAX_BODY_LENGTH,
  MAX_MAPPING_ARRAY_INDEX,
  MAX_MAPPING_FALLBACK_PATHS,
  MAX_MAPPING_PATH_LENGTH,
  MAX_MAPPING_PATH_SEGMENTS,
  MAX_MAPPING_TAG_KEYS,
  MAX_MAPPING_TAG_RULES,
  MAX_MAPPING_TEMPLATE_LENGTH,
  MAX_MAPPING_TEMPLATE_REFS,
  MAX_MAPPING_TOTAL_PATH_REFS,
  MAX_MAPPING_VALUE_MAP_ENTRIES,
  MAX_TITLE_LENGTH,
  MappingCompileError,
  MappingInputError,
  compileCallerMapping,
  compileMappingPath,
  executeCompiledMapping,
  mapAndAuthorizeWebhookEvent,
  resolveCallerPolicy,
  truncateUtf16Safe,
  type AuthenticatedCaller,
  type CallerDefaults,
  type CallerPolicy,
  type NotifyConfig,
} from '../../src/index.ts';

const NOW_MS = Date.parse('2026-12-30T12:00:00.000Z');
const LONE_SURROGATE_RE = /\p{Surrogate}/u;

function makeCaller(options: {
  callerId?: string;
  keyId?: string;
  ownerId?: string;
  policy?: CallerPolicy;
  defaults?: CallerDefaults;
} = {}): AuthenticatedCaller {
  const callerId = options.callerId ?? 'webhook-ci';
  return {
    callerId,
    keyId: options.keyId ?? 'key_0001',
    ownerId: options.ownerId ?? 'owner_0123456789abcdef0123456789abcdef',
    policy: resolveCallerPolicy(callerId, options.policy),
    ...(options.defaults !== undefined ? { defaults: options.defaults } : {}),
    maxBodyBytes: 512 * 1024,
  };
}

function makeGlobalConfig(): NotifyConfig {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    listen: { host: '127.0.0.1', port: 6766, family: 4 },
    retentionDays: 30,
    conversation: {
      cwd: '/workspace/app',
      provider: 'openai/gpt-5',
      modeId: 'agent',
    },
    conversationOverrides: {
      projects: {
        ops: '/workspace/ops',
      },
    },
    callers: {},
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

describe('event-mapper compileCallerMapping', () => {
  it('compiles valid rules across all 9 allowed event-data fields', () => {
    const compiled = compileCallerMapping({
      title: {
        template: '[{{repository.name}}] {{items[0].name}}',
        truncate: true,
        maxLength: 80,
      },
      body: {
        paths: ['alerts.0.summary', 'message'],
        fallback: 'description',
        truncate: true,
      },
      eventKey: {
        template: 'wh-{{delivery.id}}',
      },
      source: {
        path: 'provider',
        valueMap: {
          gh: 'github-actions',
          gl: 'gitlab-ci',
        },
        default: 'webhook-ci',
      },
      severity: {
        path: ['priority', 'level'],
        valueMap: {
          '1': 'critical',
          '2': 'error',
          high: 'warning',
        },
        default: 'info',
      },
      timestamp: {
        path: 'occurredAt',
        fallback: ['created_at', 'meta.ts'],
      },
      sensitive: {
        path: 'visibility',
        valueMap: {
          private: true,
          public: false,
        },
        default: true,
      },
      silent: {
        path: 'notify.quiet',
        default: false,
      },
      tags: [
        'webhook',
        { value: 'automated' },
        { path: 'labelsList' },
        { path: 'labels', format: 'key-value', keys: ['env', 'service'] },
        { key: 'region', path: 'meta.region', separator: ':' },
      ],
    });

    assert.equal(compiled.title.kind, 'template');
    assert.equal(compiled.title.truncate, true);
    assert.equal(compiled.title.maxLength, 80);
    assert.equal(compiled.body.kind, 'paths');
    assert.equal(compiled.body.truncate, true);
    assert.equal(compiled.body.maxLength, MAX_BODY_LENGTH);
    assert.ok(compiled.eventKey);
    assert.ok(compiled.source);
    assert.ok(compiled.severity);
    assert.ok(compiled.timestamp);
    assert.ok(compiled.sensitive);
    assert.ok(compiled.silent);
    assert.equal(compiled.tags?.length, 5);
  });

  it('explicitly rejects forbidden fields, forged identity fields, and unknown fields', () => {
    const forbiddenFields = [
      'conversation',
      'prompt',
      'attachments',
      'clickBehavior',
      'callerId',
      'ownerId',
      'caller',
      'keyId',
      'unknownField',
    ];

    for (const field of forbiddenFields) {
      assert.throws(
        () =>
          compileCallerMapping({
            title: { path: 'title' },
            body: { path: 'body' },
            [field]: { path: 'x' },
          }),
        (err: unknown) => err instanceof MappingCompileError && err.path === `mapping.${field}`,
        `expected MappingCompileError for ${field}`,
      );
    }

    assert.throws(
      () =>
        compileCallerMapping(
          JSON.parse('{"__proto__":{"polluted":true},"title":{"path":"t"},"body":{"path":"b"}}'),
        ),
      (err: unknown) => err instanceof MappingCompileError && err.path === 'mapping.__proto__',
    );
  });

  it('rejects prototype-chain segments, overly deep paths, and negative/huge/invalid array indices', () => {
    const invalidPaths = [
      '__proto__.polluted',
      'a.__proto__.b',
      'constructor.prototype',
      'a.constructor',
      'a.prototype.b',
      '__proto__[0].x',
      'a.b.c.d.e.f.g.h.i', // 9 segments (> 8)
      'a[0][1][2][3][4][5][6][7][8][9][10][11][12][13][14][15][16]', // > 16 ops
      'items[-1].name',
      'items.-1.name',
      'items[01].name',
      'alerts.01.summary',
      `items[${MAX_MAPPING_ARRAY_INDEX + 1}].name`,
      'items[999999].name',
      `alerts.${MAX_MAPPING_ARRAY_INDEX + 1}.summary`,
      'alerts.100000.summary',
      'items[].name',
      'items[abc].name',
      '.leadingDot',
      'trailingDot.',
      'double..dot',
      'has space.field',
      '',
      'a'.repeat(MAX_MAPPING_PATH_LENGTH + 1),
    ];

    for (const badPath of invalidPaths) {
      assert.throws(
        () => compileMappingPath(badPath, 'mapping.title'),
        (err: unknown) => err instanceof MappingCompileError,
        `expected compileMappingPath to reject "${badPath}"`,
      );
    }

    // 8 segments is allowed
    const eightSegments = Array.from({ length: MAX_MAPPING_PATH_SEGMENTS }, (_, i) => `s${i}`).join('.');
    assert.equal(compileMappingPath(eightSegments, 'mapping.title').length, MAX_MAPPING_PATH_SEGMENTS);
  });

  it('rejects oversized rules and invalid template/truncation configurations', () => {
    // Missing required title or body
    assert.throws(
      () => compileCallerMapping({ body: { path: 'b' } }),
      (err: unknown) => err instanceof MappingCompileError && err.path === 'mapping.title',
    );
    assert.throws(
      () => compileCallerMapping({ title: { path: 't' } }),
      (err: unknown) => err instanceof MappingCompileError && err.path === 'mapping.body',
    );

    // Too many fallback candidates
    assert.throws(
      () =>
        compileCallerMapping({
          title: {
            paths: Array.from({ length: MAX_MAPPING_FALLBACK_PATHS + 1 }, (_, i) => `p${i}`),
          },
          body: { path: 'b' },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );

    // Oversized template length and too many template placeholders
    assert.throws(
      () =>
        compileCallerMapping({
          title: { template: 'x'.repeat(MAX_MAPPING_TEMPLATE_LENGTH + 1), truncate: true },
          body: { path: 'b' },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: {
            template: Array.from({ length: MAX_MAPPING_TEMPLATE_REFS + 1 }, (_, i) => `{{f${i}}}`).join(' '),
          },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );

    // Unclosed / nested / unmatched template braces
    for (const badTemplate of ['hello {{name', 'hello name}}', 'hello {{a{{b}}}}', 'hello {{}}']) {
      assert.throws(
        () =>
          compileCallerMapping({
            title: { template: badTemplate },
            body: { path: 'b' },
          }),
        (err: unknown) => err instanceof MappingCompileError,
      );
    }

    // Total path references budget (> 128) across templates/rules
    const manyRefsTemplate = Array.from({ length: MAX_MAPPING_TEMPLATE_REFS }, (_, i) => `{{p${i}}}`).join(' ');
    assert.throws(
      () =>
        compileCallerMapping({
          title: { template: manyRefsTemplate, truncate: true },
          body: { template: manyRefsTemplate, truncate: true },
          eventKey: { template: manyRefsTemplate },
          timestamp: {
            paths: Array.from({ length: MAX_MAPPING_FALLBACK_PATHS }, (_, i) => `t${i}`),
          },
          tags: Array.from({ length: MAX_MAPPING_TAG_RULES }, (_, i) => ({
            paths: Array.from({ length: MAX_MAPPING_FALLBACK_PATHS }, (__, j) => `tag${i}_${j}`),
          })),
        }),
      (err: unknown) => err instanceof MappingCompileError && MAX_MAPPING_TOTAL_PATH_REFS === 128,
    );

    // Oversized valueMap
    const oversizedValueMap: Record<string, string> = {};
    for (let i = 0; i <= MAX_MAPPING_VALUE_MAP_ENTRIES; i += 1) {
      oversizedValueMap[`k${i}`] = `v${i}`;
    }
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: { path: 'b' },
          source: { path: 's', valueMap: oversizedValueMap },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );

    // Oversized tag rules and tag keys
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: { path: 'b' },
          tags: Array.from({ length: MAX_MAPPING_TAG_RULES + 1 }, (_, i) => `tag${i}`),
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: { path: 'b' },
          tags: [
            {
              path: 'labels',
              format: 'key-value',
              keys: Array.from({ length: MAX_MAPPING_TAG_KEYS + 1 }, (_, i) => `k${i}`),
            },
          ],
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );

    // Prototype keys in valueMap and tag keys
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: { path: 'b' },
          source: { path: 's', valueMap: JSON.parse('{"__proto__":"bad"}') },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: { path: 'b' },
          tags: [{ path: 'labels', format: 'key-value', keys: ['constructor'] }],
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );

    // Truncation forbidden on non-title/body fields and invalid maxLength settings
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: { path: 'b' },
          eventKey: { path: 'id', truncate: true },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't' },
          body: { path: 'b' },
          eventKey: { path: 'id', maxLength: 32 },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't', truncate: false, maxLength: 20 },
          body: { path: 'b' },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );
    assert.throws(
      () =>
        compileCallerMapping({
          title: { path: 't', maxLength: MAX_TITLE_LENGTH + 1 },
          body: { path: 'b' },
        }),
      (err: unknown) => err instanceof MappingCompileError,
    );
  });
});

describe('event-mapper executeCompiledMapping', () => {
  it('evaluates dot/bracket/numeric paths, fallbacks, templates, valueMap, and tag rules without mutating payload', () => {
    const compiled = compileCallerMapping({
      title: { template: '[{{meta.service}}] {{items[0].name}}' },
      body: { paths: ['missing.field', 'alerts.0.summary'], fallback: 'fallbackBody' },
      eventKey: { path: 'deliveryId' },
      source: {
        path: 'origin',
        valueMap: { gh: 'github', bb: 'bitbucket' },
        default: 'webhook-ci',
      },
      severity: {
        path: 'level',
        valueMap: { p1: 'critical', p2: 'error', p3: 'warning' },
        default: 'info',
      },
      timestamp: { path: 'createdAt' },
      sensitive: {
        path: 'visibility',
        valueMap: { internal: true, public: false },
      },
      silent: {
        path: 'quiet',
        default: false,
      },
      tags: [
        'ci',
        { path: 'extraTags' },
        { path: 'labels', format: 'key-value', keys: ['env', 'tier', 'missingKey'] },
        { key: 'owner', path: 'meta.team', separator: ':' },
      ],
    });

    const payload = deepFreeze({
      deliveryId: 987654,
      origin: 'gh',
      level: 'p1',
      createdAt: '2026-12-30T11:30:00Z',
      visibility: 'internal',
      meta: { service: 'payments', team: 'core' },
      items: [{ name: 'Build #42 failed' }],
      alerts: [{ summary: 'Step test exited with code 1' }],
      extraTags: ['release', 'urgent'],
      labels: { env: 'prod', tier: 'backend', ignored: 'yes' },
    });

    const result = executeCompiledMapping(compiled, payload);
    assert.deepEqual(result, {
      title: '[payments] Build #42 failed',
      body: 'Step test exited with code 1',
      eventKey: '987654',
      source: 'github',
      severity: 'critical',
      timestamp: '2026-12-30T11:30:00Z',
      sensitive: true,
      silent: false,
      tags: ['ci', 'release', 'urgent', 'env=prod', 'tier=backend', 'owner:core'],
    });
  });

  it('truncates title and body safely without splitting UTF-16 surrogate pairs', () => {
    // Each emoji is 2 UTF-16 code units.
    const emojiText = 'Alert 🚀🔥✅💥';
    assert.equal(truncateUtf16Safe('😀😀', 3), '😀…');
    assert.equal(truncateUtf16Safe('a😀b', 3), 'a…');
    assert.equal(truncateUtf16Safe('😀😀', 2), '…');
    assert.equal(truncateUtf16Safe('😀', 1), '');

    const compiled = compileCallerMapping({
      title: { path: 'headline', maxLength: 9 },
      body: { template: 'Details: {{detail}}', truncate: true, maxLength: 14 },
    });

    const mapped = executeCompiledMapping(compiled, {
      headline: emojiText, // 'Alert 🚀' is 8 units; index 7 is low surrogate of 🚀, so slice(0, 8) + '…' = 9 units!
      detail: '😀😀😀😀',
    });

    assert.ok(mapped.title.length <= 9);
    assert.ok(mapped.body.length <= 14);
    assert.equal(LONE_SURROGATE_RE.test(mapped.title), false);
    assert.equal(LONE_SURROGATE_RE.test(mapped.body), false);
    assert.equal(mapped.title, 'Alert 🚀…');
    assert.equal(mapped.body, 'Details: 😀😀…');

    // Without opt-in truncate/maxLength, oversized title fails with 400 MappingInputError
    const noTruncate = compileCallerMapping({
      title: { path: 'headline' },
      body: { path: 'detail' },
    });
    assert.throws(
      () =>
        executeCompiledMapping(noTruncate, {
          headline: 'x'.repeat(MAX_TITLE_LENGTH + 1),
          detail: 'ok',
        }),
      (err: unknown) => err instanceof MappingInputError && err.status === 400 && err.code === 'invalid_mapping_input',
    );
  });

  it('throws 400 invalid_mapping_input when title, body, or template refs are missing/empty or unmapped', () => {
    const compiled = compileCallerMapping({
      title: { path: ['a', 'b'] },
      body: { path: 'body' },
    });

    for (const badPayload of [
      null,
      [],
      'not-an-object',
      { body: 'only body' },
      { a: '   ', b: null, body: 'only body' },
      { a: 'ok title', body: '   ' },
    ]) {
      assert.throws(
        () => executeCompiledMapping(compiled, badPayload),
        (err: unknown) => err instanceof MappingInputError && err.status === 400 && err.code === 'invalid_mapping_input',
      );
    }

    const templateMapping = compileCallerMapping({
      title: { template: 'Deploy {{repo}} failed' },
      body: { path: 'msg' },
    });
    assert.throws(
      () => executeCompiledMapping(templateMapping, { msg: 'exit 1' }),
      (err: unknown) => err instanceof MappingInputError && err.status === 400 && err.code === 'invalid_mapping_input',
    );

    const strictValueMap = compileCallerMapping({
      title: { path: 't' },
      body: { path: 'b' },
      severity: { path: 'sev', valueMap: { high: 'error' } },
    });
    assert.throws(
      () => executeCompiledMapping(strictValueMap, { t: 'T', b: 'B', sev: 'unknown' }),
      (err: unknown) => err instanceof MappingInputError && err.status === 400 && err.code === 'invalid_mapping_input',
    );
  });

  it('never accesses inherited properties via Object.create or prototype properties', () => {
    const compiled = compileCallerMapping({
      title: { path: 'toString' },
      body: { path: 'valueOf' },
    });

    assert.throws(
      () => executeCompiledMapping(compiled, { title: 'x', body: 'y' }),
      (err: unknown) => err instanceof MappingInputError && err.status === 400 && err.code === 'invalid_mapping_input',
    );

    const inheritedPayload = Object.assign(Object.create({ inheritedTitle: 'from-proto' }), {
      body: 'ok',
    });
    const compiledInherited = compileCallerMapping({
      title: { path: 'inheritedTitle' },
      body: { path: 'body' },
    });
    assert.throws(
      () => executeCompiledMapping(compiledInherited, inheritedPayload),
      (err: unknown) => err instanceof MappingInputError && err.status === 400 && err.code === 'invalid_mapping_input',
    );
  });
});

describe('event-mapper mapAndAuthorizeWebhookEvent', () => {
  it('maps the same webhook payload for two callers into distinct authorized events under each caller policy', () => {
    const globalConfig = makeGlobalConfig();
    const sharedWebhookPayload = deepFreeze({
      event_id: 'evt-700',
      action: 'opened',
      priority: 'high',
      repository: { full_name: 'org/service-api' },
      alert: { summary: 'Latency exceeded SLO threshold' },
      labels: { env: 'prod', component: 'gateway' },
    });

    const opsCaller = makeCaller({
      callerId: 'ops-pager',
      keyId: 'key_ops1',
      ownerId: 'owner_ops_00000000000000000000000000',
      policy: {
        allowedSources: ['ops-pager', 'slo-monitor'],
        maxSeverity: 'critical',
        requireSensitive: true,
        conversation: {
          enabled: true,
          allowPrompt: false,
          allowedProjects: ['ops'],
        },
      },
      defaults: {
        source: 'slo-monitor',
        tags: ['oncall'],
        clickBehavior: 'conversation',
        conversation: { project: 'ops' },
        prompt: 'Triage SLO breach',
      },
    });

    const opsMapping = compileCallerMapping({
      title: { template: 'SLO: {{repository.full_name}}' },
      body: { path: 'alert.summary' },
      eventKey: { path: 'event_id' },
      severity: {
        path: 'priority',
        valueMap: { high: 'critical' },
      },
      sensitive: {
        path: 'action',
        valueMap: { opened: false },
      },
      tags: ['slo', { path: 'labels', format: 'key-value', keys: ['env', 'component'] }],
    });

    const digestCaller = makeCaller({
      callerId: 'digest-feed',
      keyId: 'key_dig1',
      ownerId: 'owner_dig_00000000000000000000000000',
      policy: {
        allowedSources: ['digest-feed'],
        maxSeverity: 'warning',
        requireSensitive: false,
      },
      defaults: {
        source: 'digest-feed',
        tags: ['digest'],
      },
    });

    const digestMapping = compileCallerMapping({
      title: { template: 'Notice ({{action}}): {{repository.full_name}}' },
      body: { path: 'alert.summary' },
      severity: {
        path: 'priority',
        valueMap: { high: 'warning' },
      },
      tags: [{ key: 'env', path: 'labels.env' }],
    });

    const opsResult = mapAndAuthorizeWebhookEvent(
      opsMapping,
      sharedWebhookPayload,
      opsCaller,
      globalConfig,
      NOW_MS,
    );
    const digestResult = mapAndAuthorizeWebhookEvent(
      digestMapping,
      sharedWebhookPayload,
      digestCaller,
      globalConfig,
      NOW_MS,
    );

    assert.equal(opsResult.ok, true);
    assert.equal(opsResult.event.callerId, 'ops-pager');
    assert.equal(opsResult.event.source, 'slo-monitor');
    assert.equal(opsResult.event.severity, 'critical');
    assert.equal(opsResult.event.sensitive, true); // Monotonically upgraded by requireSensitive
    assert.equal(opsResult.event.eventKey, 'evt-700');
    assert.equal(opsResult.event.explicitEventKey, true);
    assert.equal(opsResult.event.clickBehavior, 'conversation');
    assert.equal(opsResult.event.customPrompt, false);
    assert.equal(opsResult.event.prompt, 'Triage SLO breach');
    assert.deepEqual(opsResult.event.conversationTarget, {
      cwd: '/workspace/ops',
      project: 'ops',
      provider: 'openai/gpt-5',
      modeId: 'agent',
    });
    assert.deepEqual(opsResult.event.tags, ['oncall', 'slo', 'env=prod', 'component=gateway']);

    assert.equal(digestResult.ok, true);
    assert.equal(digestResult.event.callerId, 'digest-feed');
    assert.equal(digestResult.event.source, 'digest-feed');
    assert.equal(digestResult.event.severity, 'warning');
    assert.equal(digestResult.event.sensitive, false);
    assert.equal(digestResult.event.explicitEventKey, false);
    assert.equal(digestResult.event.clickBehavior, 'details');
    assert.equal(digestResult.event.conversationTarget, undefined);
    assert.deepEqual(digestResult.event.tags, ['digest', 'env=prod']);
  });

  it('enforces standard validation (400) and least-privilege authorization (403) after mapping', () => {
    const caller = makeCaller({
      callerId: 'restricted-webhook',
      policy: {
        allowedSources: ['restricted-webhook'],
        maxSeverity: 'warning',
      },
    });

    const badTimestampMapping = compileCallerMapping({
      title: { path: 't' },
      body: { path: 'b' },
      timestamp: { path: 'ts' },
    });
    assert.throws(
      () =>
        mapAndAuthorizeWebhookEvent(
          badTimestampMapping,
          { t: 'Title', b: 'Body', ts: '2026-12-30T12:00:00' }, // missing offset
          caller,
          undefined,
          NOW_MS,
        ),
      (err: unknown) => err instanceof EventValidationError && err.status === 400,
    );

    const highSeverityMapping = compileCallerMapping({
      title: { path: 't' },
      body: { path: 'b' },
      severity: { path: 'sev' },
    });
    assert.throws(
      () =>
        mapAndAuthorizeWebhookEvent(
          highSeverityMapping,
          { t: 'Title', b: 'Body', sev: 'critical' },
          caller,
          undefined,
          NOW_MS,
        ),
      (err: unknown) => err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_severity',
    );
  });
});
