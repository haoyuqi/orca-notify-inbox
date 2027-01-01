# 架构、授权与隐私说明

[English](architecture-and-privacy.md) | [简体中文](architecture-and-privacy.zh-CN.md)

本文档说明 **Orca Notify Inbox**（`v0.1.0`）在 Orca 宿主机上的运行架构、HTTP 调用方与已配对客户端的双重权限边界、敏感脱敏、附件隔离、Agent 二次重授权及数据留存清理机制。

---

## 1. 宿主机常驻 `trusted-worker` 架构

Orca Notify Inbox 以 `trusted-worker` 插件形式运行在你的 Orca 宿主机本地（`orca-plugin.json` 格式 2，`pluginApi: 1`）。事件存储、HTTP 接入、附件校验、PDF 渲染与 Agent 交接全部在本地宿主机完成——**没有**外部 SaaS 网关、第三方中转账号或云端数据库。

### 数据流总览

```mermaid
flowchart LR
  Sender["本地脚本 / CI / Webhook"] -->|"POST /v1/notifications\n(Bearer pn_keyId.secret)"| Http["SubmitHttpServer\n(私有 IPv4/IPv6 + IngressLimiter)"]
  Http -->|"鉴权 + 校验 + 策略"| Sub["SubmissionService\n(双桶 RateLimiter)"]
  Sub -->|"隔离工作线程校验"| Att["Image & PDF Workers\n-> AttachmentStore (0600)"]
  Sub -->|"投递前落盘"| Db["EventStore\n(node:sqlite WAL, 0600)"]
  Sub -->|"非静默事件\n(敏感事件脱敏)"| Push["Orca notifications.show\n(桌面端 + 移动端中继)"]
  Client["已配对 Orca 桌面端 / 移动端\n(Notify Inbox 面板)"] -->|"InboxAccessGuard\n(宿主机 + 设备 + 面板)"| Inbox["InboxService &\nInboxRealtimeHub"]
  Inbox --> Db
  Client -->|"按需预览"| Prev["AttachmentPreviewService\n(PdfPageRenderer -> RGB PNG)"]
  Prev --> Att
  Client -->|"仅限显式确认"| Agent["AgentLauncher\n(二次重授权 -> agent.launch/resume)"]
  Agent --> Db
```

---

## 2. 安装前本地代码权限披露

在启用 **Orca Notify Inbox** 前，请核对 [`orca-plugin.json`](../orca-plugin.json) 中声明的运行模式与能力权限：

- **执行模式**：`trusted-worker` —— 在当前操作系统用户下于 Orca 宿主机进程上下文中执行本地 Node.js 代码。
- **声明的能力权限**：
  - `notifications:show`：为非静默事件触发 Orca 原生桌面通知与移动端推送中继。
  - `storage:own`：在仅属主可访问的状态目录下持久化配置、`events.sqlite` 与校验后的附件文件。
  - `workspace:read`：在解析 Agent 目标项目时读取工作区/项目元数据。
  - `agent:read`：查询已关联的 Agent 会话（`conversationId`），以便后续打开时聚焦或恢复而非重复创建。
  - `agent:launch`：**仅在**用户于交接确认弹窗中显式确认后，启动或恢复 Orca Agent 会话。

---

## 3. 两条严格隔离的信任边界

Orca Notify Inbox 将**外部 HTTP 提交**与**收件箱浏览/Agent 控制**彻底隔离：

1. **HTTP 提交边界（`CallerAuthenticator`）**：
   - Bearer 令牌（`pn_<keyId>.<secret>`）**仅允许**访问 `POST /v1/notifications` 与 `GET /v1/notifications/<uuid>`。
   - 令牌无法列出收件箱、读取正文、获取附件、修改已读状态、订阅实时更新或启动 Agent。
   - `GET /v1/notifications/<uuid>` 仅返回白名单字段 `{ id, status, acceptedAt, openedAt, rateLimit }`，并校验活跃调用方/密钥归属（`canAccessCallerData`）。

2. **设备与面板访问边界（`InboxAccessGuard`）**：
   - 所有收件箱列表、搜索、详情、已读状态变更、附件预览、实时订阅/同步与 Agent 交接请求均由 `InboxAccessGuard` 拦截校验。
   - 携带 HTTP 令牌标记的请求一律拒绝（`http_token_forbidden`）。
   - 请求必须来自匹配的 Orca 宿主机（`wrong_host`）、经服务端核验的已配对且未吊销设备（`unauthorized_device`、`revoked_device`）以及已授权的 `notify-inbox` / `inbox` 面板或宿主界面（`unauthorized_panel`）；永不信任客户端自报的 `paired: true` 标志。

---

## 4. 敏感事件脱敏与安全渲染

- **推送脱敏**：
  - 普通事件推送正文按 UTF-16 安全截断至 `120` 码元，且绝不向 `notifications.show` 传递附件元数据、宿主机路径、标签或来源字段。
  - 标记 `sensitive: true`（或调用方开启 `policy.requireSensitive: true`）的事件，推送文案会完全替换为通用锁屏提示：标题 `"Orca Notify Inbox"`、正文 `"Open Orca to view this notification."`。
