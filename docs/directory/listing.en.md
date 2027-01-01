# Orca Plugin Directory Listing (English)

[English](listing.en.md) | [简体中文](listing.zh-CN.md)

## Metadata

- **Plugin ID**: `notify-inbox`
- **Display Name**: Orca Notify Inbox
- **Version**: `0.1.0`
- **License**: MIT
- **Execution Mode**: `trusted-worker`
- **Minimum Orca Version**: `>= 1.4.248` (`pluginApi: 1`, Host API `>= 1.2`)
- **Repository**: `https://github.com/haoyuqi/orca-notify-inbox`

## Tagline

Private, host-only notification inbox and confirmed Agent handoff for your Orca host.

## Summary

**Orca Notify Inbox** lets your local scripts, CI/CD jobs, monitoring checks, and webhooks push structured notifications directly to your own Orca host — without external gateways, SaaS relays, or third-party accounts. Review notifications in a responsive Inbox panel on paired Orca desktop and mobile clients, inspect validated image and PDF previews on demand, and start an Orca Agent investigation only after your explicit confirmation.

## Key Features

- **Direct Host-Only Delivery**: Listens strictly on private IPv4/IPv6 addresses (`127.0.0.1:6766` by default) with SHA-256 hashed `pn_<keyId>.<secret>` caller keys, up to 5 parallel keys per caller for zero-downtime rotation, and atomic dual-bucket rate limiting.
- **Native Push, Silent Mode & Lock-Screen Redaction**: Uses Orca's native `notifications.show` for desktop and remote mobile push relay, supports `silent: true` inbox-only events, and masks `sensitive: true` events with generic push text and hidden list previews.
- **Declarative Webhook Mapping**: Transform incoming JSON webhooks using compiled, bounded path/template/valueMap rules while preventing mapped callers from overriding Agent targets or prompts.
- **Isolated Image & PDF Previews**: Opt-in per-caller PNG, JPEG, and PDF attachments are validated in isolated worker threads, stored with owner-only `0600` permissions, and rendered on demand (PDFs collapsed by default to safe RGB PNGs).
- **Safe Markdown & 9-Locale UI**: Zero raw HTML rendering with strict `https:`/`http:`/`mailto:` link filtering across 9 locales (`en`, `zh-CN`, `ar`, `ru`, `es`, `fr`, `ja`, `ko`, `pt-BR`), full Arabic RTL layout, and light/dark themes.
- **Explicit Agent Handoff**: Clicking a notification never launches an Agent automatically. Review the target project, provider/model, and default-off attachment sharing toggle before confirming, with automatic reuse of existing `conversationId` sessions.

## Permissions & Capabilities Disclosure

This plugin runs as a local `trusted-worker` inside your Orca host process and requests the following capabilities:

| Capability | Purpose |
| --- | --- |
| `notifications:show` | Display native desktop notifications and relay pushes to paired mobile clients for non-silent events. |
| `storage:own` | Store owner-only configuration, SQLite event history (`events.sqlite`), and validated attachments. |
| `workspace:read` | Resolve target project directories when preparing an Agent handoff preview. |
| `agent:read` | Check existing `conversationId` sessions so repeat opens focus or resume instead of duplicating conversations. |
| `agent:launch` | Start or resume an Orca Agent conversation **only after** explicit user confirmation. |

## Runtime Requirements

- **Supported**: Full Orca Desktop or Orca Electron Serve (`>= 1.4.248`). On headless Linux servers, run Orca Electron Serve with a virtual display (such as `Xvfb`).
- **Unsupported**: Standalone `orcad` daemon does not provide the plugin worker Host API; the plugin fails closed without opening any HTTP listener.

## Privacy Statement

- All events, credentials, and attachments remain strictly on your Orca host under owner-only permissions (`0700` / `0600`).
- No telemetry, analytics, external notification gateways, or third-party accounts are used.
- Sensitive notifications never expose titles or bodies on lock screens, and event content is never sent to a model provider until you explicitly confirm an Agent handoff.

## Screenshots

- ![Desktop split view (light theme)](assets/inbox-split-light.svg)
- ![Attachment and on-demand PDF preview (dark theme)](assets/inbox-attachments-dark.svg)
- ![Confirmed Agent handoff dialog](assets/agent-handoff-confirm.svg)

## Community Plugin Disclaimer

**Orca Notify Inbox** is an independent, MIT-licensed community plugin maintained by `haoyuqi`. It is not affiliated with, endorsed by, or officially supported by the Orca core team. Review the source code and requested capabilities before enabling any `trusted-worker` plugin.
