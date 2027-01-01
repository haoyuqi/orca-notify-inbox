# 配置与 HTTP API 指南

[English](configuration-and-http-guide.md) | [简体中文](configuration-and-http-guide.zh-CN.md)

本文档详细说明 **Orca Notify Inbox**（`v0.1.0`）的 `schemaVersion: 2` 配置文件结构、权限要求、调用方认证与密钥轮换、声明式 Webhook 映射以及 HTTP/1.1 提交与状态查询协议。

---

## 1. 目录结构与文件权限

所有运行时配置与持久化数据均保存在仅属主可访问的状态目录（`stateDir`）内：

```text
<stateDir>/                      # 0700，当前用户属主，禁止符号链接
├── config.json                  # 0600 或 0400，<= 64 KiB，禁止符号链接
├── callers/                     # 0700，当前用户属主，禁止符号链接
│   ├── ci-bot.json              # 0600 或 0400，<= 64 KiB，最多 128 个文件
│   └── webhook-alerts.json
├── events.sqlite                # 0600，由 EventStore 自动创建（WAL 模式）
└── attachments/                 # 0700，由 AttachmentStore 自动创建
    └── <eventId>/               # 0700
        └── <attachmentId>.<ext> # 0600（png | jpg | pdf）
```

### 加载时强制安全检查

- **目录权限**：`stateDir` 与 `stateDir/callers` 必须为普通目录（非符号链接），归当前操作系统用户所有，权限必须严格为 `0700`。
- **文件权限**：`config.json` 与所有 `callers/<callerId>.json` 均通过 `O_NOFOLLOW` 打开并经 `fstatSync` 校验：必须为普通文件、当前用户属主、权限为 `0600` 或 `0400`，且体积 `<= 64 KiB`（`65,536` 字节）。
- **严格 JSON 解析**：拒绝重复键（`CONFIG_DUPLICATE_FIELD`）、原型污染键如 `__proto__`（`CONFIG_FORBIDDEN_KEY`）、未知字段（`CONFIG_UNKNOWN_FIELD`）以及非 `schemaVersion: 2` 文件（`CONFIG_INVALID_VERSION`）。
- **调用方数量上限**：`callers/` 下最多允许 `128` 个 `.json` 文件。
- **有效凭据门控（`shouldListen`）**：仅当至少存在一个 `enabled: true` 的调用方且其至少拥有一把未吊销、未过期的密钥时，HTTP 监听服务才会启动。

---

## 2. 全局配置（`config.json`）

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

### 字段说明

| 字段 | 类型 | 默认值 | 校验规则 |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | *必填* | 必须为整数 `2`。 |
| `listen.host` | `string` | `"127.0.0.1"` | 必须为私有 IPv4 或 IPv6 字面量（见下文）。 |
| `listen.port` | `integer` | `6766` | 整数 `1..65535`。 |
| `retentionDays` | `integer` | `30` | 整数 `1..365`。 |
| `conversation` | `object` | *可选* | 默认 Agent 目标：`cwd`（必填 POSIX 绝对路径）、`provider`（必填 `provider/model`，`<= 256` 字符）、可选 `modeId`、`thinkingOptionId`。 |
| `conversationOverrides.projects` | `Record<string, string>` | *可选* | 命名项目目录白名单（`projectId` -> POSIX 绝对目录路径）。 |
| `conversationOverrides.models` | `Record<string, object>` | *可选* | 允许的 `provider/model` 及其可选 `modeIds`、`thinkingOptionIds` 白名单。 |

### 私有监听地址规则

`listen.host` **仅接受**数值形式的私有 IP 字面量：

