import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

describe('build, manifest, and pipeline e2e smoke', () => {
  it('imports compiled build output and default worker entrypoint from dist/', async () => {
    const distEntry = path.resolve('dist/index.js');
    const workerEntry = path.resolve('dist/worker/main.js');
    assert.equal(fs.existsSync(distEntry), true, 'Expected compiled dist/index.js to exist');
    assert.equal(fs.existsSync(workerEntry), true, 'Expected compiled dist/worker/main.js to exist');
    const mod = await import(`file://${distEntry}`);
    const meta = mod.getPluginMetadata();
    assert.equal(meta.id, 'notify-inbox');
    assert.equal(meta.version, '0.1.0');

    const workerMod = await import(`file://${workerEntry}`);
    assert.equal(typeof workerMod.default, 'function');
  });

  it('passes release dry-run CLI against the repository manifest, license, and file allowlist', () => {
    const raw = execFileSync('node', ['scripts/release-dry-run.mjs', '--tag', 'v0.1.0'], {
      encoding: 'utf8',
    });
    const result = JSON.parse(raw) as {
      ok: boolean;
      manifestId: string | null;
      externalWrites: boolean;
      files: string[];
      errors: string[];
    };
    assert.equal(result.ok, true, result.errors.join('; '));
    assert.equal(result.manifestId, 'notify-inbox');
    assert.equal(result.externalWrites, false);
    assert.ok(result.files.includes('orca-plugin.json'));
    assert.ok(result.files.includes('panel/index.html'));
    assert.ok(result.files.includes('dist/worker/main.js'));
  });
});
