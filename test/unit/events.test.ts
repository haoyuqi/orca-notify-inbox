import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CURRENT_SCHEMA_VERSION,
  EventPolicyError,
  EventValidationError,
  MAX_ATTACHMENTS,
  MAX_BODY_LENGTH,
  MAX_EVENT_KEY_LENGTH,
  MAX_PROMPT_LENGTH,
  MAX_TAGS,
  MAX_TAG_LENGTH,
  MAX_TITLE_LENGTH,
  SEVERITY_RANK,
  applyCallerDefaults,
  authorizeEvent,
  resolveCallerPolicy,
  validateStandardWireEvent,
  type AuthenticatedCaller,
  type CallerDefaults,
  type CallerPolicy,
  type NotifyConfig,
} from '../../src/index.ts';

const NOW_MS = Date.parse('2026-12-30T12:00:00.000Z');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function makeCaller(options: {
  callerId?: string;
  keyId?: string;
  ownerId?: string;
  policy?: CallerPolicy;
  defaults?: CallerDefaults;
} = {}): AuthenticatedCaller {
  const callerId = options.callerId ?? 'deploy-bot';
  return {
    callerId,
    keyId: options.keyId ?? 'key_0001',
    ownerId: options.ownerId ?? 'owner_0123456789abcdef0123456789abcdef',
    policy: resolveCallerPolicy(callerId, options.policy),
    ...(options.defaults !== undefined ? { defaults: options.defaults } : {}),
    maxBodyBytes: 256 * 1024,
  };
}

function makeGlobalConfig(): NotifyConfig {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    listen: { host: '127.0.0.1', port: 6766, family: 4 },
    retentionDays: 30,
    conversation: {
      cwd: '/workspace/default-app',
      provider: 'openai/gpt-5',
      modeId: 'agent',
      thinkingOptionId: 'medium',
    },
    conversationOverrides: {
      projects: {
        ops: '/workspace/ops',
        billing: '/workspace/billing',
      },
      models: {
        'openai/gpt-5': {
          modeIds: ['plan'],
          thinkingOptionIds: ['high'],
        },
        'anthropic/claude-sonnet': {
          modeIds: ['agent', 'ask'],
          thinkingOptionIds: ['low', 'high'],
        },
      },
    },
    callers: {},
  };
}

