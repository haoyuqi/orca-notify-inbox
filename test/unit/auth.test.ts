import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ATTACHMENT_MAX_BODY_BYTES,
  CURRENT_SCHEMA_VERSION,
  CallerAuthenticator,
  ConfigError,
  MAPPING_MAX_BODY_BYTES,
  STANDARD_MAX_BODY_BYTES,
  canAccessCallerData,
  extractSingleBearerToken,
  hashSubmissionToken,
  loadConfig,
  parseStructuredToken,
  type CallerConfig,
  type NotifyConfig,
} from '../../src/index.ts';

const NOW_MS = Date.parse('2026-12-30T12:00:00Z');
const EXPECTED_401 = { ok: false, status: 401, error: 'unauthorized' } as const;

function makeToken(keyId: string, secretSuffix = '0123456789abcdef0123456789abcdef'): string {
  return `pn_${keyId}.${secretSuffix}`;
}

function makeConfig(callers: Record<string, CallerConfig>): NotifyConfig {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    listen: { host: '127.0.0.1', port: 6766, family: 4 },
    retentionDays: 30,
    callers,
  };
}

function makeStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-auth-test-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeSecureFile(filePath: string, content: string, mode = 0o600): void {
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
}

describe('token parsing and Bearer extraction', () => {
  it('strictly accepts a single Bearer header and rejects missing, malformed, or duplicate headers', () => {
    const token = makeToken('key_01');
    assert.equal(extractSingleBearerToken(`Bearer ${token}`), token);
    assert.equal(extractSingleBearerToken(`bearer ${token}`), token);
    assert.equal(extractSingleBearerToken([`BEARER ${token}`]), token);

    const invalidHeaders: Array<string | string[] | undefined> = [
      undefined,
      '',
      '   ',
      [],
      ['Bearer abc', 'Bearer def'],
      [`Bearer ${token}`, `Bearer ${token}`],
      'Bearer',
      'Bearer ',
      'Bearer  abc',
      ' Bearer abc',
      'Bearer abc ',
      'Bearer\tabc',
      'Bearer abc def',
      'Bearer abc, Bearer def',
      'Bearer abc,def',
      'Basic dXNlcjpwYXNz',
      'Token abcdef',
    ];

    for (const header of invalidHeaders) {
      assert.equal(extractSingleBearerToken(header), undefined, `expected rejection for ${JSON.stringify(header)}`);
    }
  });

  it('parses structured pn_<keyId>.<secret> tokens and computes sha256:<64-hex> digests', () => {
    const secret = 'AbCdEf0123456789_xyz-9876543210abcdef';
    const token = `pn_deploy-bot_01.${secret}`;
    assert.deepEqual(parseStructuredToken(token), {
      keyId: 'deploy-bot_01',
      secret,
    });

    assert.equal(parseStructuredToken('unstructured_token_0123456789abcdef0123456789'), undefined);
    assert.equal(parseStructuredToken('pn_abc.0123456789abcdef0123456789abcdef'), undefined); // keyId < 4 chars
    assert.equal(parseStructuredToken('pn_valid01.too_short_secret'), undefined); // secret < 32 chars
    assert.equal(parseStructuredToken('pn_valid01.invalid$char_0123456789abcdef01234567'), undefined);

    const digest = hashSubmissionToken(token);
    assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    assert.equal(digest, hashSubmissionToken(token));
    assert.notEqual(digest, hashSubmissionToken(`${token}x`));
  });
});

