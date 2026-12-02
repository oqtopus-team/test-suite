# Security Scanning

This page describes how the OQTOPUS Test Suite runs static analysis (SAST), software composition analysis (SCA), and secret scanning, and how the team handles the results.

test-suite is the pilot repository for these rules. The rules are expected to become the basis of an organization-wide policy for `oqtopus-team`, so the last section lists what each repository has to decide on its own.

!!! note
    This page describes the **target state**. Repository settings can only be changed by a repository or organization admin. If a setting below is not enabled yet, ask an admin to enable it rather than working around it.

## Overview

| Area | Tool | What it finds | Where results appear |
| ---- | ---- | ------------- | -------------------- |
| SCA (vulnerable dependencies) | Dependency graph + Dependabot alerts | Known vulnerabilities (GitHub Advisory Database) in dependencies from `uv.lock`, `package-lock.json`, and GitHub Actions used in workflows | **Security** > **Dependabot** |
| SCA (fixes) | Dependabot security updates | Opens a PR that bumps a vulnerable dependency to the minimum fixed version | Pull requests |
| Dependency hygiene | Dependabot version updates | Opens weekly PRs that keep dependencies up to date, whether or not they are vulnerable | Pull requests |
| SAST | CodeQL (default setup) | Vulnerabilities and dangerous patterns in code: `actions` (workflow files), `python`, `javascript-typescript` | **Security** > **Code scanning**, and annotations on PRs |
| Secrets | GitHub secret scanning + push protection | Credentials from supported providers committed to the repository; push protection blocks the push before it lands | **Security** > **Secret scanning** |
| Secrets | gitleaks (CI and pre-commit hook) | Generic secret patterns in the full Git history and in staged changes | `Gitleaks` workflow logs, local `lefthook` hook |

gitleaks is kept alongside GitHub secret scanning: it runs locally before a commit is made, and it covers generic patterns that GitHub's provider-specific detectors do not.

## Settings

Some scanners are configured in the repository settings (only admins can change them), and others are configured by files in this repository (changed through normal PRs).

### Repository settings (admin)

Configured in **Settings** > **Advanced Security** (labelled **Code security** on some accounts).