describe('validateStandardWireEvent', () => {
  it('accepts minimal and full valid wire payloads and trims text fields', () => {
    const minimal = validateStandardWireEvent({
      title: '  Deploy finished  ',
      body: '  Line 1\tcol2\r\nLine 2  ',
    });
    assert.deepEqual(minimal, {
      title: 'Deploy finished',
      body: 'Line 1\tcol2\r\nLine 2',
    });

    const full = validateStandardWireEvent({
      title: 'A'.repeat(MAX_TITLE_LENGTH),
      body: 'B'.repeat(MAX_BODY_LENGTH),
      source: '  ci-runner  ',
      severity: 'critical',
      timestamp: '2026-12-30T14:30:00.123+02:00',
      eventKey: `  ${'k'.repeat(MAX_EVENT_KEY_LENGTH)}  `,
      sensitive: true,
      silent: false,
      tags: ['  prod  ', 'deploy'],
      clickBehavior: 'conversation',
      conversation: {
        project: 'ops',
        provider: 'openai/gpt-5',
        modeId: 'plan',
        thinkingOptionId: 'high',
      },
      prompt: '  Check logs\tplease\nnow  ',
      attachments: [
        {
          filename: '  report.pdf  ',
          mimeType: 'Application/PDF',
          contentBase64: 'JVBERi0xLjQK',
        },
      ],
    });

    assert.equal(full.title.length, MAX_TITLE_LENGTH);
    assert.equal(full.body.length, MAX_BODY_LENGTH);
    assert.equal(full.source, 'ci-runner');
    assert.equal(full.severity, 'critical');
    assert.equal(full.timestamp, '2026-12-30T14:30:00.123+02:00');
    assert.equal(full.eventKey, 'k'.repeat(MAX_EVENT_KEY_LENGTH));
    assert.equal(full.sensitive, true);
    assert.equal(full.silent, false);
    assert.deepEqual(full.tags, ['prod', 'deploy']);
    assert.equal(full.clickBehavior, 'conversation');
    assert.deepEqual(full.conversation, {
      project: 'ops',
      provider: 'openai/gpt-5',
      modeId: 'plan',
      thinkingOptionId: 'high',
    });
    assert.equal(full.prompt, 'Check logs\tplease\nnow');
    assert.deepEqual(full.attachments, [
      {
        filename: 'report.pdf',
        mimeType: 'application/pdf',
        contentBase64: 'JVBERi0xLjQK',
      },
    ]);
  });

  it('validates all 4 severity levels and timezone-aware ISO timestamps', () => {
    for (const severity of ['info', 'warning', 'error', 'critical'] as const) {
      const event = validateStandardWireEvent({ title: 'T', body: 'B', severity });
      assert.equal(event.severity, severity);
    }

    for (const ts of [
      '2026-12-30T12:00:00Z',
      '2026-12-30T12:00:00.5Z',
      '2026-12-30T12:00:00-05:30',
      '2026-12-30T23:59:59+00:00',
    ]) {
      assert.equal(validateStandardWireEvent({ title: 'T', body: 'B', timestamp: ts }).timestamp, ts);
    }

    for (const badTs of [
      '2026-12-30T12:00:00',
      '2026-12-30',
      '2026-12-30 12:00:00Z',
      '2026-02-30T12:00:00Z',
      '2026-12-30T24:00:00Z',
      '2026-12-30T12:60:00Z',
      '2026-12-30T12:00:00+25:00',
      '2026-12-30T12:00:00+00:60',
      1735560000,
    ]) {
      assert.throws(
        () => validateStandardWireEvent({ title: 'T', body: 'B', timestamp: badTs }),
        (err: unknown) => err instanceof EventValidationError && err.status === 400 && err.code === 'invalid_event',
        `expected timestamp rejection for ${String(badTs)}`,
      );
    }
  });

  it('rejects bounds violations, invalid fields, unknown fields, and forged identity fields with 400', () => {
    const forgedPayloads = [
      { title: 'T', body: 'B', callerId: 'other-caller' },
      { title: 'T', body: 'B', ownerId: 'owner_forged' },
      { title: 'T', body: 'B', caller: 'admin' },
      { title: 'T', body: 'B', keyId: 'key_9999' },
      { title: 'T', body: 'B', unknownField: 123 },
      JSON.parse('{"__proto__":{"polluted":true},"title":"T","body":"B"}') as unknown,
      { title: 'T', body: 'B', conversation: { callerId: 'x' } },
      { title: 'T', body: 'B', attachments: [{ filename: 'a.png', mimeType: 'image/png', contentBase64: 'AAAA', extra: 1 }] },
    ];

    for (const payload of forgedPayloads) {
      assert.throws(
        () => validateStandardWireEvent(payload),
        (err: unknown) => err instanceof EventValidationError && err.status === 400 && err.code === 'invalid_event',
      );
    }

    const invalidInputs: unknown[] = [
      null,
      [],
      'string',
      42,
      {},
      { title: '', body: 'B' },
      { title: '   ', body: 'B' },
      { title: 'T'.repeat(MAX_TITLE_LENGTH + 1), body: 'B' },
      { title: 'Line1\nLine2', body: 'B' },
      { title: 'Null\u0000byte', body: 'B' },
      { title: 'T', body: '' },
      { title: 'T', body: '   ' },
      { title: 'T', body: 'B'.repeat(MAX_BODY_LENGTH + 1) },
      { title: 'T', body: 'Bad\u0007bell' },
      { title: 'T', body: 'Bad\u001bescape' },
      { title: 'T', body: 'B', eventKey: '' },
      { title: 'T', body: 'B', eventKey: 'k'.repeat(MAX_EVENT_KEY_LENGTH + 1) },
      { title: 'T', body: 'B', eventKey: 'bad\nkey' },
      { title: 'T', body: 'B', severity: 'debug' },
      { title: 'T', body: 'B', sensitive: 'true' },
      { title: 'T', body: 'B', silent: 1 },
      { title: 'T', body: 'B', tags: Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`) },
      { title: 'T', body: 'B', tags: [''] },
      { title: 'T', body: 'B', tags: ['x'.repeat(MAX_TAG_LENGTH + 1)] },
      { title: 'T', body: 'B', tags: ['bad\ttag'] },
      { title: 'T', body: 'B', clickBehavior: 'modal' },
      { title: 'T', body: 'B', conversation: { project: '../escape' } },
      { title: 'T', body: 'B', conversation: { provider: 'badprovider' } },
      { title: 'T', body: 'B', prompt: '' },
      { title: 'T', body: 'B', prompt: 'p'.repeat(MAX_PROMPT_LENGTH + 1) },
      { title: 'T', body: 'B', prompt: 'bad\u0000prompt' },
      {
        title: 'T',
        body: 'B',
        attachments: Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({
          filename: `f${i}.png`,
          mimeType: 'image/png',
          contentBase64: 'AAAA',
        })),
      },
      {
        title: 'T',
        body: 'B',
        attachments: [{ filename: '../secret.png', mimeType: 'image/png', contentBase64: 'AAAA' }],
      },
      {
        title: 'T',
        body: 'B',
        attachments: [{ filename: 'a.png', mimeType: 'not-a-mime', contentBase64: 'AAAA' }],
      },
      {
        title: 'T',
        body: 'B',
        attachments: [{ filename: 'a.png', mimeType: 'image/png', contentBase64: '' }],
      },
    ];

    for (const payload of invalidInputs) {
      assert.throws(
        () => validateStandardWireEvent(payload),
        (err: unknown) => err instanceof EventValidationError && err.status === 400 && err.code === 'invalid_event',
        `expected 400 for ${JSON.stringify(payload)}`,
      );
    }
  });
});

describe('applyCallerDefaults', () => {
  it('generates UUID when eventKey is omitted and sets explicitEventKey accurately', () => {
    const caller = makeCaller();
    const wireWithoutKey = validateStandardWireEvent({ title: 'T', body: 'B' });
    const canonicalWithoutKey = applyCallerDefaults(wireWithoutKey, caller, NOW_MS);

    assert.match(canonicalWithoutKey.eventKey, UUID_RE);
    assert.equal(canonicalWithoutKey.explicitEventKey, false);
    assert.equal(canonicalWithoutKey.timestamp, '2026-12-30T12:00:00.000Z');
    assert.equal(canonicalWithoutKey.source, 'deploy-bot');
    assert.equal(canonicalWithoutKey.severity, 'info');
    assert.equal(canonicalWithoutKey.clickBehavior, 'details');
    assert.equal(canonicalWithoutKey.sensitive, false);
    assert.equal(canonicalWithoutKey.silent, false);
    assert.equal(canonicalWithoutKey.customPrompt, false);
    assert.deepEqual(canonicalWithoutKey.tags, []);
    assert.deepEqual(canonicalWithoutKey.attachments, []);

    const wireWithKey = validateStandardWireEvent({ title: 'T', body: 'B', eventKey: 'build-42' });
    const canonicalWithKey = applyCallerDefaults(wireWithKey, caller, NOW_MS);
    assert.equal(canonicalWithKey.eventKey, 'build-42');
    assert.equal(canonicalWithKey.explicitEventKey, true);
  });

  it('merges caller defaults with wire precedence, tracks customPrompt, and upgrades sensitive monotonically', () => {
    const caller = makeCaller({
      policy: {
        requireSensitive: true,
        conversation: { enabled: true, allowPrompt: true },
      },
      defaults: {
        source: 'default-source',
        severity: 'warning',
        sensitive: false,
        silent: true,
        tags: ['nightly', 'infra'],
        clickBehavior: 'conversation',
        conversation: {
          project: 'ops',
          provider: 'openai/gpt-5',
          modeId: 'agent',
          thinkingOptionId: 'medium',
        },
        prompt: 'Operator default prompt',
      },
    });

    const fromDefaults = applyCallerDefaults(
      validateStandardWireEvent({ title: 'Alert', body: 'Check service', tags: ['infra', 'db'] }),
      caller,
      NOW_MS,
    );
    assert.equal(fromDefaults.source, 'default-source');
    assert.equal(fromDefaults.severity, 'warning');
    assert.equal(fromDefaults.sensitive, true);
    assert.equal(fromDefaults.silent, true);
    assert.deepEqual(fromDefaults.tags, ['nightly', 'infra', 'db']);
    assert.equal(fromDefaults.clickBehavior, 'conversation');
    assert.deepEqual(fromDefaults.conversation, {
      project: 'ops',
      provider: 'openai/gpt-5',
      modeId: 'agent',
      thinkingOptionId: 'medium',
    });
    assert.equal(fromDefaults.prompt, 'Operator default prompt');
    assert.equal(fromDefaults.customPrompt, false);

    // Wire overrides defaults, including switching provider (clears mismatched default modeId/thinkingOptionId).
    const wireOverrides = applyCallerDefaults(
      validateStandardWireEvent({
        title: 'Alert',
        body: 'Check service',
        source: 'deploy-bot',
        severity: 'error',
        sensitive: false,
        silent: false,
        conversation: { provider: 'anthropic/claude-sonnet' },
        prompt: 'Caller custom prompt',
      }),
      caller,
      NOW_MS,
    );
    assert.equal(wireOverrides.source, 'deploy-bot');
    assert.equal(wireOverrides.severity, 'error');
    assert.equal(wireOverrides.sensitive, true); // Cannot downgrade requireSensitive=true
    assert.equal(wireOverrides.silent, false);
    assert.deepEqual(wireOverrides.conversation, {
      project: 'ops',
      provider: 'anthropic/claude-sonnet',
    });
    assert.equal(wireOverrides.prompt, 'Caller custom prompt');
    assert.equal(wireOverrides.customPrompt, true);
  });
});

describe('authorizeEvent', () => {
  it('enforces allowedSources, maxSeverity, silent+critical, and attachment MIME policies with 403', () => {
    assert.deepEqual(SEVERITY_RANK, { info: 0, warning: 1, error: 2, critical: 3 });

    const caller = makeCaller({
      policy: {
        allowedSources: ['deploy-bot', 'release'],
        maxSeverity: 'error',
        allowSilentCritical: false,
        allowAttachments: true,
        allowedAttachmentTypes: ['image/png', 'application/pdf'],
      },
    });

    // Allowed event
    const okCanonical = applyCallerDefaults(
      validateStandardWireEvent({
        title: 'Build failed',
        body: 'Step 3 failed',
        source: 'release',
        severity: 'error',
        silent: true,
        attachments: [{ filename: 'log.pdf', mimeType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' }],
      }),
      caller,
      NOW_MS,
    );
    const okAuth = authorizeEvent(okCanonical, caller);
    assert.equal(okAuth.ok, true);
    assert.equal(okAuth.event.severity, 'error');

    // Disallowed source -> 403
    const badSource = applyCallerDefaults(
      validateStandardWireEvent({ title: 'T', body: 'B', source: 'untrusted' }),
      caller,
      NOW_MS,
    );
    assert.throws(
      () => authorizeEvent(badSource, caller),
      (err: unknown) => err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_source',
    );

    // Severity above maxSeverity -> 403
    const badSeverity = applyCallerDefaults(
      validateStandardWireEvent({ title: 'T', body: 'B', severity: 'critical' }),
      caller,
      NOW_MS,
    );
    assert.throws(
      () => authorizeEvent(badSeverity, caller),
      (err: unknown) => err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_severity',
    );

    // Silent critical without allowSilentCritical -> 403; allowed when true
    const criticalCaller = makeCaller({
      policy: { maxSeverity: 'critical', allowSilentCritical: false },
    });
    const silentCritical = applyCallerDefaults(
      validateStandardWireEvent({ title: 'T', body: 'B', severity: 'critical', silent: true }),
      criticalCaller,
      NOW_MS,
    );
    assert.throws(
      () => authorizeEvent(silentCritical, criticalCaller),
      (err: unknown) =>
        err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_silent_critical',
    );

    const allowedSilentCriticalCaller = makeCaller({
      policy: { maxSeverity: 'critical', allowSilentCritical: true },
    });
    assert.equal(authorizeEvent(silentCritical, allowedSilentCriticalCaller).ok, true);

    // Disallowed attachment MIME type -> 403
    const disallowedMime = applyCallerDefaults(
      validateStandardWireEvent({
        title: 'T',
        body: 'B',
        attachments: [{ filename: 'pic.jpg', mimeType: 'image/jpeg', contentBase64: 'AAAA' }],
      }),
      caller,
      NOW_MS,
    );
    assert.throws(
      () => authorizeEvent(disallowedMime, caller),
      (err: unknown) => err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_attachment',
    );

    // Attachments when allowAttachments is false -> 403
    const noAttachmentsCaller = makeCaller({ policy: { allowAttachments: false } });
    const withAttachment = applyCallerDefaults(
      validateStandardWireEvent({
        title: 'T',
        body: 'B',
        attachments: [{ filename: 'pic.png', mimeType: 'image/png', contentBase64: 'AAAA' }],
      }),
      noAttachmentsCaller,
      NOW_MS,
    );
    assert.throws(
      () => authorizeEvent(withAttachment, noAttachmentsCaller),
      (err: unknown) => err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_attachment',
    );
  });

  it('monotonically upgrades sensitive to true when policy.requireSensitive is enabled', () => {
    const caller = makeCaller({ policy: { requireSensitive: true } });
    const canonical = applyCallerDefaults(
      validateStandardWireEvent({ title: 'T', body: 'B', sensitive: false }),
      caller,
      NOW_MS,
    );
    const forcedFalse = { ...canonical, sensitive: false };
    const result = authorizeEvent(forcedFalse, caller);
    assert.equal(result.event.sensitive, true);
  });

  it('enforces conversation, prompt, caller allowlists, and globalConfig allowlists', () => {
    const globalConfig = makeGlobalConfig();

    // Disabled conversation blocks clickBehavior: conversation, conversation override, and prompt
    const disabledConvCaller = makeCaller({ policy: { conversation: { enabled: false } } });
    for (const payload of [
      { title: 'T', body: 'B', clickBehavior: 'conversation' as const },
      { title: 'T', body: 'B', conversation: { project: 'ops' } },
      { title: 'T', body: 'B', prompt: 'run check' },
    ]) {
      const canonical = applyCallerDefaults(validateStandardWireEvent(payload), disabledConvCaller, NOW_MS);
      assert.throws(
        () => authorizeEvent(canonical, disabledConvCaller, globalConfig),
        (err: unknown) =>
          err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_conversation',
      );
    }

    // Operator default prompt is allowed when allowPrompt is false, while request prompt is rejected
    const restrictedConvCaller = makeCaller({
      policy: {
        conversation: {
          enabled: true,
          allowPrompt: false,
          allowedProjects: ['ops'],
          allowedModels: ['openai/gpt-5', 'anthropic/claude-sonnet'],
          allowedModeIds: ['agent', 'plan'],
        },
      },
      defaults: {
        clickBehavior: 'conversation',
        conversation: { project: 'ops', provider: 'openai/gpt-5', modeId: 'plan' },
        prompt: 'Investigate ops alert',
      },
    });

    const allowedDefaultPrompt = applyCallerDefaults(
      validateStandardWireEvent({ title: 'Ops alert', body: 'CPU high' }),
      restrictedConvCaller,
      NOW_MS,
    );
    const authorized = authorizeEvent(allowedDefaultPrompt, restrictedConvCaller, globalConfig);
    assert.equal(authorized.ok, true);
    assert.equal(authorized.event.customPrompt, false);
    assert.deepEqual(authorized.event.conversationTarget, {
      cwd: '/workspace/ops',
      project: 'ops',
      provider: 'openai/gpt-5',
      modeId: 'plan',
      thinkingOptionId: 'medium',
    });

    const rejectedCustomPrompt = applyCallerDefaults(
      validateStandardWireEvent({ title: 'Ops alert', body: 'CPU high', prompt: 'Custom override' }),
      restrictedConvCaller,
      NOW_MS,
    );
    assert.throws(
      () => authorizeEvent(rejectedCustomPrompt, restrictedConvCaller, globalConfig),
      (err: unknown) =>
        err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_conversation',
    );

    // Caller allowlist enforcement: disallowed project, model, modeId
    const promptAllowedCaller = makeCaller({
      policy: {
        conversation: {
          enabled: true,
          allowPrompt: true,
          allowedProjects: ['ops'],
          allowedModels: ['openai/gpt-5'],
          allowedModeIds: ['agent'],
        },
      },
    });

    for (const badOverride of [
      { project: 'billing' }, // disallowed by caller allowedProjects
      {}, // missing project when allowedProjects is configured
      { project: 'ops', provider: 'anthropic/claude-sonnet' }, // disallowed by caller allowedModels
      { project: 'ops', modeId: 'plan' }, // disallowed by caller allowedModeIds
    ]) {
      const canonical = applyCallerDefaults(
        validateStandardWireEvent({
          title: 'T',
          body: 'B',
          clickBehavior: 'conversation',
          conversation: badOverride,
        }),
        promptAllowedCaller,
        NOW_MS,
      );
      assert.throws(
        () => authorizeEvent(canonical, promptAllowedCaller, globalConfig),
        (err: unknown) =>
          err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_conversation',
        `expected 403 for caller override ${JSON.stringify(badOverride)}`,
      );
    }

    // Global config allowlists enforcement when caller itself has no per-caller project/model/modeId restrictions
    const openConvCaller = makeCaller({
      policy: { conversation: { enabled: true, allowPrompt: true } },
    });

    for (const badGlobalOverride of [
      { project: 'unknown-project' },
      { provider: 'unknown/model' },
      { provider: 'openai/gpt-5', modeId: 'ask' },
      { provider: 'openai/gpt-5', thinkingOptionId: 'ultra' },
      { provider: 'anthropic/claude-sonnet', thinkingOptionId: 'medium' },
    ]) {
      const canonical = applyCallerDefaults(
        validateStandardWireEvent({
          title: 'T',
          body: 'B',
          clickBehavior: 'conversation',
          conversation: badGlobalOverride,
        }),
        openConvCaller,
        NOW_MS,
      );
      assert.throws(
        () => authorizeEvent(canonical, openConvCaller, globalConfig),
        (err: unknown) =>
          err instanceof EventPolicyError && err.status === 403 && err.code === 'forbidden_conversation',
        `expected 403 for global override ${JSON.stringify(badGlobalOverride)}`,
      );
    }

    const validGlobalOverride = applyCallerDefaults(
      validateStandardWireEvent({
        title: 'T',
        body: 'B',
        clickBehavior: 'conversation',
        conversation: {
          project: 'billing',
          provider: 'anthropic/claude-sonnet',
          modeId: 'ask',
          thinkingOptionId: 'high',
        },
        prompt: 'Analyze billing trace',
      }),
      openConvCaller,
      NOW_MS,
    );
    const globalResult = authorizeEvent(validGlobalOverride, openConvCaller, globalConfig);
    assert.deepEqual(globalResult.event.conversationTarget, {
      cwd: '/workspace/billing',
      project: 'billing',
      provider: 'anthropic/claude-sonnet',
      modeId: 'ask',
      thinkingOptionId: 'high',
    });
  });
});
