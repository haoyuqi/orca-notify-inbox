import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

describe('host test harness', () => {
  it('runs in an isolated owner-only temporary directory', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-host-test-'));
    try {
      fs.chmodSync(stateDir, 0o700);
      const mode = fs.statSync(stateDir).mode & 0o777;
      assert.equal(mode, 0o700);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
