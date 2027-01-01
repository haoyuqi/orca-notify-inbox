# Orca Notify Inbox

[English](README.md) | [简体中文](README.zh-CN.md)

**Orca Notify Inbox** (`notify-inbox`, v0.1.0) is a host-resident Orca plugin that lets scripts, CI pipelines, monitoring jobs, and webhooks deliver private notifications directly to your Orca host, review them in an Inbox panel across paired Orca desktop and mobile clients, and hand off an event to an Orca Agent only after your explicit confirmation.

## Key Features

- **Host-only architecture (no external gateway or account)**: Runs as a `trusted-worker` inside your Orca host with zero external relays, zero third-party accounts, and zero native npm dependencies (`node:sqlite` + built-in Node.js modules).
- **Private HTTP ingress & least-privilege callers**: Listens strictly on private IPv4/IPv6 literals (`127.0.0.1:6766` by default), authenticates callers with SHA-256 hashed `pn_<keyId>.<secret>` tokens, supports up to 5 parallel keys per caller for zero-downtime rotation, and enforces per-caller policies.
- **Native push, silent delivery, and sensitive redaction**: Uses Orca's native `notifications.show` API for desktop and remote mobile push relay, supports `silent: true` inbox-only delivery, and replaces `sensitive: true` push notifications with generic lock-screen text while hiding body previews in list views.
- **Declarative webhook mapping**: Accepts raw third-party JSON webhooks using compiled, bounded path/template/valueMap rules while rejecting `conversation`, `prompt`, `attachments`, and `clickBehavior` overrides from mapped callers.
- **Isolated image & PDF previews**: Opt-in per-caller attachments (`image/png`, `image/jpeg`, `application/pdf`; up to 2 per event, 4 MiB each) are validated inside isolated worker threads, stored under owner-only host directories, and rendered on demand (PDFs collapsed by default to safe RGB PNGs).
- **Safe Markdown, 9 locales, and RTL/theme support**: Renders notification bodies with zero raw HTML and strict `https:`/`http:`/`mailto:` link filtering across 9 UI locales (`en`, `zh-CN`, `ar`, `ru`, `es`, `fr`, `ja`, `ko`, `pt-BR`), full RTL support for Arabic, and light/dark themes.
- **Confirmed Agent handoff**: Clicking a notification or opening event details never starts an Agent automatically. Starting an Agent requires explicit confirmation in a preview dialog (with host-local attachment path sharing off by default) and reuses the persisted `conversationId` on subsequent opens.

## Runtime Requirements

| Requirement | Supported | Notes |
| --- | --- | --- |
| **Orca version** | `>= 1.4.248` (`pluginApi: 1`, Host API `>= 1.2`) | Declared in [`orca-plugin.json`](orca-plugin.json). |
| **Full Orca desktop / Electron Serve** | **Supported** | On headless Linux hosts, run Orca Electron Serve with a virtual display (such as Xvfb). |
| **Standalone `orcad` daemon** | **Unsupported** | Standalone `orcad` does not provide the plugin worker host API; the worker fails closed without opening HTTP listeners. |
| **Node.js (for building/testing)** | `>= 22.18.0` | Required for built-in `node:sqlite` and native TypeScript test execution. |

See the [Operations & Troubleshooting Guide](docs/operations-and-troubleshooting.md) for detailed runtime differences, virtual display setup, and OS notification behavior.

## Quick Start

### 1. Build and Install

Build the compiled worker bundle (`dist/`) and install the plugin directory (`orca-plugin.json`, `LICENSE`, `README.md`, `SECURITY.md`, `panel/`, `dist/`) into your Orca host plugin directory, then enable **Orca Notify Inbox** and approve its requested capabilities:

```bash
npm ci
npm run build
```

### 2. Initialize Owner-Only Configuration

Create the plugin state directory and caller directory with strict `0700` permissions, and configuration files with `0600` (or `0400`) permissions:

```bash
STATE_DIR="${ORCA_NOTIFY_STATE_DIR:-$HOME/.local/share/orca-notify-inbox}"
mkdir -p "$STATE_DIR/callers"
chmod 700 "$STATE_DIR" "$STATE_DIR/callers"
```

Generate a structured caller token (`pn_<keyId>.<secret>`) and compute its `sha256:` digest (never store the plaintext token in `callers/*.json`):

```bash
KEY_ID="demo01"
SECRET="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
TOKEN="pn_${KEY_ID}.${SECRET}"
TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
```

Create `$STATE_DIR/config.json` (`0600`):

```json
{
  "schemaVersion": 2,
  "listen": {
    "host": "127.0.0.1",
    "port": 6766
  },
  "retentionDays": 30,
  "conversation": {
    "cwd": "/srv/projects/example-app",
    "provider": "anthropic/claude-sonnet-4-5"
  }
}
```

Create `$STATE_DIR/callers/ci-bot.json` (`0600`):

```json
{
  "schemaVersion": 2,
  "enabled": true,
  "keys": [
    {
      "id": "demo01",
      "tokenHash": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    }
  ],
  "policy": {
    "allowedSources": ["ci-bot", "build-pipeline"],
    "maxSeverity": "critical",
    "allowAttachments": false,
    "conversation": {
      "enabled": true,
      "allowPrompt": false
    }
  },
  "defaults": {
    "source": "ci-bot",
    "severity": "info",
    "clickBehavior": "details"
  }
}
```

