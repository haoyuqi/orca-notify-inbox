import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ConfigError,
  MAX_CALLERS,
  MAX_CONFIG_FILE_BYTES,
  loadConfig,
  normalizeRemoteAddress,
  parsePrivateListenHost,
  parseStrictJson,
} from '../../src/index.ts';

function fakeHash(seed: string): string {
  return `sha256:${seed.padEnd(64, '0').slice(0, 64)}`;
}

function makeStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-config-test-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeSecureFile(filePath: string, content: string, mode = 0o600): void {
  fs.writeFileSync(filePath, content, { mode });
  fs.chmodSync(filePath, mode);
}

describe('strict JSON and private listen address', () => {
  it('rejects duplicate keys and __proto__', () => {
    assert.throws(() => parseStrictJson('{"a":1,"a":2}'), { name: 'StrictJsonError', kind: 'duplicate_key' });
    assert.throws(() => parseStrictJson('{"__proto__":{"polluted":true}}'), {
      name: 'StrictJsonError',
      kind: 'forbidden_key',
    });
  });

  it('accepts private IPv4/IPv6 literals and rejects wildcards, hostnames, and public IPs', () => {
    assert.deepEqual(parsePrivateListenHost('127.0.0.1'), { host: '127.0.0.1', family: 4 });
    assert.deepEqual(parsePrivateListenHost('10.1.2.3'), { host: '10.1.2.3', family: 4 });
    assert.deepEqual(parsePrivateListenHost('172.16.0.1'), { host: '172.16.0.1', family: 4 });
    assert.deepEqual(parsePrivateListenHost('192.168.1.5'), { host: '192.168.1.5', family: 4 });
    assert.deepEqual(parsePrivateListenHost('100.64.1.9'), { host: '100.64.1.9', family: 4 });
    assert.deepEqual(parsePrivateListenHost('::1'), { host: '::1', family: 6 });
    assert.deepEqual(parsePrivateListenHost('fd12::1'), { host: 'fd12::1', family: 6 });

    for (const bad of ['0.0.0.0', '::', 'localhost', '8.8.8.8', '169.254.1.1', 'fe80::1', '::ffff:127.0.0.1', ' 127.0.0.1']) {
      assert.equal(parsePrivateListenHost(bad), undefined, `expected ${bad} to be rejected`);
    }

    assert.equal(normalizeRemoteAddress('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(normalizeRemoteAddress('fe80::1%eth0'), 'fe80::1');
  });
});

describe('config loader (schemaVersion 2)', () => {
  it('loads valid global config and caller files (0600 and 0400) with defaults and overrides', () => {
    const dir = makeStateDir();
    try {
      const callersDir = path.join(dir, 'callers');
      fs.mkdirSync(callersDir, { mode: 0o700 });
      fs.chmodSync(callersDir, 0o700);

      writeSecureFile(
        path.join(dir, 'config.json'),
        JSON.stringify({
          schemaVersion: 2,
          listen: { host: '127.0.0.1', port: 6766 },
          retentionDays: 45,
          conversation: {
            cwd: '/workspace/default-app',
            provider: 'openai/gpt-5',
            modeId: 'agent',
          },
          conversationOverrides: {
            projects: {
              ops: '/workspace/ops-repo',
            },
            models: {
              'openai/gpt-5': { modeIds: ['agent'], thinkingOptionIds: ['high'] },
            },
          },
        }),
        0o400,
      );

      writeSecureFile(
        path.join(callersDir, 'backup-cron.json'),
        JSON.stringify({
          schemaVersion: 2,
          enabled: true,
          keys: [
            {
              id: 'key_0001',
              tokenHash: fakeHash('a1b2c3'),
              expiresAt: '2099-01-01T00:00:00Z',
            },
          ],
          policy: {
            allowedSources: ['backup'],
            allowedAttachmentTypes: ['image/png', 'application/pdf'],
            maxSeverity: 'critical',
            requireSensitive: true,
            conversation: {
              enabled: true,
              allowPrompt: true,
              allowedProjects: ['ops'],
            },
          },
          defaults: {
            source: 'backup',
            severity: 'warning',
            tags: ['nightly'],
            clickBehavior: 'details',
          },
        }),
        0o600,
      );

      const loaded = loadConfig(dir, { nowMs: Date.parse('2026-12-29T00:00:00Z') });
      assert.equal(loaded.shouldListen, true);
      assert.equal(loaded.usableKeyCount, 1);
      assert.equal(loaded.callerCount, 1);
      assert.equal(loaded.config.retentionDays, 45);
      assert.equal(loaded.config.listen.host, '127.0.0.1');
      assert.equal(loaded.config.conversation?.cwd, '/workspace/default-app');
      assert.equal(loaded.config.conversationOverrides?.projects?.ops, '/workspace/ops-repo');
    } finally {
      fs.chmodSync(path.join(dir, 'config.json'), 0o600);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects insecure directory/file permissions and symlinks', () => {
    const dir = makeStateDir();
    try {
      writeSecureFile(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: 2 }));

      // Insecure state dir (0755)
      fs.chmodSync(dir, 0o755);
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INSECURE_PERMISSIONS');
      fs.chmodSync(dir, 0o700);

      // Insecure config.json (0644)
      fs.chmodSync(path.join(dir, 'config.json'), 0o644);
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INSECURE_PERMISSIONS');
      fs.chmodSync(path.join(dir, 'config.json'), 0o600);

      // Symlinked config.json
      const target = path.join(dir, 'real-config.json');
      fs.renameSync(path.join(dir, 'config.json'), target);
      fs.symlinkSync(target, path.join(dir, 'config.json'));
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_SYMLINK_REJECTED');
      fs.unlinkSync(path.join(dir, 'config.json'));
      fs.renameSync(target, path.join(dir, 'config.json'));

      // Symlinked caller file
      const callersDir = path.join(dir, 'callers');
      fs.mkdirSync(callersDir, { mode: 0o700 });
      fs.chmodSync(callersDir, 0o700);
      const extCaller = path.join(dir, 'ext.json');
      writeSecureFile(extCaller, JSON.stringify({ schemaVersion: 2, keys: [] }));
      fs.symlinkSync(extCaller, path.join(callersDir, 'linked.json'));
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_SYMLINK_REJECTED');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects files over 64 KiB and more than 128 callers', () => {
    const dir = makeStateDir();
    try {
      const oversized = `{"schemaVersion":2,"listen":{"host":"127.0.0.1"}}${' '.repeat(MAX_CONFIG_FILE_BYTES)}`;
      writeSecureFile(path.join(dir, 'config.json'), oversized);
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_FILE_TOO_LARGE');

      writeSecureFile(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: 2 }));
      const callersDir = path.join(dir, 'callers');
      fs.mkdirSync(callersDir, { mode: 0o700 });
      fs.chmodSync(callersDir, 0o700);
      for (let i = 0; i <= MAX_CALLERS; i += 1) {
        writeSecureFile(
          path.join(callersDir, `caller-${i}.json`),
          JSON.stringify({ schemaVersion: 2, keys: [] }),
        );
      }
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_TOO_MANY_CALLERS');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects unknown fields, duplicate keys, invalid versions, and dangerous paths', () => {
    const dir = makeStateDir();
    try {
      // Invalid version (schemaVersion 1)
      writeSecureFile(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: 1 }));
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID_VERSION');

      // Unknown field
      writeSecureFile(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: 2, extra: true }));
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_UNKNOWN_FIELD');

      // Duplicate key
      writeSecureFile(path.join(dir, 'config.json'), '{"schemaVersion":2,"retentionDays":10,"retentionDays":20}');
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_DUPLICATE_FIELD');

      // Dangerous paths: traversal, relative, and root
      for (const badPath of ['../secret', 'relative/dir', '/workspace/../etc', '/']) {
        writeSecureFile(
          path.join(dir, 'config.json'),
          JSON.stringify({
            schemaVersion: 2,
            conversation: { cwd: badPath, provider: 'openai/gpt-5' },
          }),
        );
        assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_DANGEROUS_PATH');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sets shouldListen=false when no usable keys exist (missing callers, disabled, expired, or revoked)', () => {
    const dir = makeStateDir();
    const nowMs = Date.parse('2026-12-29T12:00:00Z');
    try {
      writeSecureFile(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: 2 }));
      assert.equal(loadConfig(dir, { nowMs }).shouldListen, false);

      const callersDir = path.join(dir, 'callers');
      fs.mkdirSync(callersDir, { mode: 0o700 });
      fs.chmodSync(callersDir, 0o700);

      writeSecureFile(
        path.join(callersDir, 'disabled.json'),
        JSON.stringify({
          schemaVersion: 2,
          enabled: false,
          keys: [{ id: 'key_dis1', tokenHash: fakeHash('1111') }],
        }),
      );
      writeSecureFile(
        path.join(callersDir, 'expired-and-revoked.json'),
        JSON.stringify({
          schemaVersion: 2,
          enabled: true,
          keys: [
            { id: 'key_exp1', tokenHash: fakeHash('2222'), expiresAt: '2026-12-29T11:00:00Z' },
            { id: 'key_rev1', tokenHash: fakeHash('3333'), revokedAt: '2026-12-29T10:00:00Z' },
          ],
        }),
      );

      const res = loadConfig(dir, { nowMs });
      assert.equal(res.callerCount, 2);
      assert.equal(res.usableKeyCount, 0);
      assert.equal(res.shouldListen, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects duplicate key IDs, duplicate token hashes, and mapping + allowPrompt', () => {
    const dir = makeStateDir();
    try {
      writeSecureFile(path.join(dir, 'config.json'), JSON.stringify({ schemaVersion: 2 }));
      const callersDir = path.join(dir, 'callers');
      fs.mkdirSync(callersDir, { mode: 0o700 });
      fs.chmodSync(callersDir, 0o700);

      writeSecureFile(
        path.join(callersDir, 'c1.json'),
        JSON.stringify({
          schemaVersion: 2,
          keys: [{ id: 'key_same', tokenHash: fakeHash('aaaa') }],
        }),
      );
      writeSecureFile(
        path.join(callersDir, 'c2.json'),
        JSON.stringify({
          schemaVersion: 2,
          keys: [{ id: 'key_same', tokenHash: fakeHash('bbbb') }],
        }),
      );
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_DUPLICATE_KEY_ID');

      writeSecureFile(
        path.join(callersDir, 'c2.json'),
        JSON.stringify({
          schemaVersion: 2,
          keys: [{ id: 'key_diff', tokenHash: fakeHash('aaaa') }],
        }),
      );
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_DUPLICATE_TOKEN_HASH');

      fs.unlinkSync(path.join(callersDir, 'c2.json'));
      writeSecureFile(
        path.join(callersDir, 'c1.json'),
        JSON.stringify({
          schemaVersion: 2,
          keys: [{ id: 'key_map1', tokenHash: fakeHash('cccc') }],
          policy: { conversation: { enabled: true, allowPrompt: true } },
          mapping: { title: '{{title}}' },
        }),
      );
      assert.throws(() => loadConfig(dir), (err: unknown) => err instanceof ConfigError && err.code === 'CONFIG_INVALID_VALUE');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
