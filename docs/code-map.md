# Code map

## Plugin manifest, panel, and resident worker

| Path | Responsibility |
| --- | --- |
| `orca-plugin.json` | Format 2 Orca plugin manifest (`trusted-worker`, `engines.orca >= 1.4.248`, `pluginApi: 1`, `statusBarItems`, `panels`, and `dist/worker/main.js` entrypoint). |
| `panel/index.html` | Host-local Inbox sidebar panel calling `plugin.request` (`runtime.status`) via `window.orca.host`. |
| `src/worker/main.ts` | Default worker entrypoint (`export default async function activate(orca)`) enforcing single-instance activation and serialized teardown across hot-reloads or repeated enables. |
| `src/worker/lifecycle.ts` | `WorkerLifecycleManager` owning managed listeners, timers, panel/event subscriptions, status bar health updates, and idempotent `dispose()`. |
| `src/worker/diagnostics.ts` | Orca Host API version, required/optional method, and capability diagnostics (`supported`, `degraded`, `unsupported`). |
| `src/worker/types.ts` | Shared TypeScript interfaces for the Orca worker context, diagnostics, and lifecycle snapshots. |

## Configuration loading and validation

| Path | Responsibility |
| --- | --- |
| `src/config/loader.ts` | Loads `schemaVersion: 2` global `config.json` and `callers/<callerId>.json` files with `0700`/`0600`/`0400` ownership/mode checks, `O_NOFOLLOW` symlink rejection, 64 KiB file size cap, 128 caller cap, dangerous path checks, global key/hash uniqueness, and usable-credential gating (`shouldListen`). |
| `src/config/strict-json.ts` | Strict JSON parser rejecting duplicate keys, `__proto__`, and excessive nesting depth. |
| `src/config/listen-address.ts` | Strictly validates private IPv4/IPv6 listen literals (`127.0.0.1:6766` default) and normalizes socket `remoteAddress`. |
| `src/config/types.ts` | Typed configuration models and sanitized `ConfigError` codes. |
| `src/auth/caller-auth.ts` | Strict single-Bearer extraction, `pn_<keyId>.<secret>` token parsing, SHA-256 constant-time `CallerAuthenticator`, legacy key indexing, key rotation/revocation checks, and `canAccessCallerData` ownership verifier. |
| `src/auth/types.ts` | Typed authentication inputs, uniform `401` failure result, caller identity, and resolved policy interfaces. |
| `src/index.ts` | Public metadata, worker lifecycle/diagnostic, auth, and config loader exports compiled to `dist/`. |

## Build and quality pipeline

| Path | Responsibility |
| --- | --- |
| `package.json`, `package-lock.json` | Pins npm dependencies, Node engine (`>=22.18.0`), release file allowlist, and build/test/release scripts. |
| `tsconfig.json`, `tsconfig.build.json` | Strict TypeScript type-checking (`npm run check`) and `dist/` build output (`npm run build`). |
| `scripts/release-dry-run.mjs` | Offline release dry-run validator checking SemVer tag, `package.json` / `orca-plugin.json` version alignment, Orca manifest format 2 rules, MIT `LICENSE`, and release file allowlist/blocklist without writing to external services. |
| `scripts/release-dry-run.test.mjs` | Unit tests covering valid and invalid release dry-run scenarios in isolated temporary directories. |
| `test/unit/`, `test/host/`, `test/e2e/` | Unit, host-boundary, and end-to-end test suites run via Node's native test runner. |
| `.github/workflows/ci.yml` | Read-only CI workflow running build, typecheck, unit/coverage, host tests, e2e tests, and the `CI result` gate job. |
| `.github/workflows/daily-full-test.yml` | Scheduled daily (and manual dispatch) full verification workflow invoking `ci.yml`. |
| `.github/workflows/release.yml` | Tag-triggered and manual dry-run release workflow isolated from PRs; only the final tag-publish job requests `contents: write`. |
