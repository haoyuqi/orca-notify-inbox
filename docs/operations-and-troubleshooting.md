# Operations, Install/Upgrade & Troubleshooting Guide

[English](operations-and-troubleshooting.md) | [简体中文](operations-and-troubleshooting.zh-CN.md)

This guide covers Orca runtime requirements, headless Linux operation, transport security boundaries, installation, upgrades, uninstallation, and troubleshooting for **Orca Notify Inbox** (`v0.1.0`).

---

## 1. Orca Runtimes: Full Orca / Electron Serve vs Standalone `orcad`

Orca Notify Inbox runs as a `trusted-worker` plugin (`manifestVersion: 2`, `pluginApi: 1`) and requires **Orca `>= 1.4.248`** with **Host API `>= 1.2`**.

| Aspect | Full Orca Desktop / Electron Serve | Standalone `orcad` Daemon |
| --- | --- | --- |
| **Plugin worker support** | **Supported** | **Unsupported** |
| **Host API (`notifications.show`, `storage.*`, `statusBar.update`)** | Available | Unavailable |
| **Startup behavior** | Diagnoses API & capabilities (`supported` or `degraded`), starts resident worker and HTTP listener (when usable keys exist). | Fails closed (`level: "unsupported"`, `code: "unsupported_runtime"` or `missing_required_methods`) and opens **zero** HTTP listeners. |
| **Headless Linux operation** | Supported via Electron Serve with a virtual display (e.g., `xvfb-run` / Xvfb). | Not applicable for plugin workers. |
| **Mobile push relay** | Relayed by Orca when `notifications.show` is accepted by the host. | Unavailable. |

### Headless Linux & Graphical Dependencies

When running Orca Electron Serve on a headless Linux server:

- **Virtual display**: Electron requires a display server (such as `Xvfb` via `xvfb-run`) and standard Electron shared libraries (GTK/NSS/GBM/libnotify as required by Orca).
- **No OS keyring dependency**: On headless Linux hosts where Orca reports `secrets.protection: "unavailable"`, Orca Notify Inbox does **not** rely on OS keyring `secrets.set`. Caller credentials are verified from `0600`/`0400` hashed configuration files under your `0700` state directory.
- **Degraded mode**: If required methods (`notifications.show`, `storage.get`, `storage.set`, `statusBar.update`) and required capabilities (`notifications:show`, `storage:own`) are present, but optional Agent methods (`workspace.list`, `project.list`, `agents.list`, `agent.launch`, `agent.resume`) are unavailable, the plugin starts in `degraded` mode so notifications and Inbox reading still work.

### OS Notification Permissions & Mobile Push Semantics

- **macOS & Linux Desktop**: Grant system notification permissions to Orca in OS settings so desktop banners appear.
- **Mobile clients**: Enable push notifications for Orca on your paired mobile device.
- **Headless `delivered: false` semantics**: On headless Electron Serve hosts without a local desktop notification daemon, `orca.host.call('notifications.show', ...)` may resolve with `{ delivered: false }`. Orca Notify Inbox treats any non-throwing resolution as `outcome: "sent"` (`hostAccepted: true`, `mobileReceipt: "unconfirmed"`) so Orca's remote mobile push relay is **not** duplicated by blind retries. Likewise, `{ delivered: true }` confirms local desktop display, not mobile delivery receipt.

### Network & Transport Boundaries

- Keep `listen.host` bound to `127.0.0.1` (default) whenever submitters run on the same host.
- For remote submitters, forward traffic over an **SSH local/remote tunnel**, a **private overlay network** (such as `100.64.0.0/10` or RFC 1918 private interface), or a **TLS-terminating reverse proxy** on the host.
- **Never** expose the HTTP listener on public interfaces or without transport encryption across untrusted networks. The plugin rejects `0.0.0.0`, `::`, hostnames, and public IPs by design.

---

## 2. Install, Upgrade & Uninstall

### Install

1. **Build the plugin bundle** (Node.js `>= 22.18.0`):
   ```bash
   npm ci
   npm run build
   npm run release:dry-run
   ```
2. **Copy release files** (`orca-plugin.json`, `LICENSE`, `README.md`, `SECURITY.md`, `panel/`, `dist/`) into your Orca host plugin directory under `notify-inbox/`.
3. **Create secure state directories and config** (`0700` directories, `0600` files):
   ```bash
   STATE_DIR="${ORCA_NOTIFY_STATE_DIR:-$HOME/.local/share/orca-notify-inbox}"
   mkdir -p "$STATE_DIR/callers"
   chmod 700 "$STATE_DIR" "$STATE_DIR/callers"
   # Write config.json and callers/<callerId>.json (see Configuration & HTTP API Guide)
   chmod 600 "$STATE_DIR/config.json" "$STATE_DIR/callers/"*.json
   ```
4. **Enable and approve** **Orca Notify Inbox** in Orca. Review the requested capabilities (`notifications:show`, `storage:own`, `workspace:read`, `agent:read`, `agent:launch`) before enabling.
5. **Verify startup**: Confirm the Orca status bar shows the Notify Inbox badge and submit a test event with `curl` to `http://127.0.0.1:6766/v1/notifications`.

### Upgrade & SQLite Migrations

1. **Back up state** before upgrading (with the plugin disabled or Orca stopped):
   ```bash
   cp -p "$STATE_DIR/events.sqlite" "$STATE_DIR/events.sqlite.bak"
   ```