- **允许的 IPv4**：`127.0.0.0/8`（回环）、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`（RFC 1918）以及 `100.64.0.0/10`（RFC 6598 / 私有覆盖网）。
- **允许的 IPv6**：`::1`（回环）与 `fc00::/7`（唯一本地地址 ULA）。
- **拒绝**：通配地址（`0.0.0.0`、`::`）、主机名（包括 `localhost`）、IPv6 区域后缀（`%eth0`）、链路本地地址（`169.254.0.0/16`、`fe80::/10`）、组播地址及公网 IP。

### 路径安全规则

`conversation.cwd` 与 `conversationOverrides.projects` 中的目录路径必须为 POSIX 绝对路径（`<= 4096` 字符），且不得包含 `.`、`..`、反斜杠 `\`、控制字符或根目录 `/`。

---

## 3. 调用方配置（`callers/<callerId>.json`）

文件名主干 `<callerId>` 必须匹配 `^[a-zA-Z0-9._-]{1,128}$`，且不能为保留名（`.`、`..`、`__proto__`、`constructor`、`prototype`）。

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

### 字段说明

| 字段 | 类型 | 默认值 | 校验规则 |
| --- | --- | --- | --- |
| `schemaVersion` | `2` | *必填* | 必须为 `2`。 |
| `enabled` | `boolean` | `true` | 禁用后无法认证，也无法访问历史记录。 |
| `keys` | `array` | *必填* | `0..5` 把密钥。`id` 与 `tokenHash` 必须在所有调用方间全局唯一。 |
| `keys[].id` | `string` | *必填* | 匹配 `^[A-Za-z0-9_-]{4,32}$`。 |
| `keys[].tokenHash` | `string` | *必填* | 完整令牌的小写 SHA-256 摘要：`^sha256:[0-9a-f]{64}$`。 |
| `keys[].legacy` | `true` | *省略* | 仅在兼容非结构化旧令牌时显式设为 `true`。 |
| `keys[].expiresAt` | `string` | *可选* | 带时区偏移的 ISO-8601 时间戳（`Z` 或 `±HH:MM`）。 |
| `keys[].revokedAt` | `string` | *可选* | 带时区偏移的 ISO-8601 时间戳；达到 `revokedAt <= now` 立即拒收。 |
| `policy.allowedSources` | `string[]` | *不限制* | 非空 `source` 白名单。 |
| `policy.allowAttachments` | `boolean` | `false` | 默认关闭附件；显式 `false` 优先于 `allowedAttachmentTypes`。 |
| `policy.allowedAttachmentTypes` | `string[]` | *开启时允许全部支持类型* | `["image/png", "image/jpeg", "application/pdf"]` 的子集。 |
| `policy.maxSeverity` | `Severity` | `"critical"` | 严重级别上限：`info < warning < error < critical`。 |
| `policy.requireSensitive` | `boolean` | `false` | 单调提升该调用方的所有事件为 `sensitive: true`。 |
| `policy.allowSilentCritical` | `boolean` | `false` | 仅当为 `true` 时允许 `severity: "critical"` 与 `silent: true` 同时使用。 |
| `policy.conversation` | `object` | 禁用 | `{ enabled, allowPrompt?, allowedProjects?, allowedModels?, allowedModeIds? }`。禁止同时配置 `mapping` 与 `allowPrompt: true`。 |
| `defaults` | `object` | *可选* | 调用方默认值（`source`、`severity`、`sensitive`、`silent`、`tags`、`clickBehavior`、`conversation`、`prompt`）。请求字段优先，标签去重合并上限 `16`。 |
| `mapping` | `object` | *可选* | 声明式 Webhook 映射规则（见第 5 节）。 |

---

## 4. 令牌格式、密钥轮换、吊销与旧令牌迁移

### 结构化令牌格式

推荐使用 `pn_<keyId>.<secret>` 格式：

- 正则：`^pn_([A-Za-z0-9_-]{4,32})\.([A-Za-z0-9_-]{32,128})$`
- 前缀 `keyId` 用于索引定位，随后使用 `crypto.timingSafeEqual` 对 `sha256(fullToken)` 进行常量时间比对。
- 本地生成示例：

```bash
KEY_ID="ci01"
SECRET="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
TOKEN="pn_${KEY_ID}.${SECRET}"
HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
```

### 零停机并行轮换

每个调用方最多可同时配置 **5 把密钥**：

1. 生成新令牌 `pn_ci02.<secret>`，在 `callers/<callerId>.json` 的 `keys` 中追加 `{ "id": "ci02", "tokenHash": "sha256:..." }`。
2. 重新加载配置，此时 `ci01` 与 `ci02` 同时生效。
3. 将发送端切换为 `pn_ci02.<secret>` 并验证返回 HTTP `201`。
4. 为 `ci01` 设置 `"revokedAt": "2026-01-15T12:00:00Z"`（或直接删除）并重载配置。旧密钥立即返回 HTTP `401 { "error": "unauthorized" }`。

> **归属隔离说明**：记录归属标识（`ownerId`）由 `(callerId, keyId, tokenHash)` 派生。吊销或替换密钥后，旧密钥身份将无法再查询历史事件状态或通过 Agent 二次重授权。

### 迁移非结构化旧令牌（`legacy: true`）

若现有 Webhook 发送端暂无法改用 `pn_<keyId>.<secret>`：

1. 计算原令牌的 `sha256:` 摘要，并在该密钥条目上显式设置 `"legacy": true`。
2. 迁移阶段添加一把不带 `legacy` 的结构化新密钥。
3. 切换完成后吊销并移除旧密钥条目。

---

## 5. 声明式 Webhook 映射

当调用方配置了 `mapping` 时，原始第三方 JSON 负载会先经编译后的规则映射为标准事件，再统一执行调用方默认值合并与策略校验。

### 允许与禁止的映射字段

- **允许**：`title`（*必填*）、`body`（*必填*）、`source`、`severity`、`timestamp`、`eventKey`、`sensitive`、`silent`、`tags`。
- **禁止**（编译期拒绝）：`conversation`、`prompt`、`attachments`、`clickBehavior`、`callerId`、`ownerId`、`caller`、`keyId`、未知字段及原型链路径段（`__proto__`、`constructor`、`prototype`）。
- **复杂度上限**：路径最多 `8` 段、`16` 次遍历操作，数组下标 `0..99`，候选回退路径最多 `8` 条，模板最长 `4,096` 字符且最多 `32` 个占位符，总路径引用最多 `128` 次，`valueMap` 最多 `64` 项，标签规则/键最多 `16` 项。
- **截断规则**：仅 `title` 与 `body` 支持显式开启 UTF-16 安全的 `truncate: true` / `maxLength`。

### Webhook 调用方示例（`callers/alert-webhook.json`）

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

## 6. HTTP/1.1 API 契约

### 通用规则

- **仅允许精确路由**：
  - `POST /v1/notifications`
  - `GET /v1/notifications/<uuid>`
- 携带查询参数（`?`）、片段（`#`）、百分号编码（`%`）、反斜杠（`\`）或 `..` 一律返回 `404 { "error": "not_found" }`。
- **认证头**：必须仅包含单个 `Authorization: Bearer <token>` 请求头（方案大小写不敏感、单空格、不允许额外令牌或重复头）。所有认证失败统一返回 `401 { "error": "unauthorized" }`。
- **`POST` 报文格式**：必须为 `Content-Type: application/json`（可选 `; charset=utf-8`）并携带明确的 `Content-Length`；缺少 `Content-Length` 或使用 `Transfer-Encoding` 返回 `411`；携带 `Expect` 请求头返回 `417`。
- **安全响应头**：所有响应均附带 `X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`；早期拒绝响应附带 `Connection: close`。

