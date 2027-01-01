# Configuration & HTTP API Guide

[English](configuration-and-http-guide.md) | [简体中文](configuration-and-http-guide.zh-CN.md)

This guide documents the exact `schemaVersion: 2` configuration files, file permission rules, caller authentication and key rotation, declarative webhook mappings, and HTTP/1.1 submission/status API for **Orca Notify Inbox** (`v0.1.0`).

---

## 1. Directory Layout & File Permissions

All runtime configuration and state live inside an owner-only state directory (`stateDir`):

```text
<stateDir>/                      # 0700, owned by current user, not a symlink
├── config.json                  # 0600 or 0400, <= 64 KiB, not a symlink
├── callers/                     # 0700, owned by current user, not a symlink
│   ├── ci-bot.json              # 0600 or 0400, <= 64 KiB, max 128 files
│   └── webhook-alerts.json
├── events.sqlite                # 0600, created automatically by EventStore (WAL mode)
└── attachments/                 # 0700, created automatically by AttachmentStore
    └── <eventId>/               # 0700
        └── <attachmentId>.<ext> # 0600 (png | jpg | pdf)
```

### Mandatory Security Checks on Load

- **Directory mode**: `stateDir` and `stateDir/callers` must exist as regular directories (not symlinks), owned by the current OS user, with mode `0700`.
- **File mode**: `config.json` and every `callers/<callerId>.json` are opened with `O_NOFOLLOW` and verified with `fstatSync` to be regular files owned by the current user with mode `0600` or `0400` and size `<= 64 KiB` (`65,536` bytes).
- **Strict JSON**: Duplicate object keys (`CONFIG_DUPLICATE_FIELD`), prototype-pollution keys such as `__proto__` (`CONFIG_FORBIDDEN_KEY`), unknown fields (`CONFIG_UNKNOWN_FIELD`), and non-`schemaVersion: 2` files (`CONFIG_INVALID_VERSION`) are rejected.
- **Caller cap**: At most `128` `.json` caller files are permitted under `callers/`.
- **Usable-credential gate (`shouldListen`)**: The HTTP listener opens only when at least one caller has `enabled: true` and at least one non-revoked, non-expired key.

---

