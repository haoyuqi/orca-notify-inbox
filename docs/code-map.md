# Code map

## Build and quality pipeline

| Path | Responsibility |
| --- | --- |
| `package.json`, `package-lock.json` | Pins npm dependencies, Node engine (`>=22.18.0`), release file allowlist, and build/test/release scripts. |
| `tsconfig.json`, `tsconfig.build.json` | Strict TypeScript type-checking (`npm run check`) and `dist/` build output (`npm run build`). |
| `src/index.ts` | Initial plugin metadata module compiled into `dist/`. |
| `scripts/release-dry-run.mjs` | Offline release dry-run validator checking SemVer tag, `package.json` / `orca-plugin.json` version alignment, Orca manifest format 2 rules, MIT `LICENSE`, and release file allowlist/blocklist without writing to external services. |
| `scripts/release-dry-run.test.mjs` | Unit tests covering valid and invalid release dry-run scenarios in isolated temporary directories. |
| `test/unit/`, `test/host/`, `test/e2e/` | Unit, host-boundary, and end-to-end test suites run via Node's native test runner. |
| `.github/workflows/ci.yml` | Read-only CI workflow running build, typecheck, unit/coverage, host tests, e2e tests, and the `CI result` gate job. |
| `.github/workflows/daily-full-test.yml` | Scheduled daily (and manual dispatch) full verification workflow invoking `ci.yml`. |
| `.github/workflows/release.yml` | Tag-triggered and manual dry-run release workflow isolated from PRs; only the final tag-publish job requests `contents: write`. |