### `POST /v1/notifications`

#### 标准事件字段

| 字段 | 类型 | 必填 | 约束 / 默认值 |
| --- | --- | --- | --- |
| `title` | `string` | 是 | `1..160` 字符，单行（禁止控制字符）。 |
| `body` | `string` | 是 | `1..32,768` 字符，允许多行（`\t`、`\n`、`\r`）。 |
| `source` | `string` | 否 | `1..128` 字符；默认取 `caller.defaults.source`，再回退到 `callerId`。 |
| `severity` | `string` | 否 | `info` \| `warning` \| `error` \| `critical`；默认 `info`。 |
| `timestamp` | `string` | 否 | 带显式时区偏移的 ISO-8601 时间戳（`Z` 或 `±HH:MM`）。 |
| `eventKey` | `string` | 否 | `1..128` 字符，用于幂等去重与重试；省略时自动生成一次性 UUID。 |
| `sensitive` | `boolean` | 否 | 默认 `false`；若 `policy.requireSensitive: true` 则强制提升为 `true`。 |
| `silent` | `boolean` | 否 | 默认 `false`；为 `true` 时仅入收件箱不发系统推送。 |
| `tags` | `string[]` | 否 | `0..16` 项，每项 `1..64` 字符（与默认值合并后上限 `16`）。 |
| `clickBehavior` | `string` | 否 | `details`（默认）\| `conversation`。 |
| `conversation` | `object` | 否 | `{ project?, provider?, modeId?, thinkingOptionId? }`。 |
| `prompt` | `string` | 否 | `1..4,096` UTF-16 码元；需开启 `policy.conversation.allowPrompt: true`。 |
| `attachments` | `array` | 否 | `0..2` 项 `{ filename, mimeType, contentBase64 }`；解码后单项 `<= 4 MiB`；PNG/JPEG `<= 4096x4096`（`16,777,216` 像素）；PDF `<= 50` 页 / `2,000` 对象，禁止脚本、活动动作、嵌入文件与加密。 |

> 伪造身份字段（`callerId`、`ownerId`、`caller`、`keyId`）及未知字段会被拒绝并返回 `400 { "error": "invalid_event", "code": "invalid_event" }`。

#### 示例：提交标准通知（`201 Created`）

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

响应示例（首次接收返回 `201`，同 `eventKey` 重放或失败重试成功返回 `200`）：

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