| Setting | Value |
| ------- | ----- |
| Dependency graph | Enabled |
| Dependabot alerts | Enabled |
| Dependabot security updates | Enabled |
| Code scanning: CodeQL analysis | Default setup, languages `actions`, `python`, `javascript-typescript` |
| Secret scanning | Enabled |
| Push protection | Enabled |
| Ruleset: code scanning merge gate | Added in phase 2 (see [Merge gate rollout](#merge-gate-rollout)) |

Notes:

- Dependabot alerts depend on the dependency graph. If the dependency graph is disabled, alerts stay at zero even when vulnerable dependencies exist.
- Dependabot alerts are not filtered by severity. All alerts are reported so that nothing is missed while the team learns the alert volume.
- CodeQL default setup is used because all three languages are analysed without a build. Switch to advanced setup (a committed `codeql.yml` workflow) only when path exclusions or extra query packs are needed.

### Files in this repository (PR)

| File | Purpose |
| ---- | ------- |
| `.github/dependabot.yml` | Dependabot version updates. Ecosystems: `github-actions`, `uv`, `npm`. Each entry runs weekly, has a 7-day cooldown, and groups all updates of the ecosystem into one PR. |
| `.github/workflows/gitleaks.yml` | gitleaks scan of the full history on pushes to `main`, on PRs, and on manual runs |
| `lefthook.yml` | `gitleaks protect --staged` pre-commit hook |
| `.github/workflows/*.yml` | Every workflow declares explicit, minimal `permissions:`. CodeQL's `actions` analysis reports workflows without them. |

There is no CodeQL workflow file because default setup is managed by GitHub.

## Severity and response times

Every alert, whatever the scanner, is triaged within these deadlines, counted from the time the alert is opened.

| Severity | Deadline | Expected outcome |
| -------- | -------- | ---------------- |
| Critical | 7 days | Fixed and merged, or dismissed with a reason |
| High | 7 days | Fixed and merged, or dismissed with a reason |
| Medium | 30 days | Fixed and merged, or dismissed with a reason |
| Low / Note / Warning | Next periodic review | Reviewed in the review, then fixed or dismissed |

- A **secret scanning alert** is always handled as Critical: revoke or rotate the credential first, then close the alert. Removing the secret from the Git history does not make it safe again.
- CodeQL alerts use the **security severity** (Critical / High / Medium / Low) when present. Non-security alerts (Error / Warning / Note) are handled in the periodic review.
- The **periodic review** takes place once a month. It goes through all open alerts, checks the deadlines above, and reviews the alerts dismissed since the last review.

## Triage

### Owner

- The repository maintainers own the alerts. Whoever picks up an alert assigns it to themselves (code scanning and secret scanning alerts can be assigned in the GitHub UI) or opens an issue linked to it.
- Alerts that need a change in a calling repository (for example `qiqb-oqtopus/test-runner-qiqb` or `qiqb-oqtopus/test-runner-riken`, which call these workflows with `workflow_call`) are tracked in an issue in this repository that links to the calling repository's issue or PR.

### Steps

1. **Confirm**: open the alert and check that the affected code or dependency is really used by this repository (for example, a dependency that is used only in a docs build is still in scope, but its impact may be lower).
2. **Decide**: fix, or dismiss with one of the reasons below.
3. **Fix**: open a PR that references the alert URL. Dependabot security update PRs can be used as they are (see [Dependabot pull requests](#dependabot-pull-requests)).
4. **Close**: the alert closes automatically when the fix reaches `main`. Dismissals are done in the GitHub UI with a comment.

### Dismissing an alert

Dismissing is allowed only with a reason and a comment. Pick the GitHub reason that matches:

| Scanner | Available reasons |
| ------- | ----------------- |
| Code scanning | False positive, Used in tests, Won't fix |
| Dependabot | A fix has already been started, No bandwidth to fix this, Risk is tolerable to this project, This alert is inaccurate or incorrect, Vulnerable code is not actually used |
| Secret scanning | Revoked, False positive, Used in tests, Won't fix |

The comment must let another maintainer check the decision later. Use this format:

```text
Reason: <why the alert does not apply or why the risk is accepted>
Evidence: <file/line, code path, PR, or advisory detail that supports it>
Revisit: <date or condition, e.g. "when the dependency is next updated"; "none" for false positives>
```

Example:

```text
Reason: The vulnerable function (yaml.load) is not called; only yaml.safe_load is used.
Evidence: grep for "yaml.load(" in the repository returns no hits; see #123.
Revisit: When PyYAML is next updated.
```

"No bandwidth to fix this" and "Won't fix" must have a `Revisit` date, and they are checked again in the periodic review.

## Dependabot pull requests

| | Security updates | Version updates |
| - | ---------------- | --------------- |
| Trigger | A Dependabot alert for a dependency with a known fix | Weekly schedule in `.github/dependabot.yml` |
| Configured by | Repository setting (admin) | `.github/dependabot.yml` (PR) |
| Scope | One vulnerable dependency, bumped to the minimum fixed version | All outdated dependencies of an ecosystem, grouped into one PR |
| Cooldown | Not applied: opened as soon as the fix is available | 7 days after a release |
| Deadline | The alert's deadline (see [Severity and response times](#severity-and-response-times)) | None; handled in the normal flow |

### Merge criteria

- Required CI is green (`Lint & Docs`, `Gitleaks`).
- Read the release notes or changelog for major version bumps and for any change in `github-actions` updates. The workflows in this repository are reusable workflows called from the test-runner repositories, so an action update changes their behaviour too.
- Prefer merging the security update PR over waiting for the next grouped version update PR.
- If a security update PR cannot be merged (for example, the fixed version breaks the build), fix it in a separate PR within the deadline, or dismiss the alert with a reason and a `Revisit` date.
- Releases follow the normal flow: bump `version` in `pyproject.toml`; `tag-release.yml` creates the tag that callers pin to.

## Merge gate rollout

Scanning and blocking are separate settings, so they are introduced in stages.

```mermaid
flowchart LR
  P1["Phase 1: Detect only"] --> R["Review false positives and alert volume"]
  R --> P2["Phase 2: Block High or higher"]
  P2 --> P3["Phase 3: Review thresholds"]
```

| Phase | What is enforced | Exit criteria |
| ----- | ---------------- | ------------- |
| 1. Detect only | All scanners are on. Nothing blocks a merge, except push protection, which blocks pushes that contain supported secrets. Alerts are triaged with the deadlines above. | 2–4 weeks of operation, existing alerts are fixed or dismissed, and false positives are understood |
| 2. Block High or higher | A repository ruleset on the default branch with **Require code scanning results**: tool `CodeQL`, security alerts threshold **High or higher**, alerts threshold **Errors**. PRs that add such alerts cannot be merged. | Gate in place without frequent bypasses |
| 3. Review | Revisit the thresholds (for example, add Medium) and decide whether Dependabot alerts should also block, based on the experience from phases 1 and 2 | — |

The move from phase 1 to phase 2 is a human decision made by the maintainers; it is not automatic. Repository admins can bypass the ruleset in emergencies; any bypass is recorded with a reason in the related PR.

## Rolling out to other repositories

When these rules are applied to another `oqtopus-team` repository, the following are decided per repository and written down in that repository's documentation:

| Item | What to decide |
| ---- | -------------- |
| CodeQL languages | Which languages are analysed. Languages that need a build (for example Go, Java, C/C++) may need advanced setup, or build mode `none` where supported. |
| Default vs. advanced setup | Default setup unless path exclusions, custom queries, or a custom build are needed |
| Dependabot ecosystems | Which package managers are listed in `dependabot.yml`, and their directories |
| Exceptions | Paths or alerts excluded from scanning (generated code, vendored code, test fixtures) and who approves them. Exclusions require advanced setup (`paths-ignore`) or a documented dismissal with a reason. |
| Merge gate | Whether and when to add the ruleset, and its thresholds. Repositories that are archived or experimental may stay in phase 1. |
| Reusable workflow callers | For repositories whose workflows are called by others, which permissions the callers must grant |
| Alert owners | Who triages alerts, if it is not the repository maintainers |

Settings that do not depend on the repository (dependency graph, Dependabot alerts and security updates, secret scanning, push protection, explicit workflow `permissions:`) are the same in every repository.