## 2. Global Configuration (`config.json`)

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
    "provider": "anthropic/claude-sonnet-4-5",
    "modeId": "agent",
    "thinkingOptionId": "medium"
  },
  "conversationOverrides": {
    "projects": {
      "example-app": "/srv/projects/example-app",
      "docs-site": "/srv/projects/docs-site"
    },
    "models": {
      "anthropic/claude-sonnet-4-5": {
        "modeIds": ["agent", "plan"],
        "thinkingOptionIds": ["low", "medium", "high"]
      }
    }
  }
}
```

### Field Reference

| Field | Type | Default | Rules |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | *Required* | Must be integer `2`. |
| `listen.host` | `string` | `"127.0.0.1"` | Must be a private IPv4 or IPv6 literal (see below). |
| `listen.port` | `integer` | `6766` | Integer `1..65535`. |
| `retentionDays` | `integer` | `30` | Integer `1..365`. |
| `conversation` | `object` | *Optional* | Default Agent target: `cwd` (required absolute POSIX path), `provider` (required `provider/model`, `<= 256` chars), optional `modeId`, `thinkingOptionId`. |
| `conversationOverrides.projects` | `Record<string, string>` | *Optional* | Named project allowlist (`projectId` -> absolute POSIX directory path). |
| `conversationOverrides.models` | `Record<string, object>` | *Optional* | Allowed `provider/model` keys mapped to optional `modeIds` and `thinkingOptionIds` allowlists. |

### Private Listen Address Rules

`listen.host` accepts **only** numeric private IP literals:

- **Allowed IPv4**: `127.0.0.0/8` (loopback), `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` (RFC 1918), and `100.64.0.0/10` (RFC 6598 / private overlay networks).
- **Allowed IPv6**: `::1` (loopback) and `fc00::/7` (Unique Local Addresses).
- **Rejected**: Wildcards (`0.0.0.0`, `::`), hostnames (including `localhost`), IPv6 zone IDs (`%eth0`), link-local (`169.254.0.0/16`, `fe80::/10`), multicast, and public IP addresses.

### Path Safety Rules

Directory paths in `conversation.cwd` and `conversationOverrides.projects` must be absolute POSIX paths (`<= 4096` chars) without `.` or `..` segments, backslashes, control characters, or filesystem root (`/`).

---

## 3. Caller Configuration (`callers/<callerId>.json`)

The filename stem `<callerId>` must match `^[a-zA-Z0-9._-]{1,128}$` and cannot be a reserved name (`.`, `..`, `__proto__`, `constructor`, `prototype`).

```json
{
  "schemaVersion": 2,
  "enabled": true,
  "keys": [
    {
      "id": "ci01",
      "tokenHash": "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "expiresAt": "2027-01-01T00:00:00Z"
    }
  ],
  "policy": {
    "allowedSources": ["ci-bot", "release-pipeline"],
    "allowAttachments": false,
    "allowedAttachmentTypes": ["image/png", "image/jpeg", "application/pdf"],
    "maxSeverity": "critical",
    "requireSensitive": false,
    "allowSilentCritical": false,
    "conversation": {
      "enabled": true,
      "allowPrompt": false,
      "allowedProjects": ["example-app"],
      "allowedModels": ["anthropic/claude-sonnet-4-5"],
      "allowedModeIds": ["agent", "plan"]
    }
  },
  "defaults": {
    "source": "ci-bot",
    "severity": "info",
    "sensitive": false,
    "silent": false,
    "tags": ["ci"],
    "clickBehavior": "details",
    "conversation": {
      "project": "example-app",
      "provider": "anthropic/claude-sonnet-4-5",
      "modeId": "agent"
    },
    "prompt": "Summarize the failing check and inspect the relevant module."
  }
}
```

### Field Reference

| Field | Type | Default | Rules |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | *Required* | Must be `2`. |
| `enabled` | `boolean` | `true` | Disabled callers cannot authenticate or access historical records. |
| `keys` | `array` | *Required* | `0..5` key objects. Both `id` and `tokenHash` must be globally unique across all callers. |
| `keys[].id` | `string` | *Required* | Matches `^[A-Za-z0-9_-]{4,32}$`. |
| `keys[].tokenHash` | `string` | *Required* | Lowercase SHA-256 digest of the full bearer token: `^sha256:[0-9a-f]{64}$`. |
| `keys[].legacy` | `true` | *Omitted* | Must be `true` to accept an unstructured legacy token. |
| `keys[].expiresAt` | `string` | *Optional* | ISO-8601 timestamp with timezone offset (`Z` or `±HH:MM`). |
| `keys[].revokedAt` | `string` | *Optional* | ISO-8601 timestamp with timezone offset; key is rejected once `revokedAt <= now`. |
| `policy.allowedSources` | `string[]` | *Unrestricted* | Non-empty allowlist of permitted `source` values. |
| `policy.allowAttachments` | `boolean` | `false` | Attachments are disabled by default; explicit `false` overrides `allowedAttachmentTypes`. |
| `policy.allowedAttachmentTypes` | `string[]` | *All supported when enabled* | Subset of `["image/png", "image/jpeg", "application/pdf"]`. |
| `policy.maxSeverity` | `Severity` | `"critical"` | Upper bound from `info < warning < error < critical`. |
| `policy.requireSensitive` | `boolean` | `false` | Monotonically upgrades every event from this caller to `sensitive: true`. |
| `policy.allowSilentCritical` | `boolean` | `false` | Must be `true` to allow `severity: "critical"` with `silent: true`. |
| `policy.conversation` | `object` | Disabled | `{ enabled, allowPrompt?, allowedProjects?, allowedModels?, allowedModeIds? }`. Cannot combine `allowPrompt: true` with `mapping`. |
| `defaults` | `object` | *Optional* | Per-caller defaults (`source`, `severity`, `sensitive`, `silent`, `tags`, `clickBehavior`, `conversation`, `prompt`). Wire fields take precedence; tags are deduplicated and merged up to `16`. |
| `mapping` | `object` | *Optional* | Declarative webhook mapping rules (see Section 5). |

---

## 4. Token Format, Rotation, Revocation & Legacy Migration

### Structured Token Format

Recommended bearer tokens follow `pn_<keyId>.<secret>`:

- Pattern: `^pn_([A-Za-z0-9_-]{4,32})\.([A-Za-z0-9_-]{32,128})$`
- The `keyId` prefix enables constant-time indexed lookup against `keys[].id`, followed by `crypto.timingSafeEqual` comparison against `sha256(fullToken)`.
- Generate a token and hash locally:

```bash
KEY_ID="ci01"
SECRET="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
TOKEN="pn_${KEY_ID}.${SECRET}"
HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
```

### Zero-Downtime Parallel Key Rotation

Each caller supports up to **5 keys** simultaneously:

1. Generate a new structured token (`pn_ci02.<secret>`) and add `{ "id": "ci02", "tokenHash": "sha256:..." }` alongside `ci01` in `callers/<callerId>.json`.
2. Reload configuration; both `ci01` and `ci02` are accepted.
3. Roll out `pn_ci02.<secret>` to your sender and verify HTTP `201` responses.
4. Set `"revokedAt": "2026-01-15T12:00:00Z"` on `ci01` (or remove `ci01`) and reload. Requests with `ci01` immediately return HTTP `401 { "error": "unauthorized" }`.

> **Ownership note**: Stored record ownership (`ownerId`) is derived from `(callerId, keyId, tokenHash)`. Revoking or replacing a key immediately prevents historical status lookups or Agent re-authorizations using the old key identity.

### Migrating Unstructured Legacy Tokens (`legacy: true`)

If an existing webhook sender cannot yet emit `pn_<keyId>.<secret>` tokens:

1. Compute `sha256:` of the existing opaque token and configure the key with `"legacy": true`.
2. Add a second structured key (`pn_<keyId>.<secret>`) without `legacy: true` when migrating.
3. Once traffic moves to the structured key, revoke and remove the legacy key entry.

---

## 5. Declarative Webhook Mapping

When a caller file defines `mapping`, incoming JSON payloads are transformed into a standard event before applying caller defaults and policy checks.

### Allowed vs Forbidden Mapping Fields

- **Allowed**: `title` *(required)*, `body` *(required)*, `source`, `severity`, `timestamp`, `eventKey`, `sensitive`, `silent`, `tags`.
- **Forbidden** (rejected at compile time): `conversation`, `prompt`, `attachments`, `clickBehavior`, `callerId`, `ownerId`, `caller`, `keyId`, unknown keys, and prototype segments (`__proto__`, `constructor`, `prototype`).
- **Rule limits**: Max `8` dot segments, `16` traversal ops, array indices `0..99`, `8` fallback paths, `4,096`-char templates with `<= 32` placeholders, `128` total path references, `64` `valueMap` entries, and `16` tag rules/keys.
- **Truncation**: Opt-in UTF-16-safe `truncate: true` / `maxLength` is supported **only** on `title` and `body`.

### Example Webhook Caller (`callers/alert-webhook.json`)

```json
{
  "schemaVersion": 2,
  "enabled": true,
  "keys": [
    {
      "id": "wh01",
      "tokenHash": "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    }
  ],
  "policy": {
    "allowedSources": ["alert-webhook"],
    "maxSeverity": "critical",
    "requireSensitive": true
  },
  "defaults": {
    "source": "alert-webhook"
  },
  "mapping": {
    "title": {
      "template": "[{{status}}] {{alerts[0].labels.alertname}}",
      "truncate": true,
      "maxLength": 140
    },
    "body": {
      "paths": ["alerts[0].annotations.description", "alerts[0].annotations.summary"],
      "truncate": true,
      "maxLength": 4000
    },
    "severity": {
      "path": "alerts[0].labels.severity",
      "valueMap": {
        "page": "critical",
        "warn": "warning",
        "info": "info"
      },
      "default": "warning"
    },
    "eventKey": {
      "path": "alerts[0].fingerprint"
    },
    "tags": [
      "webhook",
      { "key": "env", "path": "alerts[0].labels.env", "separator": "=" }
    ]
  }
}
```

---

## 6. HTTP/1.1 API Contract

### Common HTTP Rules

- **Exact routes only**:
  - `POST /v1/notifications`
  - `GET /v1/notifications/<uuid>`
- Query strings (`?`), fragments (`#`), percent-encoding (`%`), backslashes (`\`), and `..` return `404 { "error": "not_found" }`.
- **Authentication**: Single `Authorization: Bearer <token>` header (case-insensitive scheme, single space, no extra tokens or duplicate headers). All auth failures return uniform `401 { "error": "unauthorized" }`.
- **Framing on `POST`**: Requires `Content-Type: application/json` (optional `; charset=utf-8`) and explicit `Content-Length`. Chunked `Transfer-Encoding` or missing `Content-Length` returns `411`. Any `Expect` header returns `417`.
- **Security headers**: Every response includes `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`. Early rejections also set `Connection: close`.

### `POST /v1/notifications`

#### Standard Event Schema

| Field | Type | Required | Constraints / Default |
| --- | --- | --- | --- |
| `title` | `string` | Yes | `1..160` chars, single line (no control chars). |
| `body` | `string` | Yes | `1..32,768` chars, multiline allowed (`\t`, `\n`, `\r`). |
| `source` | `string` | No | `1..128` chars; defaults to `caller.defaults.source` then `callerId`. |
| `severity` | `string` | No | `info` \| `warning` \| `error` \| `critical`; defaults to `info`. |
| `timestamp` | `string` | No | ISO-8601 datetime with explicit offset (`Z` or `±HH:MM`). |
| `eventKey` | `string` | No | `1..128` chars for idempotent deduplication/retry; omitted generates a one-shot UUID. |
| `sensitive` | `boolean` | No | Default `false`; upgraded to `true` if `policy.requireSensitive: true`. |
| `silent` | `boolean` | No | Default `false`; skips OS push while saving to Inbox. |
| `tags` | `string[]` | No | `0..16` tags, each `1..64` chars (merged with caller defaults, max `16`). |
| `clickBehavior` | `string` | No | `details` (default) \| `conversation`. |
| `conversation` | `object` | No | `{ project?, provider?, modeId?, thinkingOptionId? }`. |
| `prompt` | `string` | No | `1..4,096` UTF-16 code units; requires `policy.conversation.allowPrompt: true`. |
| `attachments` | `array` | No | `0..2` items `{ filename, mimeType, contentBase64 }`; decoded size `<= 4 MiB` each; PNG/JPEG `<= 4096x4096` (`16,777,216` px); PDF `<= 50` pages / `2,000` objects / no scripts, active actions, embedded files, or encryption. |

> Forged identity fields (`callerId`, `ownerId`, `caller`, `keyId`) and unknown fields are rejected with `400 { "error": "invalid_event", "code": "invalid_event" }`.

#### Example: Standard Notification (`201 Created`)

```bash
curl -sS -i -X POST http://127.0.0.1:6766/v1/notifications \
  -H "Authorization: Bearer pn_ci01.example_secret_placeholder_minimum_32_chars" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Integration suite failed on main",
    "body": "Job `api-tests` exited with code `1`.\n\n- Failing spec: `auth.spec.ts`",
    "severity": "error",
    "eventKey": "ci-run-4821",
    "sensitive": true,
    "tags": ["ci", "backend"],
    "clickBehavior": "conversation",
    "conversation": {
      "project": "example-app"
    }
  }'
```

Response (`201` on new acceptance; `200` on idempotent replay or explicit-key retry):

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "status": "accepted",
  "acceptedAt": "2026-01-15T10:30:00.000Z",
  "openedAt": null,
  "rateLimit": {
    "scope": "plugin",
    "limit": 3,
    "remaining": 2,
    "resetAt": "2026-01-15T10:30:12.000Z"
  }
}
```

### `GET /v1/notifications/<uuid>`

```bash
curl -sS http://127.0.0.1:6766/v1/notifications/550e8400-e29b-41d4-a716-446655440000 \
  -H "Authorization: Bearer pn_ci01.example_secret_placeholder_minimum_32_chars"
