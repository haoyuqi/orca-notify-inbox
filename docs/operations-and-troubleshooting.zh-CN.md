# 运维、安装升级与故障排查指南

[English](operations-and-troubleshooting.md) | [简体中文](operations-and-troubleshooting.zh-CN.md)

本文档说明 **Orca Notify Inbox**（`v0.1.0`）的运行环境差异、无头 Linux 部署注意事项、网络传输边界、安装/升级/卸载流程以及常见故障排查矩阵。

---

## 1. 两类 Orca 运行时对比：完整 Orca / Electron Serve 与独立 `orcad`

Orca Notify Inbox 以 `trusted-worker` 插件模式运行（`manifestVersion: 2`、`pluginApi: 1`），要求 **Orca `>= 1.4.248`** 且 **Host API `>= 1.2`**。

| 维度 | 完整 Orca 桌面端 / Electron Serve | 独立 `orcad` 守护进程 |
| --- | --- | --- |
| **插件 Worker 支持** | **支持** | **不支持** |
| **Host API（`notifications.show`、`storage.*`、`statusBar.update`）** | 可用 | 不可用 |
| **启动行为** | 诊断 API 与能力权限（`supported` 或 `degraded`），启动常驻 Worker，并在存在有效密钥时开启 HTTP 监听。 | 安全失败（`level: "unsupported"`，`code: "unsupported_runtime"` 或 `missing_required_methods`），**不开启任何** HTTP 监听端口。 |
| **无头 Linux 运行** | 支持通过 Electron Serve 配合虚拟显示（如 `xvfb-run` / Xvfb）运行。 | 不适用于插件 Worker。 |
| **移动端推送中继** | 当宿主机接收 `notifications.show` 后由 Orca 中继至已配对移动端。 | 不可用。 |

### 无头 Linux 与图形依赖

在无头（headless）Linux 服务器上运行 Orca Electron Serve 时：

- **虚拟显示**：Electron 依赖显示服务（可通过 `xvfb-run` / `Xvfb` 提供）以及 Orca 所需的常规图形共享库（GTK/NSS/GBM/libnotify 等）。
- **不依赖系统密钥环**：当无头 Linux 上的 Orca 报告 `secrets.protection: "unavailable"` 时，Orca Notify Inbox **不会**依赖系统密钥环 `secrets.set`，而是直接通过 `0700` 目录下的 `0600`/`0400` 哈希配置文件完成调用方鉴权。
- **降级模式（`degraded`）**：当必需方法（`notifications.show`、`storage.get`、`storage.set`、`statusBar.update`）和必需能力（`notifications:show`、`storage:own`）均就绪，但可选 Agent 方法（`workspace.list`、`project.list`、`agents.list`、`agent.launch`、`agent.resume`）缺失时，插件会以降级模式启动，保证通知接收与收件箱浏览仍可用。

### 操作系统通知权限与移动端推送语义

- **macOS 与 Linux 桌面**：请在系统通知设置中允许 Orca 显示通知，以确保桌面横幅正常弹出。
- **移动端客户端**：在已配对的移动设备上为 Orca 开启推送通知权限。
- **无头环境 `delivered: false` 语义**：在没有本地桌面通知守护进程的无头 Electron Serve 宿主机上，`orca.host.call('notifications.show', ...)` 可能正常返回 `{ delivered: false }`。Orca Notify Inbox 会将所有未抛错的返回视为 `outcome: "sent"`（`hostAccepted: true`、`mobileReceipt: "unconfirmed"`），避免盲目重试导致移动端重复推送；同理，`{ delivered: true }` 仅代表本地桌面已显示，并不等同于移动端已送达回执。

### 网络与传输边界

