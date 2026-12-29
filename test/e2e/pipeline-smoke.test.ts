import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

describe('build and pipeline e2e smoke', () => {
  it('imports compiled build output from dist/index.js', async () => {
    const distEntry = path.resolve('dist/index.js');
    if (!fs.existsSync(distEntry)) {
      execFileSync('npm', ['run', 'build'], { stdio: 'pipe' });
    }
    const mod = await import(`file://${distEntry}`);
    const meta = mod.getPluginMetadata();
    assert.equal(meta.id, 'notify-inbox');
    assert.equal(meta.version, '0.1.0');
  });
});
