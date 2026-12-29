# Project agent guide

Follow the user's environment, safety, and authorization instructions.

## Reading order

- [README.md](README.md) describes the project for users.
- [CONTRIBUTING.md](CONTRIBUTING.md) defines branching, review, withdrawal, and release workflows.
- [docs/code-map.md](docs/code-map.md) maps modules, entrypoints, and runtime paths as they are implemented.
- [docs/code-standards.md](docs/code-standards.md) records implementation, privacy, and testing conventions as they are established.

Verify documentation against the source before changing code. Update the relevant documentation in the same change, including the README when user-facing behavior changes. Record why a documentation update is unnecessary when applicable.

## Boundaries

- Authorize HTTP event submissions and restrict submitters to their own events.
- Keep full event content and attachments on the host by default. Authorize device access through Orca and use a generic push summary for sensitive events.
- Start an Agent only after user confirmation and reuse the conversation associated with the event on subsequent opens.
- Keep credentials, private event contents, and attachment data out of logs and test fixtures.

## Verification

Use isolated temporary directories and synthetic test fixtures for automated checks. Verify remote host, desktop, and mobile behavior on target clients when it affects acceptance, and report which checks remain pending.

## Delivery

- Branch from `main` using `<type>/<kebab-case-description>`.
- Use `<type>(<scope>): <imperative summary>` for commit messages and PR titles, in lowercase English and within 72 characters.
- Follow Semantic Versioning (SemVer) for all project releases.
- Keep changes focused and record verification results.
- Obtain explicit user authorization before committing, pushing, or opening or merging pull requests.
