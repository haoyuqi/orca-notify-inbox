# Orca 插件目录上架文案（简体中文）

[English](listing.en.md) | [简体中文](listing.zh-CN.md)

## 基本信息

- **插件 ID**：`notify-inbox`
- **显示名称**：Orca Notify Inbox
- **版本**：`0.1.0`
- **许可证**：MIT
- **执行模式**：`trusted-worker`
- **最低 Orca 版本**：`>= 1.4.248`（`pluginApi: 1`，Host API `>= 1.2`）
- **代码仓库**：`https://github.com/haoyuqi/orca-notify-inbox`

## 一句话简介

纯宿主机运行的私有通知收件箱与二次确认 Agent 交接插件。

## 详细介绍

**Orca Notify Inbox** 让你的本地脚本、CI/CD 流水线、监控任务与 Webhook 无需任何外部网关、SaaS 中转或第三方账号，直接向你的 Orca 宿主机发送结构化通知。你可以在已配对的 Orca 桌面端与移动端收件箱面板中浏览安全渲染的通知内容、按需预览经过隔离校验的图片与 PDF 附件，并在显式确认后再交由 Orca Agent 启动排查会话。

## 核心亮点

- **纯宿主机直连投递**：仅监听私有 IPv4/IPv6 地址（默认 `127.0.0.1:6766`），使用 SHA-256 哈希保存 `pn_<keyId>.<secret>` 调用方密钥，支持单调用方最多 5 把密钥并行无感轮换与双桶原子限流。
- **原生推送、静默模式与锁屏脱敏**：通过 Orca 原生 `notifications.show` 触发桌面与远程移动端推送；支持 `silent: true` 仅入收件箱不推送；`sensitive: true` 通知在锁屏使用通用占位提示并在列表隐藏正文摘要。
- **声明式 Webhook 映射**：通过预编译且受限的路径/模板/值映射规则接收第三方 JSON Webhook，同时禁止映射调用方覆盖 Agent 目标或自定义提示词。
- **隔离的图片与 PDF 预览**：附件按调用方显式开启，PNG/JPEG/PDF 均在隔离工作线程中校验并以 `0600` 仅属主权限落盘，PDF 默认折叠并按页渲染为安全 RGB PNG。
- **安全 Markdown 与 9 语言界面**：零原始 HTML 渲染，严格过滤 `https:`/`http:`/`mailto:` 链接；支持 9 种界面语言（`en`、`zh-CN`、`ar`、`ru`、`es`、`fr`、`ja`、`ko`、`pt-BR`）、阿拉伯语 RTL 与浅色/深色主题。
- **显式确认的 Agent 交接**：点击通知绝不自动启动 Agent；启动前可核对目标项目目录、提供方/模型与默认关闭的附件路径共享开关，并自动复用已持久化的 `conversationId` 会话。

## 权限与能力披露

本插件以 `trusted-worker` 模式在 Orca 宿主机本地运行，申请以下能力权限：

| 能力权限 | 用途说明 |
| --- | --- |
| `notifications:show` | 为非静默通知显示桌面系统通知并中继推送至已配对移动端。 |
| `storage:own` | 在仅属主可访问的目录中持久化配置、SQLite 通知记录（`events.sqlite`）及校验后的附件。 |
| `workspace:read` | 在准备 Agent 交接预览时解析目标项目目录。 |
| `agent:read` | 查询已关联的 `conversationId` 会话，以便后续打开时聚焦或恢复而非重复创建。 |
| `agent:launch` | **仅在**用户于确认弹窗中显式点击确认后启动或恢复 Orca Agent 会话。 |

## 运行环境要求

- **支持**：完整 Orca 桌面端或 Orca Electron Serve（`>= 1.4.248`）；在无头 Linux 服务器上需配合虚拟显示（如 `Xvfb`）运行 Electron Serve。
- **不支持**：独立 `orcad` 守护进程不提供插件 Worker Host API，插件会安全失败且不开启监听端口。

## 隐私声明

- 所有通知、凭据哈希与附件均仅保存在你的 Orca 宿主机本地（`0700` / `0600` 仅属主权限）。
- 不收集遥测或分析数据，不依赖任何外部通知网关或第三方账号。
- 敏感通知不会在锁屏暴露标题与正文；在用户显式确认交接前，事件内容绝不会发送给模型提供方。

## 界面预览

- ![桌面分栏视图（浅色主题）](assets/inbox-split-light.svg)
- ![附件与按需 PDF 预览（深色主题）](assets/inbox-attachments-dark.svg)
- ![Agent 排查确认弹窗](assets/agent-handoff-confirm.svg)

## 社区插件免责声明

**Orca Notify Inbox** 是由 `haoyuqi` 维护的独立开源社区插件（MIT 许可证），与 Orca 官方团队无隶属、背书或官方支持关系。在启用任何 `trusted-worker` 插件前，请先审阅源代码及声明的能力权限。