```

Returns `200` with the allowlisted status DTO (`id`, `status`, `acceptedAt`, `openedAt`, `rateLimit`) — never `title`, `body`, `attachments`, or `inboxUnread`. Returns uniform `404 { "error": "not_found" }` when the ID does not exist, belongs to another caller, or the owning caller/key is disabled or revoked.

---

## 7. Limits, Rate Limits & HTTP Status Codes

### Ingress & Body Limits

| Limit | Value |
| --- | --- |
| Global / per-IP concurrent TCP connections | `64` global / `16` per IP |
| Pre-auth failure throttling | `20` failures / minute per IP (`1,024`-IP LRU, 5-min TTL) -> `429 ingress_rate_limited` |
| Concurrent body reads | `8` global / `2` per caller -> `429 ingress_rate_limited` |
| Max request body size (`maxBodyBytes`) | `256 KiB` (standard) · `512 KiB` (mapping) · `12 MiB` (attachments enabled) |
| HTTP timeouts | Headers `10s`, body read `15s`, total request `30s`, keep-alive `5s`, max headers `16 KiB` |

### Dual-Bucket Delivery Rate Limits

Delivery quotas are enforced atomically across two token buckets (returning the smaller remaining balance under `scope: "plugin"`):

- **Global bucket**: capacity `10`, refills `+1` every `6s`.
- **Per-caller bucket**: capacity `3`, refills `+1` every `12s`.
- When either bucket is empty, the request is rejected with `429 rate_limited` and a `Retry-After` header without consuming tokens from the other bucket.

### Failed-Event Backlog Admission Caps

- **Explicit `eventKey` failed events**: `200` per caller / `1,000` global.
- **One-shot failed events** (no `eventKey`): `50` per caller / `200` global (rate-limited one-shot rows are deleted immediately; other unaccepted one-shot failed rows expire after 5 minutes).
- When full, new submissions receive `503 storage_capacity_reached` while retries of already-stored failed events remain allowed.

### HTTP Status Code Reference

| Status | Error Code(s) | Meaning |
| --- | --- | --- |
| `200` | — | Status query succeeded, or explicit `eventKey` replayed / retried successfully. |
| `201` | — | New notification accepted. |
| `400` | `bad_request`, `invalid_json`, `duplicate_key`, `forbidden_key`, `invalid_event`, `invalid_mapping_input`, attachment validation errors | Malformed HTTP framing, invalid/strict JSON, invalid fields, or invalid image/PDF attachment. |
| `401` | `unauthorized` | Missing, duplicate, malformed, unknown, disabled, revoked, or expired bearer token. |
| `403` | `policy_denied`, `forbidden_source`, `forbidden_severity`, `forbidden_silent_critical`, `forbidden_attachment`, `forbidden_conversation` | Caller or host policy denied the event. |
| `404` | `not_found` | Unknown route, invalid UUID, or unknown/cross-caller/revoked event ID. |
| `405` | `method_not_allowed` | Wrong HTTP method (includes `Allow` header). |
| `408` | `request_timeout` | Headers or body read timed out. |
| `411` | `length_required` | Missing `Content-Length` or `Transfer-Encoding` used on `POST`. |
| `413` | `payload_too_large`, `attachment_too_large` | Body exceeds `maxBodyBytes` or attachment exceeds `4 MiB` decoded. |
| `415` | `unsupported_media_type` | `Content-Type` is not `application/json` (optional `charset=utf-8`). |
| `417` | `expectation_failed` | Request included an `Expect` header. |
| `429` | `rate_limited`, `ingress_rate_limited` | Delivery quota or ingress limit exceeded; honor `Retry-After`. |
| `500` | `internal_error` | Unexpected internal handler error. |
| `503` | `delivery_failed`, `storage_capacity_reached`, `attachment_storage_failed` | Host delivery failed or failed-event backlog/storage unavailable. |

### Safe Retry Pattern

1. Always supply a deterministic `eventKey` (e.g., `"ci-run-4821"`) for retryable workflows.
2. Retry only on `429` (after waiting at least `Retry-After` seconds), `503`, or network timeouts — never blind-retry `400`, `401`, `403`, `413`, or `415`.
3. Re-sending the same `eventKey` after acceptance returns `200` without consuming delivery quota or sending duplicate pushes.