2. **Replace the plugin bundle** with the new version and re-enable the plugin.
3. **Automatic transactional migrations**: `EventStore` checks `PRAGMA user_version` on startup and runs schema migrations (`0 -> 1 -> 2`) inside `BEGIN IMMEDIATE` transactions. If any migration step fails, SQLite executes an atomic `ROLLBACK` so the database is not left half-migrated.
4. **Rollback**: If an upgrade must be rolled back, disable the plugin, restore the prior plugin bundle and the pre-upgrade `events.sqlite.bak` backup (ensuring `0600` permissions), and re-enable.

### Uninstall & Clean State Removal

1. Disable and remove the `notify-inbox` plugin from Orca (this triggers `dispose()`, closing the HTTP server, active subscriptions, and any in-flight PDF renders).
2. To remove all persisted events, attachments, and configuration, delete the state directory after confirming you no longer need the history:
   ```bash
   rm -rf "$STATE_DIR"
   ```

---

## 3. Troubleshooting Matrix

| Symptom / Code | Likely Cause | Resolution |
| --- | --- | --- |
| `unsupported_runtime` / `missing_required_methods` | Running standalone `orcad` or Orca `< 1.4.248`. | Run full Orca Desktop or Orca Electron Serve `>= 1.4.248` (with Xvfb on headless Linux). |
| `missing_required_capabilities` | `notifications:show` or `storage:own` not granted. | Re-approve the plugin capabilities in Orca and reload. |
| `CONFIG_INSECURE_PERMISSIONS` | Directory mode is not `0700`, file mode is not `0600`/`0400`, or wrong OS owner. | Run `chmod 700 "$STATE_DIR" "$STATE_DIR/callers"` and `chmod 600 "$STATE_DIR/config.json" "$STATE_DIR/callers/"*.json`, owned by the Orca user. |
| `CONFIG_SYMLINK_REJECTED` | `stateDir`, `callers/`, `config.json`, or a caller file is a symlink. | Replace symlinks with real directories and regular files. |
| `shouldListen: false` (no HTTP port open) | No enabled caller has a non-revoked, non-expired key. | Ensure at least one `callers/<id>.json` has `"enabled": true` and an active key in `keys[]`. |
| `EADDRINUSE` on startup | Another process is bound to `listen.host:listen.port` (default `127.0.0.1:6766`). | Free the port or configure a different port in `config.json` and restart the plugin. |
| HTTP `401 unauthorized` | Missing/duplicate `Authorization` header, malformed token, wrong secret, disabled caller, or revoked/expired key. | Send a single `Authorization: Bearer pn_<keyId>.<secret>` header matching an active `sha256:` hash. |
| HTTP `403 forbidden_*` | Caller policy denied `source`, `severity`, `silent` critical, `attachments`, or `conversation`/`prompt`. | Review `policy` in `callers/<callerId>.json` and `conversationOverrides` in `config.json`. |
| HTTP `411 length_required` | Missing `Content-Length` or chunked `Transfer-Encoding` on `POST`. | Send a fixed-length JSON body with `Content-Length` (do not stream chunked bodies). |
| HTTP `413 payload_too_large` / `attachment_too_large` | Body exceeds `maxBodyBytes` (`256 KiB` / `512 KiB` / `12 MiB`) or decoded attachment `> 4 MiB`. | Reduce payload/attachment size or enable attachments on the caller if appropriate. |
| HTTP `415 unsupported_media_type` | `Content-Type` is not `application/json` (optional `; charset=utf-8`). | Set `-H "Content-Type: application/json"`. |
| HTTP `429 rate_limited` / `ingress_rate_limited` | Dual-bucket delivery quota (`10` global / `3` caller), pre-auth failures (`20`/min/IP), or body-read concurrency (`8` global / `2` caller) exceeded. | Wait at least `Retry-After` seconds before retrying with the same `eventKey`. |
| HTTP `503 delivery_failed` / `storage_capacity_reached` | Host `notifications.show` threw/timed out, or failed-event backlog cap reached (`200`/`1,000` explicit; `50`/`200` one-shot). | Check Orca host health and retry with the same `eventKey` after backoff. |
| Attachment rejected (`invalid_image_signature`, `mime_mismatch`, `image_dimensions_exceeded`, `pdf_active_content_rejected`, `pdf_encrypted`, `pdf_embedded_file_rejected`, `pdf_page_limit_exceeded`, `pdf_decompression_bomb`) | Spoofed MIME type, corrupt file, image `> 4096x4096`, or PDF with scripts/actions/encryption/embedded files/`> 50` pages. | Re-export a clean PNG/JPEG (`<= 4096x4096`, `<= 4 MiB`) or flat, unencrypted PDF (`<= 50` pages, no JS/embedded files). |
| Mobile push not received despite `201` | Device unpaired, mobile OS push disabled, or event sent with `silent: true`. | Verify device pairing in Orca, check mobile notification settings, and confirm `silent` is `false`. |
| Agent launch status `uncertain` or `session_lost` | `agent.launch` timed out/failed ambiguously (`uncertain`), or an existing conversation was deleted (`session_lost`). | Use **Check existing session** (`check_existing`) first before retrying (`retry_after_check`); for `session_lost`, explicitly confirm starting a replacement (`start_new_after_confirm`). |
