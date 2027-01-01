import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runReleaseDryRun } from './release-dry-run.mjs';

const VALID_MIT_LICENSE = `MIT License

Copyright (c) 2026 haoyuqi

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction.
`;

function createFixture(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oai-release-dry-run-'));
  const pkg = {
    name: 'orca-notify-inbox',
    version: '0.1.0',
    license: 'MIT',
    files: ['orca-plugin.json', 'LICENSE', 'README.md', 'dist/'],
    ...overrides.pkg,
  };
  const manifest = {
    manifestFormat: 2,
    id: 'notify-inbox',
    name: 'Orca Notify Inbox',
    version: '0.1.0',
    license: 'MIT',
    ...overrides.manifest,
  };

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  if (overrides.omitManifest !== true) {
    fs.writeFileSync(path.join(dir, 'orca-plugin.json'), JSON.stringify(manifest, null, 2));
  }
  if (overrides.omitLicense !== true) {
    fs.writeFileSync(path.join(dir, 'LICENSE'), overrides.licenseText ?? VALID_MIT_LICENSE);
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# Orca Notify Inbox\n');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'index.js'), 'export const ok = true;\n');
  return dir;
}

describe('release dry-run validator', () => {
  it('passes for a valid release tree and reports no external writes', () => {
    const dir = createFixture();
    try {
      const result = runReleaseDryRun({ rootDir: dir, tag: 'v0.1.0' });
      assert.equal(result.ok, true, result.errors.join('; '));
      assert.equal(result.tag, 'v0.1.0');
      assert.equal(result.manifestId, 'notify-inbox');
      assert.equal(result.externalWrites, false);
      assert.deepEqual(result.files, ['LICENSE', 'README.md', 'dist/index.js', 'orca-plugin.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing orca-plugin.json (fail-closed)', () => {
    const dir = createFixture({ omitManifest: true });
    try {
      const result = runReleaseDryRun({ rootDir: dir, tag: 'v0.1.0' });
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('orca-plugin.json')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects mismatched tag and version or invalid SemVer tag', () => {
    const dir = createFixture();
    try {
      const mismatch = runReleaseDryRun({ rootDir: dir, tag: 'v0.2.0' });
      assert.equal(mismatch.ok, false);
      assert.ok(mismatch.errors.some((e) => e.includes('Version mismatch')));

      const badTag = runReleaseDryRun({ rootDir: dir, tag: 'release-0.1.0' });
      assert.equal(badTag.ok, false);
      assert.ok(badTag.errors.some((e) => e.includes('Invalid SemVer')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects reserved orca- plugin id prefix and wrong manifestFormat', () => {
    const dir = createFixture({
      manifest: { manifestFormat: 1, id: 'orca-notify-inbox', publisher: 'stablyai' },
    });
    try {
      const result = runReleaseDryRun({ rootDir: dir, tag: 'v0.1.0' });
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('manifestFormat')));
      assert.ok(result.errors.some((e) => e.includes('reserved prefix "orca-"')));
      assert.ok(result.errors.some((e) => e.includes('reserved name')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects forbidden binary/font files, symlinks, and sensitive files in allowlist', () => {
    const dir = createFixture();
    try {
      fs.writeFileSync(path.join(dir, 'dist', 'font.ttf'), 'fake');
      fs.writeFileSync(path.join(dir, 'dist', '.env'), 'SECRET=1');
      fs.symlinkSync(path.join(dir, 'README.md'), path.join(dir, 'dist', 'link.md'));

      const result = runReleaseDryRun({ rootDir: dir, tag: 'v0.1.0' });
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('Forbidden file type') && e.includes('.ttf')));
      assert.ok(result.errors.some((e) => e.includes('Sensitive file') && e.includes('.env')));
      assert.ok(result.errors.some((e) => e.includes('Forbidden symlink')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing or non-MIT LICENSE', () => {
    const dir = createFixture({ licenseText: 'All rights reserved.' });
    try {
      const result = runReleaseDryRun({ rootDir: dir, tag: 'v0.1.0' });
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('MIT License')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing manifest main entrypoint or panel entry in a clean checkout without build', () => {
    const dir = createFixture({
      pkg: {
        files: ['orca-plugin.json', 'LICENSE', 'README.md', 'dist/'],
      },
      manifest: {
        manifestVersion: 2,
        execution: 'trusted-worker',
        main: 'dist/worker/main.js',
        contributes: {
          panels: [{ id: 'inbox', entry: 'panel/index.html' }],
        },
      },
    });
    try {
      const result = runReleaseDryRun({ rootDir: dir, tag: 'v0.1.0' });
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes('dist/worker/main.js')));
      assert.ok(result.errors.some((e) => e.includes('panel/index.html')));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