成功返回 `200` 及白名单状态字段（`id`、`status`、`acceptedAt`、`openedAt`、`rateLimit`），绝不暴露 `title`、`body`、`attachments` 或 `inboxUnread`。对于不存在、跨调用方或已禁用/吊销密钥的记录，统一返回 `404 { "error": "not_found" }`。

---

## 7. 限流、容量上限与 HTTP 状态码

### 入口与请求体上限

| 限制项 | 阈值 |
| --- | --- |
| 全局 / 单 IP 并发 TCP 连接数 | 全局 `64` / 单 IP `16` |
| 认证前失败限流 | 单 IP 每分钟 `20` 次失败（`1,024` IP 有界 LRU，5 分钟 TTL）-> `429 ingress_rate_limited` |
| 并发请求体读取槽位 | 全局 `8` / 单调用方 `2` -> `429 ingress_rate_limited` |
| 最大请求体体积（`maxBodyBytes`） | 标准 `256 KiB` · 映射 `512 KiB` · 开启附件 `12 MiB` |
| HTTP 超时与头大小 | 请求头 `10s`、正文读取 `15s`、总请求 `30s`、Keep-Alive `5s`、最大头 `16 KiB` |

### 双桶投递速率限制

投递配额通过全局桶与单调用方桶原子执行（响应中仅暴露较低余量，`scope: "plugin"`）：

- **全局桶**：容量 `10`，每 `6s` 补充 `+1`。
- **单调用方桶**：容量 `3`，每 `12s` 补充 `+1`。
- 任一桶耗尽时返回 `429 rate_limited` 与 `Retry-After`，且不会扣减另一桶配额。

### 失败事件积压上限

- **显式 `eventKey` 失败记录**：单调用方 `200` / 全局 `1,000`。
- **一次性（无 `eventKey`）失败记录**：单调用方 `50` / 全局 `200`（触发 `429` 的一次性记录会立即删除，其余未接收的一次性失败记录 5 分钟后过期清理）。
- 达到上限时，新提交返回 `503 storage_capacity_reached`，而对已落盘失败记录的显式重试仍可继续。

### HTTP 状态码速查表

| 状态码 | 错误码 | 含义 |
| --- | --- | --- |
| `200` | — | 状态查询成功，或显式 `eventKey` 幂等重放/重试成功。 |
| `201` | — | 新通知已接收。 |
| `400` | `bad_request`, `invalid_json`, `duplicate_key`, `forbidden_key`, `invalid_event`, `invalid_mapping_input`, 附件校验错误 | HTTP 报文格式错误、严格 JSON 错误、字段非法或图片/PDF 附件校验失败。 |
| `401` | `unauthorized` | 缺少、重复、格式错误、未知、已禁用、已吊销或已过期的 Bearer 令牌。 |
| `403` | `policy_denied`, `forbidden_source`, `forbidden_severity`, `forbidden_silent_critical`, `forbidden_attachment`, `forbidden_conversation` | 调用方或宿主机策略拒绝该事件。 |
| `404` | `not_found` | 路由不存在、UUID 格式非法，或记录不存在/跨调用方/已吊销。 |
| `405` | `method_not_allowed` | HTTP 方法不支持（附带 `Allow` 响应头）。 |
| `408` | `request_timeout` | 请求头或正文读取超时。 |
| `411` | `length_required` | `POST` 缺少 `Content-Length` 或使用了 `Transfer-Encoding`。 |
| `413` | `payload_too_large`, `attachment_too_large` | 请求体超过 `maxBodyBytes` 或附件解码后超过 `4 MiB`。 |
| `415` | `unsupported_media_type` | `Content-Type` 不是 `application/json`（可选 `charset=utf-8`）。 |
| `417` | `expectation_failed` | 请求包含 `Expect` 请求头。 |
| `429` | `rate_limited`, `ingress_rate_limited` | 触发投递配额或入口限流，请按 `Retry-After` 退避重试。 |
| `500` | `internal_error` | 服务端内部未预期异常。 |
| `503` | `delivery_failed`, `storage_capacity_reached`, `attachment_storage_failed` | 宿主投递失败、失败积压已满或附件落盘失败。 |

### 安全重试模式

1. 需要可靠投递的脚本或流水线务必提供确定性的 `eventKey`（例如 `"ci-run-4821"`）。
2. 仅对 `429`（等待至少 `Retry-After` 秒后）、`503` 或网络超时执行重试；切勿对 `400`、`401`、`403`、`413`、`415` 盲目重试。
3. 事件一旦进入 `accepted` 或 `opened` 状态，重复发送相同 `eventKey` 将直接返回 `200`，不消耗配额也不重复推送。
