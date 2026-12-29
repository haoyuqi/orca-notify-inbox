# Code standards

## Resident worker and lifecycle

- Declare `manifestVersion: 2`, `execution: "trusted-worker"`, and `contributes.statusBarItems` in `orca-plugin.json` so Orca starts the worker on host startup/enable and keeps it resident without opening a panel.
- Export the worker entrypoint as the default export (`export default async function activate(orca)`) and return an idempotent `{ dispose() }` handle.
- Serialize activation and disposal so repeated enables or hot-reloads tear down the prior instance before starting a new one, preventing duplicate listeners, timers, or subscriptions.
- Diagnose Host API version, required methods, and granted capabilities on startup. Fail closed without opening listeners on unsupported runtimes (such as standalone `orcad`) and surface sanitized diagnostics via logs, status bar, and `runtime.status`.
- Never rely on OS keyring `secrets.set` on headless Linux hosts where `secrets.protection` reports `unavailable`; keep sensitive data out of status bar text, logs, and test fixtures.

## Configuration and storage boundaries

- Store global `config.json` and per-caller `callers/<callerId>.json` inside an owner-only `0700` directory. Open config files with `O_NOFOLLOW` and `fstatSync` on the descriptor, enforcing current-user ownership, mode `0600` or `0400`, maximum file size `64 KiB`, and at most `128` callers.
- Parse configuration JSON strictly, rejecting duplicate keys, `__proto__`, unknown fields, and non-`schemaVersion: 2` files with sanitized error codes.
- Bind HTTP submission strictly to private IPv4 or IPv6 literals (`127.0.0.1:6766` by default); reject wildcards (`0.0.0.0`, `::`), hostnames, link-local, multicast, and public IPs.
- Reject dangerous directory paths (relative paths, `.` / `..` segments, control characters, or filesystem root `/`) in `conversation.cwd` and `conversationOverrides.projects`.
- Require globally unique key IDs and `sha256:` token hashes across all callers, reject `mapping` combined with `policy.conversation.allowPrompt: true`, and start the HTTP listener only when at least one enabled caller has a non-revoked, non-expired key.
