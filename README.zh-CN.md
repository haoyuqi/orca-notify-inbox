# Orca Notify Inbox

[English](README.md) | [简体中文](README.zh-CN.md)

**Orca Notify Inbox**（插件 ID：`notify-inbox`，版本 `v0.1.0`）是一款常驻于 Orca 宿主机的插件。它可以让本地脚本、CI 流水线、监控任务和 Webhook 直接向你的 Orca 宿主机发送私有通知；你可以通过已配对的 Orca 桌面端或移动端在收件箱面板中查看通知，并在显式确认后再交由 Orca Agent 进行排查。

## 核心特性

- **纯宿主机架构（无外部网关、无第三方账号）**：以 `trusted-worker` 模式运行在 Orca 宿主机本地，不依赖外部中转服务、不注册第三方账号、零原生 npm 依赖（仅使用 Node.js 内置 `node:sqlite` 与标准库）。
- **私有 HTTP 接入与最小权限调用方**：仅允许绑定私有 IPv4/IPv6 字面量地址（默认 `127.0.0.1:6766`）；使用 SHA-256 哈希保存 `pn_<keyId>.<secret>` 令牌，单调用方最多支持 5 把密钥并行轮换，并按调用方执行细粒度策略控制。
- **原生推送、静默投递与敏感脱敏**：通过 Orca 原生 `notifications.show` 触发桌面与远程移动端推送；支持 `silent: true` 仅入收件箱不推送；对 `sensitive: true` 通知在锁屏推送中使用通用占位文案，并在列表视图中隐藏正文摘要。
- **声明式 Webhook 映射**：支持通过预编译且受限的路径/模板/值映射规则接收第三方原始 JSON Webhook，同时在编译期强制禁止映射调用方覆盖 `conversation`、`prompt`、`attachments` 和 `clickBehavior`。
- **隔离的图片与 PDF 预览**：附件默认关闭，按调用方显式开启（支持 `image/png`、`image/jpeg`、`application/pdf`，单事件最多 2 个、每个解码后最大 4 MiB），在隔离工作线程中校验，以仅属主权限落盘，并按需渲染（PDF 默认折叠，按页渲染为安全的 RGB PNG）。
- **安全 Markdown、9 种语言与 RTL/主题支持**：零原始 HTML 渲染，严格过滤 `https:`/`http:`/`mailto:` 链接；内置 9 种界面语言（`en`、`zh-CN`、`ar`、`ru`、`es`、`fr`、`ja`、`ko`、`pt-BR`），完整支持阿拉伯语 RTL 布局与浅色/深色主题。
- **二次确认的 Agent 交接**：点击通知或打开详情永远不会自动启动 Agent。发起 Agent 排查前必须经过预览确认弹窗（默认不共享宿主机附件路径），后续再次打开会优先复用已持久化的 `conversationId`。

## 运行环境要求

| 要求项 | 支持状态 | 说明 |
| --- | --- | --- |
| **Orca 版本** | `>= 1.4.248`（`pluginApi: 1`，Host API `>= 1.2`） | 声明于 [`orca-plugin.json`](orca-plugin.json)。 |
| **完整 Orca 桌面端 / Electron Serve** | **支持** | 在无头（headless）Linux 宿主机上，需配合虚拟显示（如 Xvfb）运行 Orca Electron Serve。 |
| **独立 `orcad` 守护进程** | **不支持** | 独立 `orcad` 不提供插件 Worker Host API；插件会安全失败（fail closed），不会开启 HTTP 监听端口。 |
| **Node.js（构建与测试）** | `>= 22.18.0` | 用于内置 `node:sqlite` 与原生 TypeScript 测试运行器。 |

关于两类运行时的差异、虚拟显示配置及各系统通知权限行为，请参阅[运维、安装升级与故障排查指南](docs/operations-and-troubleshooting.zh-CN.md)。

## 快速开始

### 1. 构建并安装

构建编译产物（`dist/`），将发布文件（`orca-plugin.json`、`LICENSE`、`README.md`、`SECURITY.md`、`panel/`、`dist/`）安装到 Orca 宿主机插件目录，随后启用 **Orca Notify Inbox** 并授予其声明的能力权限：

```bash
npm ci
npm run build
```

### 2. 初始化仅属主可访问的配置

以严格的 `0700` 权限创建状态目录与调用方目录，配置文件权限必须为 `0600`（或 `0400`）：

```bash
STATE_DIR="${ORCA_NOTIFY_STATE_DIR:-$HOME/.local/share/orca-notify-inbox}"
mkdir -p "$STATE_DIR/callers"
chmod 700 "$STATE_DIR" "$STATE_DIR/callers"
```

生成结构化调用方令牌（`pn_<keyId>.<secret>`）并计算其 `sha256:` 摘要（切勿在 `callers/*.json` 中存放明文令牌）：

```bash
KEY_ID="demo01"
SECRET="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
TOKEN="pn_${KEY_ID}.${SECRET}"
TOKEN_HASH="sha256:$(printf '%s' "$TOKEN" | sha256sum | awk '{print $1}')"
```