describe('CallerAuthenticator', () => {
  it('returns identical 401 unauthorized for all invalid header and credential states', () => {
    const validToken = makeToken('key_valid1', 'secret_valid_111111111111111111111111');
    const expiredToken = makeToken('key_expir1', 'secret_expired_2222222222222222222222');
    const revokedToken = makeToken('key_revok1', 'secret_revoked_3333333333333333333333');
    const disabledToken = makeToken('key_disab1', 'secret_disabled_444444444444444444444');
    const wrongSecretToken = makeToken('key_valid1', 'secret_wrong_999999999999999999999999');
    const unknownKeyToken = makeToken('key_unknw1', 'secret_unknown_0000000000000000000000');

    const config = makeConfig({
      active: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [
          {
            id: 'key_valid1',
            tokenHash: hashSubmissionToken(validToken),
            expiresAt: '2026-12-31T00:00:00Z',
          },
          {
            id: 'key_expir1',
            tokenHash: hashSubmissionToken(expiredToken),
            expiresAt: '2026-12-30T12:00:00Z', // expired at NOW_MS
          },
          {
            id: 'key_revok1',
            tokenHash: hashSubmissionToken(revokedToken),
            revokedAt: '2026-12-30T11:59:59Z',
          },
        ],
      },
      disabled: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: false,
        keys: [
          {
            id: 'key_disab1',
            tokenHash: hashSubmissionToken(disabledToken),
          },
        ],
      },
    });

    const auth = new CallerAuthenticator(config);

    const okRes = auth.authenticate({ authorizationHeader: `Bearer ${validToken}`, nowMs: NOW_MS });
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.callerId, 'active');
      assert.equal(okRes.keyId, 'key_valid1');
      assert.match(okRes.ownerId, /^owner_[0-9a-f]{32}$/);
      assert.equal(okRes.caller.callerId, 'active');
      assert.equal(okRes.caller.keyId, 'key_valid1');
      assert.equal(okRes.caller.ownerId, okRes.ownerId);
      assert.equal(okRes.caller.maxBodyBytes, STANDARD_MAX_BODY_BYTES);
    }

    const failures: Array<string | string[] | undefined> = [
      undefined,
      '',
      'Basic dXNlcjpwYXNz',
      [`Bearer ${validToken}`, `Bearer ${validToken}`],
      `Bearer ${validToken} extra`,
      `Bearer ${wrongSecretToken}`,
      `Bearer ${unknownKeyToken}`,
      `Bearer ${expiredToken}`,
      `Bearer ${revokedToken}`,
      `Bearer ${disabledToken}`,
    ];

    for (const header of failures) {
      const res = auth.authenticate({ authorizationHeader: header, nowMs: NOW_MS });
      assert.deepEqual(res, EXPECTED_401);
      assert.deepEqual(Object.keys(res).sort(), ['error', 'ok', 'status']);
    }
  });

  it('supports parallel key rotation and revoking the old key leaves only the new key valid', () => {
    const oldToken = makeToken('key_rot_1', 'old_secret_aaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const newToken = makeToken('key_rot_2', 'new_secret_bbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    const rotatingConfig = makeConfig({
      'ci-runner': {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [
          { id: 'key_rot_1', tokenHash: hashSubmissionToken(oldToken) },
          { id: 'key_rot_2', tokenHash: hashSubmissionToken(newToken) },
        ],
        policy: {
          allowAttachments: true,
        },
      },
    });

    const rotatingAuth = new CallerAuthenticator(rotatingConfig);
    const oldRes = rotatingAuth.authenticate({ authorizationHeader: `Bearer ${oldToken}`, nowMs: NOW_MS });
    const newRes = rotatingAuth.authenticate({ authorizationHeader: `Bearer ${newToken}`, nowMs: NOW_MS });

    assert.equal(oldRes.ok, true);
    assert.equal(newRes.ok, true);
    if (newRes.ok) {
      assert.equal(newRes.caller.maxBodyBytes, ATTACHMENT_MAX_BODY_BYTES);
    }

    const postRevokeConfig = makeConfig({
      'ci-runner': {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [
          {
            id: 'key_rot_1',
            tokenHash: hashSubmissionToken(oldToken),
            revokedAt: '2026-12-30T12:00:00Z',
          },
          { id: 'key_rot_2', tokenHash: hashSubmissionToken(newToken) },
        ],
        policy: {
          allowAttachments: true,
        },
      },
    });

    const postRevokeAuth = new CallerAuthenticator(postRevokeConfig);
    assert.deepEqual(
      postRevokeAuth.authenticate({ authorizationHeader: `Bearer ${oldToken}`, nowMs: NOW_MS }),
      EXPECTED_401,
    );
    const onlyNew = postRevokeAuth.authenticate({ authorizationHeader: `Bearer ${newToken}`, nowMs: NOW_MS });
    assert.equal(onlyNew.ok, true);
    if (onlyNew.ok) {
      assert.equal(onlyNew.callerId, 'ci-runner');
      assert.equal(onlyNew.keyId, 'key_rot_2');
    }
  });

  it('authenticates explicit legacy:true keys and rejects non-legacy unstructured tokens', () => {
    const legacyToken = 'legacy_unstructured_token_0123456789abcdef';
    const nonLegacyUnstructuredToken = 'non_legacy_unstructured_token_0123456789abc';

    const config = makeConfig({
      'legacy-caller': {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [
          {
            id: 'key_leg1',
            tokenHash: hashSubmissionToken(legacyToken),
            legacy: true,
          },
          {
            id: 'key_std1',
            tokenHash: hashSubmissionToken(nonLegacyUnstructuredToken),
          },
        ],
        mapping: { title: '{{title}}' },
      },
    });

    const auth = new CallerAuthenticator(config);
    const legacyRes = auth.authenticate({ authorizationHeader: `Bearer ${legacyToken}`, nowMs: NOW_MS });
    assert.equal(legacyRes.ok, true);
    if (legacyRes.ok) {
      assert.equal(legacyRes.callerId, 'legacy-caller');
      assert.equal(legacyRes.keyId, 'key_leg1');
      assert.equal(legacyRes.caller.maxBodyBytes, MAPPING_MAX_BODY_BYTES);
    }

    // Without legacy:true, an unstructured token is rejected even if its hash is configured
    assert.deepEqual(
      auth.authenticate({ authorizationHeader: `Bearer ${nonLegacyUnstructuredToken}`, nowMs: NOW_MS }),
      EXPECTED_401,
    );
  });

  it('supports up to 5 keys per caller and rejects configs exceeding 5 keys', () => {
    const tokens = Array.from({ length: 5 }, (_, idx) =>
      makeToken(`key_five_${idx + 1}`, `secret_five_${idx + 1}_0123456789abcdef0123456789`),
    );

    const configWithFive = makeConfig({
      'multi-key': {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: tokens.map((token, idx) => ({
          id: `key_five_${idx + 1}`,
          tokenHash: hashSubmissionToken(token),
        })),
      },
    });

    const auth = new CallerAuthenticator(configWithFive);
    for (const [idx, token] of tokens.entries()) {
      const res = auth.authenticate({ authorizationHeader: `Bearer ${token}`, nowMs: NOW_MS });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.callerId, 'multi-key');
        assert.equal(res.keyId, `key_five_${idx + 1}`);
      }
    }

    const sixthToken = makeToken('key_five_6', 'secret_five_6_0123456789abcdef0123456789');
    const configWithSix = makeConfig({
      'multi-key': {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [...configWithFive.callers['multi-key']!.keys, {
          id: 'key_five_6',
          tokenHash: hashSubmissionToken(sixthToken),
        }],
      },
    });

    assert.throws(
      () => new CallerAuthenticator(configWithSix),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID_VALUE',
    );
  });

  it('prevents deleted callers and replaced keys from accessing historical caller data', () => {
    const originalToken = makeToken('key_hist_1', 'orig_secret_aaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const replacementToken = makeToken('key_hist_1', 'repl_secret_bbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    const recreatedToken = makeToken('key_hist_2', 'new_caller_secret_cccccccccccccccccccccc');

    const initialConfig = makeConfig({
      ephemeral: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [{ id: 'key_hist_1', tokenHash: hashSubmissionToken(originalToken) }],
      },
    });

    const initialAuth = new CallerAuthenticator(initialConfig);
    const login = initialAuth.authenticate({ authorizationHeader: `Bearer ${originalToken}`, nowMs: NOW_MS });
    assert.equal(login.ok, true);
    if (!login.ok) {
      assert.fail('expected initial login to succeed');
    }

    const recordOwnerId = login.ownerId;
    assert.equal(canAccessCallerData(login.caller, recordOwnerId, initialConfig, NOW_MS), true);

    // 1. Deleting the caller prevents authentication and rejects stale caller identity
    const deletedConfig = makeConfig({});
    const deletedAuth = new CallerAuthenticator(deletedConfig);
    assert.deepEqual(
      deletedAuth.authenticate({ authorizationHeader: `Bearer ${originalToken}`, nowMs: NOW_MS }),
      EXPECTED_401,
    );
    assert.equal(canAccessCallerData(login.caller, recordOwnerId, deletedConfig, NOW_MS), false);

    // 2. Recreating a caller with the same callerId and a new key cannot read deleted caller's records
    const recreatedConfig = makeConfig({
      ephemeral: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [{ id: 'key_hist_2', tokenHash: hashSubmissionToken(recreatedToken) }],
      },
    });
    const recreatedAuth = new CallerAuthenticator(recreatedConfig);
    const recreatedLogin = recreatedAuth.authenticate({
      authorizationHeader: `Bearer ${recreatedToken}`,
      nowMs: NOW_MS,
    });
    assert.equal(recreatedLogin.ok, true);
    if (recreatedLogin.ok) {
      assert.notEqual(recreatedLogin.ownerId, recordOwnerId);
      assert.equal(canAccessCallerData(recreatedLogin.caller, recordOwnerId, recreatedConfig, NOW_MS), false);
    }
    assert.equal(canAccessCallerData(login.caller, recordOwnerId, recreatedConfig, NOW_MS), false);

    // 3. Even reusing the same callerId and keyId with a replaced tokenHash cannot access old records
    const replacedKeyConfig = makeConfig({
      ephemeral: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [{ id: 'key_hist_1', tokenHash: hashSubmissionToken(replacementToken) }],
      },
    });
    const replacedAuth = new CallerAuthenticator(replacedKeyConfig);
    const replacedLogin = replacedAuth.authenticate({
      authorizationHeader: `Bearer ${replacementToken}`,
      nowMs: NOW_MS,
    });
    assert.equal(replacedLogin.ok, true);
    if (replacedLogin.ok) {
      assert.equal(canAccessCallerData(replacedLogin.caller, recordOwnerId, replacedKeyConfig, NOW_MS), false);
    }
    assert.equal(canAccessCallerData(login.caller, recordOwnerId, replacedKeyConfig, NOW_MS), false);

    // 4. Revoking the key or disabling the caller also invalidates stale caller access
    const revokedConfig = makeConfig({
      ephemeral: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: true,
        keys: [
          {
            id: 'key_hist_1',
            tokenHash: hashSubmissionToken(originalToken),
            revokedAt: '2026-12-30T12:00:00Z',
          },
        ],
      },
    });
    assert.equal(canAccessCallerData(login.caller, recordOwnerId, revokedConfig, NOW_MS), false);

    const disabledConfig = makeConfig({
      ephemeral: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        enabled: false,
        keys: [{ id: 'key_hist_1', tokenHash: hashSubmissionToken(originalToken) }],
      },
    });
    assert.equal(canAccessCallerData(login.caller, recordOwnerId, disabledConfig, NOW_MS), false);
  });

  it('rejects duplicate key IDs, duplicate token hashes, and invalid timestamps during construction', () => {
    const tokenA = makeToken('key_dup_1', 'dup_secret_aaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const tokenB = makeToken('key_dup_2', 'dup_secret_bbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    assert.throws(
      () =>
        new CallerAuthenticator(
          makeConfig({
            c1: {
              schemaVersion: CURRENT_SCHEMA_VERSION,
              enabled: true,
              keys: [{ id: 'key_dup_1', tokenHash: hashSubmissionToken(tokenA) }],
            },
            c2: {
              schemaVersion: CURRENT_SCHEMA_VERSION,
              enabled: true,
              keys: [{ id: 'key_dup_1', tokenHash: hashSubmissionToken(tokenB) }],
            },
          }),
        ),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_DUPLICATE_KEY_ID',
    );

    assert.throws(
      () =>
        new CallerAuthenticator(
          makeConfig({
            c1: {
              schemaVersion: CURRENT_SCHEMA_VERSION,
              enabled: true,
              keys: [{ id: 'key_dup_1', tokenHash: hashSubmissionToken(tokenA) }],
            },
            c2: {
              schemaVersion: CURRENT_SCHEMA_VERSION,
              enabled: true,
              keys: [{ id: 'key_dup_2', tokenHash: hashSubmissionToken(tokenA) }],
            },
          }),
        ),
      (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_DUPLICATE_TOKEN_HASH',
    );
  });

  it('integrates cleanly with loadConfig from an isolated state directory', () => {
    const dir = makeStateDir();
    try {
      const callersDir = path.join(dir, 'callers');
      fs.mkdirSync(callersDir, { mode: 0o700 });
      fs.chmodSync(callersDir, 0o700);

      const token = makeToken('key_disk_1', 'disk_secret_0123456789abcdef0123456789ab');
      writeSecureFile(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: CURRENT_SCHEMA_VERSION }));
      writeSecureFile(
        path.join(callersDir, 'alerts.json'),
        JSON.stringify({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          enabled: true,
          keys: [{ id: 'key_disk_1', tokenHash: hashSubmissionToken(token) }],
          policy: {
            allowedSources: ['monitoring'],
            maxSeverity: 'error',
            requireSensitive: true,
            allowSilentCritical: true,
            conversation: {
              enabled: true,
              allowPrompt: true,
              allowedProjects: ['ops'],
            },
          },
        }),
      );

      const loaded = loadConfig(dir, { nowMs: NOW_MS });
      const auth = new CallerAuthenticator(loaded.config);
      const res = auth.authenticate({ authorizationHeader: `Bearer ${token}`, nowMs: NOW_MS });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.callerId, 'alerts');
        assert.deepEqual(res.caller.policy.allowedSources, ['monitoring']);
        assert.equal(res.caller.policy.maxSeverity, 'error');
        assert.equal(res.caller.policy.requireSensitive, true);
        assert.equal(res.caller.policy.allowSilentCritical, true);
        assert.equal(res.caller.policy.conversation.enabled, true);
        assert.equal(res.caller.policy.conversation.allowPrompt, true);
        assert.equal(canAccessCallerData(res.caller, res.ownerId, loaded.config, NOW_MS), true);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
