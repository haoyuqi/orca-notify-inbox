# Security Policy

## Supported Versions

Security fixes are applied to the latest release on `main`.

| Version | Supported |
| --- | --- |
| `0.1.x` (in development) | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Instead, report them privately via [GitHub Security Advisories](https://github.com/haoyuqi/orca-notify-inbox/security/advisories/new). Please include:

- A clear description of the vulnerability and potential impact.
- Reproduction steps or a minimal proof of concept using synthetic data.
- Affected Orca host/client versions and `orca-notify-inbox` version or commit.

Please keep real bearer tokens, `config.json` / `callers/*.json` files, private notification bodies, personal attachments, and internal hostnames or IP addresses out of reports.

## Security & Privacy Design Principles

`orca-notify-inbox` is designed for self-hosted remote Linux Orca hosts:

- **Host-only state & private HTTP ingress**: Event ingestion runs on the Orca host without an external gateway or third-party account service, restricting network binding and storing configuration, events, and attachments with owner-only permissions.
- **Caller authentication & least privilege**: Submitters authenticate with scoped credentials and explicit per-caller policies; revocation and rotation do not require sharing plaintext credentials in logs or configs.
- **Push redaction & silent delivery**: Silent events skip OS push delivery. Sensitive events use generic push previews so private titles and bodies are not exposed on lock screens.
- **Attachment validation**: Attachments are opt-in per caller, validated before storage, and rendered on demand without exposing unsafe active content.
- **Explicit Agent handoff**: Event content is never sent to a model provider until the user explicitly reviews and confirms starting an Agent investigation.