创建 `$STATE_DIR/config.json`（权限 `0600`）：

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

创建 `$STATE_DIR/callers/ci-bot.json`（权限 `0600`）：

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

将占位 `tokenHash` 替换为上一步生成的 `$TOKEN_HASH`，并设置权限：

```bash
chmod 600 "$STATE_DIR/config.json" "$STATE_DIR/callers/ci-bot.json"
```

> 仅当至少存在一个已启用调用方且拥有未吊销、未过期密钥时（`shouldListen: true`），HTTP 监听服务才会启动。

### 3. 提交一条通知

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

新事件投递成功将返回 HTTP `201`，包含 `{ "id", "status": "accepted", "acceptedAt", "openedAt", "rateLimit" }`。

### 4. 查询投递状态

```bash
curl -sS http://127.0.0.1:6766/v1/notifications/<event-uuid> \
  -H "Authorization: Bearer pn_demo01.<32-to-128-char-secret>"
```

状态接口仅返回白名单字段（`id`、`status`、`acceptedAt`、`openedAt`、`rateLimit`）。对于不存在、跨调用方或已被吊销的记录，统一返回 HTTP `404 { "error": "not_found" }`。

### 5. 提交静默通知

设置 `"silent": true` 可将事件写入收件箱而不触发系统推送通知（仍计入投递配额；`critical` 级别静默通知需开启 `policy.allowSilentCritical: true`）：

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

### 6. 轮换调用方密钥

1. 在 `callers/ci-bot.json` 的 `keys` 数组中追加第二把密钥（例如 `"id": "demo02"`，单调用方最多 5 把）并重新加载配置。
2. 将发送端切换为 `pn_demo02.<new-secret>` 并确认返回 `201`。
3. 为 `"demo01"` 添加 `"revokedAt": "2026-01-15T12:00:00Z"`（或直接移除）并重载配置。旧密钥请求会立即收到 HTTP `401 { "error": "unauthorized" }`。

### 7. 在收件箱中查看并启动 Agent

1. 通过 Orca 状态栏未读角标或命令 `Notify Inbox: Open Inbox`（`inbox.open`）打开 **Notify Inbox** 面板。
2. 选择通知即可查看经安全 Markdown 渲染的完整正文以及可选的图片/PDF 预览；仅在详情加载成功后才会将其标记为已读。
3. 点击 **Investigate with Agent** 打开确认预览，核对目标项目目录、模型/提供方以及默认关闭的附件共享开关，显式确认后才会启动或恢复该事件关联的 Orca Agent 会话。

## 文档索引

| 文档 | English | 简体中文 |
| --- | --- | --- |
| 项目概览与快速开始 | [README.md](README.md) | [README.zh-CN.md](README.zh-CN.md) |
| 配置与 HTTP API 指南 | [docs/configuration-and-http-guide.md](docs/configuration-and-http-guide.md) | [docs/configuration-and-http-guide.zh-CN.md](docs/configuration-and-http-guide.zh-CN.md) |
| 运维、安装升级与故障排查 | [docs/operations-and-troubleshooting.md](docs/operations-and-troubleshooting.md) | [docs/operations-and-troubleshooting.zh-CN.md](docs/operations-and-troubleshooting.zh-CN.md) |
| 架构、授权与隐私说明 | [docs/architecture-and-privacy.md](docs/architecture-and-privacy.md) | [docs/architecture-and-privacy.zh-CN.md](docs/architecture-and-privacy.zh-CN.md) |
| Orca 插件目录上架文案 | [docs/directory/listing.en.md](docs/directory/listing.en.md) | [docs/directory/listing.zh-CN.md](docs/directory/listing.zh-CN.md) |
| 代码地图与开发规范 | [docs/code-map.md](docs/code-map.md) · [docs/code-standards.md](docs/code-standards.md) | — |
| 安全策略与贡献指南 | [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) | — |

## 安全与隐私摘要

- **私有网络绑定**：拒绝通配地址（`0.0.0.0`、`::`）、主机名、链路本地地址、组播地址及公网 IP。
- **严格文件边界**：强制 `0700` 目录、`0600`/`0400` 配置文件、`0600` SQLite 数据库与附件文件、`O_NOFOLLOW` 拒绝符号链接及当前用户属主校验。
- **设备与令牌隔离**：HTTP Bearer 令牌仅可访问 `POST /v1/notifications` 与 `GET /v1/notifications/<uuid>`。收件箱读取、附件预览与 Agent 交接必须通过受保护的 Orca 宿主机 + 已配对设备 + 授权面板上下文（`InboxAccessGuard`）。
- **Agent 二次重授权**：在真正启动或重试 Agent 前，会再次校验实时配置、调用方/密钥归属、规范化项目目录路径与各项白名单。
- **负责任披露**：如发现安全漏洞，请按 [SECURITY.md](SECURITY.md) 中的私密渠道上报。

## 许可证

基于 [MIT License](LICENSE) 发布。
