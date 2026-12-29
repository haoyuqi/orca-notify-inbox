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
| `src/index.ts` | Public metadata and worker lifecycle/diagnostic exports compiled to `dist/`. |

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
