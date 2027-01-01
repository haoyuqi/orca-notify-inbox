import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SEMVER_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const PLUGIN_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const RESERVED_PUBLISHERS = new Set(['stablyai', 'official', 'anthropic', 'openai', 'github']);
const FORBIDDEN_EXTENSIONS = new Set([
  '.node',
  '.so',
  '.dylib',
  '.dll',
  '.exe',
  '.bin',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.ttf',
  '.otf',
]);
const SENSITIVE_BASENAMES = new Set(['.env', 'config.json']);
const SENSITIVE_EXTENSIONS = new Set(['.sqlite', '.sqlite-wal', '.sqlite-shm', '.db', '.key', '.pem']);
const REQUIRED_ALLOWLIST_ENTRIES = ['orca-plugin.json', 'LICENSE', 'README.md'];

function readJsonFile(filePath, label, errors) {
  if (!fs.existsSync(filePath)) {
    errors.push(`Missing required ${label}: ${path.basename(filePath)}`);
    return null;
  }
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    errors.push(`${label} must be a regular file: ${path.basename(filePath)}`);
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`${label} must be a JSON object`);
      return null;
    }
    return parsed;
  } catch (err) {
    errors.push(`Invalid JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function collectAllowlistFiles(rootDir, entries, errors) {
  const collected = [];

  function walk(absPath, relPath) {
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink()) {
      errors.push(`Forbidden symlink in release allowlist: ${relPath}`);
      return;
    }
    if (stat.isDirectory()) {
      const children = fs.readdirSync(absPath).sort();
      for (const child of children) {
        walk(path.join(absPath, child), path.posix.join(relPath, child));
      }
      return;
    }
    if (!stat.isFile()) {
      errors.push(`Unsupported non-regular file in release allowlist: ${relPath}`);
      return;
    }

    const base = path.posix.basename(relPath);
    const ext = path.posix.extname(base).toLowerCase();
    if (FORBIDDEN_EXTENSIONS.has(ext)) {
      errors.push(`Forbidden file type in release allowlist (${ext}): ${relPath}`);
    }
    if (
      SENSITIVE_BASENAMES.has(base) ||
      base.startsWith('.env.') ||
      SENSITIVE_EXTENSIONS.has(ext)
    ) {
      errors.push(`Sensitive file matched in release allowlist: ${relPath}`);
    }
    collected.push(relPath);
  }

  for (const rawEntry of entries) {
    if (typeof rawEntry !== 'string' || rawEntry.trim() === '') {
      errors.push('Every entry in package.json "files" must be a non-empty string');
      continue;
    }
    const normalized = rawEntry.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized.startsWith('/') || normalized.split('/').includes('..')) {
      errors.push(`Unsafe path in package.json "files": ${rawEntry}`);
      continue;
    }
    const targetPath = path.join(rootDir, normalized);
    if (!fs.existsSync(targetPath)) {
      errors.push(`Allowlisted path does not exist: ${rawEntry}`);
      continue;
    }
    walk(targetPath, normalized);
  }

  return Array.from(new Set(collected)).sort();
}

export function runReleaseDryRun({ rootDir = process.cwd(), tag = '' } = {}) {
  const errors = [];
  const pkg = readJsonFile(path.join(rootDir, 'package.json'), 'package.json', errors);
  const pkgVersion = typeof pkg?.version === 'string' ? pkg.version : '';

  const effectiveTag = tag || (pkgVersion ? `v${pkgVersion}` : '');
  const tagMatch = SEMVER_TAG_RE.exec(effectiveTag);
  if (!tagMatch) {
    errors.push(`Invalid SemVer release tag: "${effectiveTag}" (expected vX.Y.Z)`);
  }
  const tagVersion = tagMatch ? effectiveTag.slice(1) : '';
  if (pkgVersion && tagVersion && pkgVersion !== tagVersion) {
    errors.push(`Version mismatch: tag ${effectiveTag} does not match package.json version ${pkgVersion}`);
  }

  // License check
  if (pkg && pkg.license !== 'MIT') {
    errors.push(`package.json license must be "MIT" (got "${String(pkg.license ?? '')}")`);
  }
  const licensePath = path.join(rootDir, 'LICENSE');
  if (!fs.existsSync(licensePath)) {
    errors.push('Missing required LICENSE file');
  } else {
    const stat = fs.lstatSync(licensePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      errors.push('LICENSE must be a regular file');
    } else {
      const text = fs.readFileSync(licensePath, 'utf8');
      if (!text.includes('MIT License') || !text.includes('Permission is hereby granted, free of charge')) {
        errors.push('LICENSE file does not contain standard MIT License text');
      }
    }
  }

  // Orca plugin manifest check (format 2)
  const manifest = readJsonFile(path.join(rootDir, 'orca-plugin.json'), 'orca-plugin.json', errors);
  if (manifest) {
    const format = manifest.manifestFormat ?? manifest.manifestVersion;
    if (format !== 2) {
      errors.push(`orca-plugin.json must declare manifestFormat/manifestVersion 2 (got ${String(format ?? 'missing')})`);
    }
    if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)) {
      errors.push(`orca-plugin.json "id" must be lowercase kebab-case (got "${String(manifest.id ?? '')}")`);
    } else if (manifest.id.startsWith('orca-')) {
      errors.push(`orca-plugin.json "id" must not start with reserved prefix "orca-": "${manifest.id}"`);
    }
    if (typeof manifest.name !== 'string' || manifest.name.trim() === '') {
      errors.push('orca-plugin.json must declare a non-empty "name"');
    }
    if (typeof manifest.version !== 'string' || (tagVersion && manifest.version !== tagVersion)) {
      errors.push(
        `Version mismatch: orca-plugin.json version "${String(manifest.version ?? '')}" does not match tag ${effectiveTag}`,
      );
    }
    if (manifest.license !== undefined && manifest.license !== 'MIT') {
      errors.push(`orca-plugin.json license must be "MIT" when specified (got "${String(manifest.license)}")`);
    }
    if (manifest.publisher !== undefined) {
      const pub = String(manifest.publisher).toLowerCase();
      if (RESERVED_PUBLISHERS.has(pub) || pub.startsWith('orca')) {
        errors.push(`orca-plugin.json "publisher" uses a reserved name: "${String(manifest.publisher)}"`);
      }
    }
  }

  // File allowlist check
  let releaseFiles = [];
  if (pkg) {
    if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
      errors.push('package.json must define a non-empty "files" allowlist');
    } else {
      for (const reqEntry of REQUIRED_ALLOWLIST_ENTRIES) {
        const normalizedEntries = pkg.files.map((e) => (typeof e === 'string' ? e.replace(/\/+$/, '') : ''));
        if (!normalizedEntries.includes(reqEntry)) {
          errors.push(`package.json "files" allowlist must include "${reqEntry}"`);
        }
      }
      releaseFiles = collectAllowlistFiles(rootDir, pkg.files, errors);
    }
  }

  // Verify manifest runtime entrypoints exist in the checked-out tree and release allowlist
  if (manifest) {
    const releaseFileSet = new Set(releaseFiles);
    const checkManifestAsset = (rawPath, label) => {
      if (typeof rawPath !== 'string' || rawPath.trim() === '') {
        errors.push(`orca-plugin.json ${label} must be a non-empty relative path`);
        return;
      }
      const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
      if (normalized.startsWith('/') || normalized.split('/').includes('..')) {
        errors.push(`Unsafe path in orca-plugin.json ${label}: ${rawPath}`);
        return;
      }
      const absPath = path.join(rootDir, normalized);
      if (!fs.existsSync(absPath)) {
        errors.push(`Missing file referenced by orca-plugin.json ${label}: ${normalized}`);
        return;
      }
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        errors.push(`orca-plugin.json ${label} must be a regular non-symlink file: ${normalized}`);
        return;
      }
      if (releaseFileSet.size > 0 && !releaseFileSet.has(normalized)) {
        errors.push(`orca-plugin.json ${label} is not included in package.json "files": ${normalized}`);
      }
    };

    if (manifest.main !== undefined || manifest.execution === 'trusted-worker') {
      checkManifestAsset(manifest.main, '"main"');
    }
    const panels = manifest.contributes?.panels;
    if (Array.isArray(panels)) {
      for (const panel of panels) {
        if (panel && typeof panel === 'object' && panel.entry !== undefined) {
          const panelLabel = typeof panel.id === 'string' && panel.id ? `panel "${panel.id}" entry` : 'panel entry';
          checkManifestAsset(panel.entry, panelLabel);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    tag: effectiveTag,
    version: pkgVersion || null,
    license: pkg?.license ?? null,
    manifestId: manifest?.id ?? null,
    fileCount: releaseFiles.length,
    files: releaseFiles,
    errors,
    externalWrites: false,
  };
}

function parseArgs(argv) {
  let rootDir = process.cwd();
  let tag = process.env.RELEASE_TAG || '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' && argv[i + 1]) {
      rootDir = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--tag' && argv[i + 1]) {
      tag = argv[i + 1];
      i += 1;
    }
  }
  return { rootDir, tag };
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const { rootDir, tag } = parseArgs(process.argv.slice(2));
  const result = runReleaseDryRun({ rootDir, tag });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) {
    process.exitCode = 1;
  }
}