Replace the placeholder `tokenHash` with `$TOKEN_HASH`, then enforce permissions:

```bash
chmod 600 "$STATE_DIR/config.json" "$STATE_DIR/callers/ci-bot.json"
```

> The HTTP listener starts automatically only when at least one enabled caller has a non-revoked, non-expired key (`shouldListen: true`).

### 3. Submit a Notification

```bash
curl -sS -X POST http://127.0.0.1:6766/v1/notifications \
  -H "Authorization: Bearer pn_demo01.<32-to-128-char-secret>" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Nightly build succeeded",
    "body": "All **142** integration checks passed on `main`.",
    "severity": "info",
    "eventKey": "build-2026-01-15-001",
    "tags": ["ci", "release"]
  }'
```

A newly accepted event returns HTTP `201` with `{ "id", "status": "accepted", "acceptedAt", "openedAt", "rateLimit" }`.

### 4. Query Delivery Status

```bash
curl -sS http://127.0.0.1:6766/v1/notifications/<event-uuid> \
  -H "Authorization: Bearer pn_demo01.<32-to-128-char-secret>"
```

Only allowlisted status fields (`id`, `status`, `acceptedAt`, `openedAt`, `rateLimit`) are returned. Unknown, cross-caller, or revoked records uniformly return HTTP `404 { "error": "not_found" }`.

### 5. Submit a Silent Notification

Set `"silent": true` to record an event in the Inbox without triggering an OS push notification (still subject to delivery rate limits; `critical` silent events require `policy.allowSilentCritical: true`):

```bash
curl -sS -X POST http://127.0.0.1:6766/v1/notifications \
  -H "Authorization: Bearer pn_demo01.<32-to-128-char-secret>" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Cache warmup complete",
    "body": "Preloaded 1,200 entries in 4.2s.",
    "severity": "info",
    "silent": true
  }'
```

### 6. Rotate a Caller Key

1. Add a second key object (for example `"id": "demo02"`) to `callers/ci-bot.json` (up to 5 keys per caller) and reload configuration.
2. Update your sender script to use `pn_demo02.<new-secret>` and verify `201` responses.
3. Add `"revokedAt": "2026-01-15T12:00:00Z"` to `"demo01"` (or remove it) and reload. Requests using `demo01` immediately receive HTTP `401 { "error": "unauthorized" }`.

### 7. Review in Inbox and Launch an Agent

1. Open **Notify Inbox** from the Orca status bar badge or the `Notify Inbox: Open Inbox` (`inbox.open`) command.
2. Select an event to read its full safe-Markdown body and optional image/PDF previews. Reading marks the event as read only after the detail loads.
3. Click **Investigate with Agent** to open the confirmation preview showing the resolved project directory, provider/model, and default-off attachment sharing toggle. Confirm explicitly to launch or resume the event's associated Orca Agent conversation.

## Documentation Index

| Guide | English | 简体中文 |
| --- | --- | --- |
| Overview & Quick Start | [README.md](README.md) | [README.zh-CN.md](README.zh-CN.md) |
| Configuration & HTTP API Guide | [docs/configuration-and-http-guide.md](docs/configuration-and-http-guide.md) | [docs/configuration-and-http-guide.zh-CN.md](docs/configuration-and-http-guide.zh-CN.md) |
| Operations, Install/Upgrade & Troubleshooting | [docs/operations-and-troubleshooting.md](docs/operations-and-troubleshooting.md) | [docs/operations-and-troubleshooting.zh-CN.md](docs/operations-and-troubleshooting.zh-CN.md) |
| Architecture, Authorization & Privacy | [docs/architecture-and-privacy.md](docs/architecture-and-privacy.md) | [docs/architecture-and-privacy.zh-CN.md](docs/architecture-and-privacy.zh-CN.md) |
| Orca Plugin Directory Listing | [docs/directory/listing.en.md](docs/directory/listing.en.md) | [docs/directory/listing.zh-CN.md](docs/directory/listing.zh-CN.md) |
| Code Map & Standards | [docs/code-map.md](docs/code-map.md) · [docs/code-standards.md](docs/code-standards.md) | — |
| Security & Contributing | [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) | — |

## Security & Privacy Summary

- **Private network binding**: Rejects wildcards (`0.0.0.0`, `::`), hostnames, link-local, multicast, and public IP addresses.
- **Strict file boundaries**: Enforces `0700` directories, `0600`/`0400` config files, `0600` SQLite and attachment files, `O_NOFOLLOW` symlink rejection, and current-user ownership.
- **Device & token isolation**: HTTP bearer tokens can only call `POST /v1/notifications` and `GET /v1/notifications/<uuid>`. Inbox reading, attachment previews, and Agent handoff require an authorized Orca host + paired device + authorized panel (`InboxAccessGuard`).
- **Secondary Agent re-authorization**: Live configuration, caller/key ownership, canonical project directory, and allowlists are re-verified right before launching or retrying an Agent.
- **Responsible disclosure**: Report security vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

Released under the [MIT License](LICENSE).