- 当发送端位于同一台宿主机时，保持 `listen.host` 为默认的 `127.0.0.1`。
- 如需跨主机发送，请通过 **SSH 端口转发隧道**、**私有覆盖网络**（如 `100.64.0.0/10` 或 RFC 1918 私网地址）或宿主机上的 **TLS 认证反向代理**传输。
- **切勿**将 HTTP 监听暴露在公网接口，或在不可信网络中以明文方式暴露。插件本身已强制拒绝 `0.0.0.0`、`::`、主机名及公网 IP。

---

## 2. 安装、升级与卸载

### 安装步骤

1. **构建插件产物**（需 Node.js `>= 22.18.0`）：
   ```bash
   npm ci
   npm run build
   npm run release:dry-run
   ```
2. **复制发布文件**（`orca-plugin.json`、`LICENSE`、`README.md`、`SECURITY.md`、`panel/`、`dist/`）到 Orca 宿主机插件目录下的 `notify-inbox/`。
3. **初始化安全状态目录与配置**（目录 `0700`，文件 `0600`）：
   ```bash
   STATE_DIR="${ORCA_NOTIFY_STATE_DIR:-$HOME/.local/share/orca-notify-inbox}"
   mkdir -p "$STATE_DIR/callers"
   chmod 700 "$STATE_DIR" "$STATE_DIR/callers"
   # 编写 config.json 与 callers/<callerId>.json（参见《配置与 HTTP API 指南》）
   chmod 600 "$STATE_DIR/config.json" "$STATE_DIR/callers/"*.json
   ```
4. **启用并授权**：在 Orca 中启用 **Orca Notify Inbox**，确认其申请的能力权限（`notifications:show`、`storage:own`、`workspace:read`、`agent:read`、`agent:launch`）。
5. **验证启动**：确认状态栏出现 Notify Inbox 角标，并使用 `curl` 向 `http://127.0.0.1:6766/v1/notifications` 发送测试通知。

### 升级与 SQLite 迁移

1. **升级前备份数据库**（先停用插件或停止 Orca）：
   ```bash
   cp -p "$STATE_DIR/events.sqlite" "$STATE_DIR/events.sqlite.bak"
   ```
2. **替换插件文件**为新版本并重新启用插件。
3. **自动事务迁移**：`EventStore` 在启动时检查 `PRAGMA user_version`，并在 `BEGIN IMMEDIATE` 事务中执行模式迁移（`0 -> 1 -> 2`）。若任一步骤失败，SQLite 会执行原子 `ROLLBACK`，避免数据库处于半迁移状态。
4. **回滚步骤**：如需回滚版本，先停用插件，恢复旧版插件产物以及升级前的 `events.sqlite.bak` 备份（保持 `0600` 权限），再重新启用。

### 卸载与彻底清理

1. 在 Orca 中停用并移除 `notify-inbox` 插件（触发 `dispose()`，关闭 HTTP 监听、实时订阅与进行中的 PDF 渲染任务）。
2. 如确认不再需要历史通知、附件与配置，可直接删除状态目录：
   ```bash
   rm -rf "$STATE_DIR"
   ```

---

## 3. 故障排查矩阵

