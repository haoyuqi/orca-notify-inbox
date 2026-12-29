# Contributing to Orca Notify Inbox

Thank you for contributing to **Orca Notify Inbox** (`haoyuqi/orca-notify-inbox`). This guide defines how to start work from a task, submit changes for review, withdraw or revert changes, and cut releases.

## Repository Conventions

- **Default branch**: `main`
- **Repository model**: Independent non-fork repository owned by `haoyuqi`.
- **Formatting**: Follow `.editorconfig` (UTF-8, LF line endings, final newline, 2-space indentation for code, config, and Markdown).
- **Privacy & cleanliness**: Never commit credentials, bearer tokens, `.env` files, real notification payloads, personal attachments, internal hostnames/IPs, private issue tracker links/IDs, or local machine paths. Use synthetic, sanitized fixtures for all tests and examples.

## Branching Workflow (Starting from a Task)

Keep `main` releasable at all times. Start every task from an up-to-date `main` branch:

```bash
git checkout main
git pull --ff-only origin main
git checkout -b <type>/<short-topic>
```

### Branch Naming

Use lowercase kebab-case with a descriptive type prefix (`<type>/<kebab-case-description>`):

- `feat/<topic>` — new user-facing or runtime functionality
- `fix/<topic>` — bug fixes and security patches
- `docs/<topic>` — documentation, guides, and governance updates
- `chore/<topic>` — tooling, CI/CD, dependencies, and repository maintenance
- `refactor/<topic>` — structural changes without behavior changes
- `test/<topic>` — regression suites and verification fixtures

Do not include issue numbers, private tracker IDs, or sensitive details in branch names.

### Commit Messages and PR Titles

Use `<type>(<scope>): <imperative summary>` in lowercase English, within 72 characters (for example, `docs(repo): add contribution and security guides`). Keep commit messages and PR titles free of private tracker IDs and sensitive details.

## Submitting for Review

1. Keep each pull request focused on a single task or logical change.
2. Sync with the latest `main` before opening or finalizing a PR:
   ```bash
   git fetch origin
   git rebase origin/main
   ```
3. Verify your changes locally (automated tests, lint/type checks, and manual checks as applicable) and confirm `git status` / `git diff` contain no untracked secrets or temporary files.
4. Push your feature branch and open a pull request against `main`:
   ```bash
   git push -u origin <type>/<short-topic>
   ```
5. Fill out every section of [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md):
   - Clear summary of what changed and why.
   - Documentation updates (or `N/A` with a brief reason).
   - Verification results, clearly separating automated checks, manual checks, and any checks still pending.
   - Privacy, security, and reliability checklist.
6. Wait for review approval and required checks before merging.

## Withdrawing, Canceling, or Reverting Changes

### Withdrawing an Unmerged Pull Request

- **Pause without discarding**: Convert the PR to **Draft** and leave a brief note explaining what is blocked or deferred.
- **Cancel completely**: Close the PR and delete the remote and local feature branches:
  ```bash
  gh pr close <pr-number> --comment "Withdrawing PR: <brief reason>" --delete-branch
  git checkout main
  git branch -D <type>/<short-topic>
  ```
  (Or via Git directly: `git push origin --delete <type>/<short-topic>`.)

### Reverting a Merged Change on `main`

Do **not** force-push or rewrite history on `main`. Instead, create a revert branch and open a standard PR:

```bash
git checkout main
git pull --ff-only origin main
git checkout -b fix/revert-<short-topic>
git revert <commit-sha>
# For a merge commit, use: git revert -m 1 <merge-commit-sha>
git push -u origin fix/revert-<short-topic>
```

Open a PR explaining why the change is being reverted and any follow-up work required.

## Release Conventions

- **Versioning**: Follow [Semantic Versioning](https://semver.org/) (`vMAJOR.MINOR.PATCH`, starting with `v0.1.0`).
- **Version alignment**: Before tagging a release, verify that the version in `orca-plugin.json`, `package.json`, the Git tag (`vX.Y.Z`), and the GitHub Release notes match.
- **Release gate**: Full regression verification must pass on the exact release candidate commit before tagging or publishing.
- **Authorization**: Pushing release tags, publishing GitHub Releases, and submitting or updating listings in the Orca plugin directory require explicit maintainer authorization.
- **Release rollback / withdrawal**:
  - Do not delete or force-retag a published version unless explicitly authorized for an emergency correction.
  - Prefer publishing a patch release (`vX.Y.(Z+1)`) that reverts or fixes the regression, and update the affected GitHub Release notes to warn users.
  - If a directory listing must be pulled back, follow the Orca plugin directory removal/update procedure and record the rollback steps.