- **收件箱列表脱敏**：
  - 在列表与快照 DTO 中，`sensitive: true` 条目的 `bodyPreview` 为空字符串（`""`），且字面搜索会排除正文内容，同时保留 `title` 可见。
  - 完整正文仅在通过 `InboxAccessGuard` 校验的 `getDetail` 中返回，且加载详情本身不修改投递状态或时间戳。
- **安全 Markdown 与零 `innerHTML`**：
  - 正文统一由 `src/markdown/safe-markdown.ts` 渲染：原始 HTML 一律转义为纯文本；Markdown 图片（`![alt](url)`）渲染为纯文本占位符（`[image: alt]`），绝不自动拉取外链图片；链接严格限制为 `https:`、`http:`、`mailto:` 并附加 `target="_blank" rel="noopener noreferrer"`。
  - 面板全部使用 `textContent` 渲染，内置 9 种语言（`en`、`zh-CN`、`ar`、`ru`、`es`、`fr`、`ja`、`ko`、`pt-BR`）、阿拉伯语 RTL 及浅色/深色主题。

---

## 5. 附件隔离与按需 PDF 渲染

- **默认关闭与隔离校验**：附件默认禁用（`policy.allowAttachments: false`）。开启后，负载（单事件最多 `2` 个、解码后每个 `<= 4 MiB`）会先经严格规范 Base64 解码，再在带 V8 内存上限与超时的独立 `node:worker_threads` 中校验；校验失败不会落盘，也不扣减投递配额。
  - **PNG / JPEG**：校验魔数与声明 MIME 一致、宽高 `1..4096`（`<= 16,777,216` 像素）、块/标记结构完整且无尾随垃圾字节。
  - **PDF**：校验文件头、`%%EOF`、交叉引用、`<= 50` 页、`<= 2,000` 对象与有界 `zlib` 解压（单流 `<= 8 MiB`、总量 `<= 16 MiB`、压缩比 `<= 100x`）；经 `#XX` 名称反转义后拒绝脚本、活动动作、嵌入文件与加密文档。
- **宿主机隔离存储**：原文件以 UUID 和 MIME 派生后缀保存于 `stateDir/attachments/<eventId>/<attachmentId>.<ext>`（目录 `0700`、文件 `0600`、`O_NOFOLLOW`、临时文件原子重命名）。调用方传入的文件名仅做展示清洗，绝不用于路径拼接。
- **按需预览与缓存失效**：PDF 卡片默认**折叠**，打开事件详情不会触发渲染；按页请求时在隔离线程渲染为安全的 RGB PNG（`<= 1600x1600`），新请求会取消旧的在途渲染。客户端预览缓存设有上限（`16` 条 / `16 MiB` LRU），并在切换宿主机、撤销权限 / `403` 或删除事件时立即清空。

---

## 6. Agent 交接、二次重授权与会话复用

- **绝不自动启动**：点击通知或打开详情页绝不会自动启动 Agent（即使 `clickBehavior: "conversation"`）。
- **确认预览**：用户在确认弹窗中核对解析后的项目目录、提供方/模型、模式/思考选项，以及默认**关闭**的宿主机附件路径共享开关。
- **不可信内容包裹**：提示词将外部事件元数据、标题与正文包裹在显式的不可信事件边界标记内（并中和闭合标签逃逸），自定义提示词上限 `4,096` UTF-16 码元。
- **二次重授权**：在真正调用 `agent.launch`（及失败重试）前，`reauthorizeConversationLaunch` 会重新核验实时配置、调用方/密钥活跃归属（`canAccessCallerData`）、`policy.conversation.enabled`、`allowPrompt`、Webhook 映射防绕过、目录规范路径一致性（`lstatSync`/`realpathSync` 防符号链接替换）及模型/模式/思考白名单。
- **单飞锁与会话复用**：按 `eventId` 维护单飞锁，防止双击或多设备并发确认造成重复启动；已持久化的 `conversationId` 会先通过 `agent.read` 检查以聚焦活跃终端或恢复已退出会话；超时或结果不明的启动记录为 `uncertain`，提供显式检查与重试操作，不做静默自动重试。

---

## 7. 数据留存与清理生命周期

- **留存周期（`retentionDays`，`1..365`，默认 `30` 天）**：
  - `accepted` 与 `opened` 事件在超过 `accepted_at` 留存期限后清理（兼容无 `accepted_at` 的历史一次性 `opened` 记录，按 `opened_at` 计算）。
  - 未接收的一次性 `'failed'` 记录在 **5 分钟**后自动清理（排除仍在投递中的 `inFlightEventIds`）；触发 `429` 的一次性记录立即删除。
  - 带显式 `eventKey` 的 `'failed'` 记录在积压上限内予以保留以支持幂等重试。
- **投递与已读状态解耦**：切换 `inbox_unread` 不会改变投递 `status`、`accepted_at`、`opened_at` 或留存时间线。
- **防符号链接附件清理**：过期与孤立附件严格限定在 `stateDir/attachments` 内部清理，不跟随符号链接。

---

## 相关文档

- [代码地图](code-map.md) —— 模块与文件职责清单。
- [开发规范](code-standards.md) —— 实现、隐私与测试不变量。
- [安全策略](../SECURITY.md) —— 漏洞上报渠道与安全设计原则。
- [贡献指南](../CONTRIBUTING.md) —— 分支、评审与发布流程。