| 现象 / 错误码 | 常见原因 | 排查与解决方法 |
| --- | --- | --- |
| `unsupported_runtime` / `missing_required_methods` | 运行在独立 `orcad` 或 Orca `< 1.4.248`。 | 切换至完整 Orca 桌面端或 Orca Electron Serve `>= 1.4.248`（无头 Linux 配合 Xvfb）。 |
| `missing_required_capabilities` | 未授予 `notifications:show` 或 `storage:own` 权限。 | 在 Orca 中重新批准插件权限并重载。 |
| `CONFIG_INSECURE_PERMISSIONS` | 目录非 `0700`、配置文件非 `0600`/`0400`，或属主与运行用户不一致。 | 执行 `chmod 700 "$STATE_DIR" "$STATE_DIR/callers"` 与 `chmod 600 "$STATE_DIR/config.json" "$STATE_DIR/callers/"*.json`，并确认属主正确。 |
| `CONFIG_SYMLINK_REJECTED` | `stateDir`、`callers/`、`config.json` 或调用方文件是符号链接。 | 替换为真实目录与普通文件。 |
| `shouldListen: false`（未开启监听端口） | 不存在已启用且拥有有效（未吊销、未过期）密钥的调用方。 | 确认至少有一个 `callers/<id>.json` 中 `"enabled": true` 且 `keys[]` 含有效密钥。 |
| 启动报错 `EADDRINUSE` | `listen.host:listen.port`（默认 `127.0.0.1:6766`）已被占用。 | 释放端口或在 `config.json` 中修改 `listen.port` 后重启插件。 |
| HTTP `401 unauthorized` | 缺少或重复 `Authorization` 头、令牌格式不符、密钥错误、调用方已禁用或密钥已吊销/过期。 | 发送单个 `Authorization: Bearer pn_<keyId>.<secret>` 头，核对 `sha256:` 哈希与密钥状态。 |
| HTTP `403 forbidden_*` | 调用方或宿主机策略拒绝了 `source`、`severity`、静默 `critical`、附件或 `conversation`/`prompt`。 | 检查 `callers/<callerId>.json` 中的 `policy` 与 `config.json` 中的 `conversationOverrides`。 |
| HTTP `411 length_required` | `POST` 缺少 `Content-Length` 或使用了 `Transfer-Encoding: chunked`。 | 发送定长 JSON 请求体并携带 `Content-Length`。 |
| HTTP `413 payload_too_large` / `attachment_too_large` | 请求体超过 `maxBodyBytes`（`256 KiB` / `512 KiB` / `12 MiB`）或附件解码后超过 `4 MiB`。 | 缩小正文/附件体积，或按需为调用方开启附件策略。 |
| HTTP `415 unsupported_media_type` | `Content-Type` 不是 `application/json`（可选 `; charset=utf-8`）。 | 设置 `-H "Content-Type: application/json"`。 |
| HTTP `429 rate_limited` / `ingress_rate_limited` | 触发双桶投递配额（全局 `10` / 调用方 `3`）、认证前失败限流（`20`/分钟/IP）或并发读取上限（全局 `8` / 调用方 `2`）。 | 至少等待 `Retry-After` 秒后使用相同 `eventKey` 重试。 |
| HTTP `503 delivery_failed` / `storage_capacity_reached` | 宿主机 `notifications.show` 抛错/超时，或失败积压已满（显式 `200`/`1,000`；一次性 `50`/`200`）。 | 检查 Orca 宿主机状态，退避后使用相同 `eventKey` 重试。 |
| 附件被拒（`invalid_image_signature`、`mime_mismatch`、`image_dimensions_exceeded`、`pdf_active_content_rejected`、`pdf_encrypted`、`pdf_embedded_file_rejected`、`pdf_page_limit_exceeded`、`pdf_decompression_bomb`） | MIME 伪造、文件损坏、图片超过 `4096x4096`，或 PDF 含脚本/活动动作/加密/嵌入文件/超过 `50` 页。 | 重新导出合规 PNG/JPEG（`<= 4096x4096`、`<= 4 MiB`）或无加密、无脚本、无嵌入文件的扁平 PDF（`<= 50` 页）。 |
| 返回 `201` 但移动端未收到推送 | 设备未配对、移动端系统推送被关闭，或事件设置了 `silent: true`。 | 检查 Orca 设备配对状态、手机通知权限，并确认 `silent` 为 `false`。 |
| Agent 启动状态为 `uncertain` 或 `session_lost` | `agent.launch` 超时或异常结果不明（`uncertain`），或已有会话已被删除（`session_lost`）。 | 先执行**检查已有会话**（`check_existing`）再决定是否重试（`retry_after_check`）；遇 `session_lost` 时需用户显式确认启动替代会话（`start_new_after_confirm`）。 |
