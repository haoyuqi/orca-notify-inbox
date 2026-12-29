# Code standards

## Resident worker and lifecycle

- Declare `manifestVersion: 2`, `execution: "trusted-worker"`, and `contributes.statusBarItems` in `orca-plugin.json` so Orca starts the worker on host startup/enable and keeps it resident without opening a panel.
- Export the worker entrypoint as the default export (`export default async function activate(orca)`) and return an idempotent `{ dispose() }` handle.
- Serialize activation and disposal so repeated enables or hot-reloads tear down the prior instance before starting a new one, preventing duplicate listeners, timers, or subscriptions.
- Diagnose Host API version, required methods, and granted capabilities on startup. Fail closed without opening listeners on unsupported runtimes (such as standalone `orcad`) and surface sanitized diagnostics via logs, status bar, and `runtime.status`.
- Never rely on OS keyring `secrets.set` on headless Linux hosts where `secrets.protection` reports `unavailable`; keep sensitive data out of status bar text, logs, and test fixtures.
