![OQTOPUS](docs/asset/oqtopus-logo.png)

# OQTOPUS Test Suite

[![All Tests (Scheduled)](https://github.com/oqtopus-team/test-suite/actions/workflows/scheduled-tests.yml/badge.svg)](https://github.com/oqtopus-team/test-suite/actions/workflows/scheduled-tests.yml)
[![Benchmark Test](https://github.com/oqtopus-team/test-suite/actions/workflows/benchmark-test.yml/badge.svg)](https://github.com/oqtopus-team/test-suite/actions/workflows/benchmark-test.yml)

This repository provides **synthetic monitoring** for the OQTOPUS quantum computing platform. It runs scenario and end-to-end tests that mimic real user operations, plus benchmark checks of the device calibration data exposed through the User-API, against a deployed OQTOPUS environment from the outside, on a schedule, to continuously monitor its availability, functional health, and device quality.

## Purpose

The scenario and E2E tests act as a synthetic user of OQTOPUS, and the benchmark tests read the device calibration data that users see. All tests exercise the platform only through its public interfaces (User-API and frontend), so a failure reflects what an actual user would experience.

| What is monitored | Tests | What a failure tells you |
| --- | --- | --- |
| API availability and quantum job execution (submit, run, fetch results) | [scenario-tests/](scenario-tests/README.md) | The User-API or the job execution pipeline is unavailable or behaving incorrectly |
| User-facing frontend flows (sign-in with MFA, device and job pages, job submission from the composer) | [e2e/](e2e/README.md) | Users cannot complete key operations through the web UI |
| Device calibration quality (error rates, calibration freshness), checked from `GET /devices/{id}` without running circuits | [benchmark-tests/](benchmark-tests/README.md) | The target device's calibration data is stale or exceeds the thresholds in `thresholds.toml` |
| Measured Bell pair fidelity on the device (opt-in Layer-2 benchmark, `bell-fidelity.spec.ts`; runs only when requested via the `test_files` input when `benchmark-test.yml` is called as a reusable workflow, not in the scheduled run) | [benchmark-tests/](benchmark-tests/README.md#layer-2-bell-pair-fidelity) | The fidelity of a measured pair is below `[bell_fidelity] min_fidelity` in `thresholds.toml` |
| Long-term stability under continuous job submission | [endurance-test/](endurance-test/README.md) | The platform degrades over a long run (run manually, not scheduled) |

The [`scheduled-tests.yml`](.github/workflows/scheduled-tests.yml) workflow ("All Tests (Scheduled)") runs scenario, E2E, and benchmark tests in sequence (a failure skips the subsequent stages) once a day (`cron: "0 15 * * *"`, 15:00 UTC) and can also be triggered manually. Its benchmark stage runs only the calibration-data checks; the Bell fidelity benchmark is not included. It is exposed as a reusable workflow (`workflow_call`), so other repositories can run the same checks against their own OQTOPUS environments and devices. The individual workflows (`scenario-test.yml`, `e2e-test.yml`, `benchmark-test.yml`) also run on pull requests to validate changes to the tests themselves.

## Contents

- **[scenario-tests/](scenario-tests/README.md)** - Scenario tests for quantum job execution using runn framework
- **[endurance-test/](endurance-test/README.md)** - Endurance tests for long-term stability of the OQTOPUS platform
- **[e2e/](e2e/README.md)** - Browser-based end-to-end tests for the OQTOPUS frontend using Playwright
- **[benchmark-tests/](benchmark-tests/README.md)** - Playwright-based benchmarks of the target device's calibration quality (error rates, calibration freshness), plus an opt-in Bell pair fidelity measurement
- **[reports/](reports/README.md)** - Cross-run, cross-environment reports of test results: failure-cause classification, success rates, incidents and MTTR, with synthetic sample data

## Developer Guidelines

- [Development Flow](docs/developer_guidelines/development_flow.md)
- [Setup Development Environment](docs/developer_guidelines/setup.md)
- [Adding New Tests](docs/developer_guidelines/adding_new_tests.md)
- [How to Contribute](docs/CONTRIBUTING.md)
- [Code of Conduct](https://github.com/oqtopus-team/.github/blob/main/CODE_OF_CONDUCT.md)
- [Security](https://github.com/oqtopus-team/.github/blob/main/SECURITY.md)

## Git Hooks (Secret Scanning)

This repository uses [Lefthook](https://github.com/evilmartians/lefthook) to run [gitleaks](https://github.com/gitleaks/gitleaks) before every commit, so accidentally staged secrets are blocked locally.

**One-time setup per clone:**

1. Install the `gitleaks` binary (used by the hook):
   - macOS: `brew install gitleaks`
   - Linux: see [gitleaks releases](https://github.com/gitleaks/gitleaks/releases)
   - Windows: `scoop install gitleaks`
2. Install JS tooling and activate the hooks:

   ```bash
   npm install
   ```

   `npm install` also runs `lefthook install` via the `prepare` script, registering the Git hooks automatically. No extra step is needed.

After setup, `git commit` will fail if gitleaks detects a secret in the staged diff. Fix the finding (or scope the allowlist in `.gitleaks.toml` if it is a false positive) and commit again.

> Note: `jj` does not invoke Git hooks. `jj` users rely on the CI-side gitleaks job as the safety net, or run `gitleaks detect --source . --redact --no-banner` manually before pushing.

## Quick Start

### 1. Install dependencies

- [Task](https://taskfile.dev/installation/) — task runner
- [runn](https://github.com/k1LoW/runn#install) — test framework

### 2. Configure environment variables

```bash
cd scenario-tests
cp ../profiles/example.env .env
# Edit .env and fill in your values:
#   USER_API_ENDPOINT, Q_API_TOKEN, DEVICE_ID
```

### 3. Run all tests

```bash
task runn-all
```

> Alternatively, use profiles to switch between environments without modifying `.env`:
>
> ```bash
> PROFILE=<profile-name> task runn-all
> ```

## Running E2E Tests

Browser-based end-to-end tests live under [`e2e/`](e2e/README.md) and are powered by [Playwright](https://playwright.dev/).

### 1. Install dependencies (first time only)

```bash
cd e2e
npm install
npx playwright install --with-deps
```

### 2. Configure E2E environment variables

Create `e2e/.env` (excluded by `.gitignore`) and set the following values:

```bash
E2E_BASE_URL=https://<frontend-under-test>
E2E_EMAIL=<test-user-email>
E2E_PASSWORD=<test-user-password>
E2E_TOTP_SECRET=<totp-seed-for-mfa>
USER_API_ENDPOINT=https://<user-api>
Q_API_TOKEN=<q-api-token>
```

> Use a dedicated test account. Do not put production credentials in `.env` or CI Secrets.

### 3. Run the tests

```bash
cd e2e
npx playwright test                  # run all tests
npx playwright test --headed         # show the browser
npx playwright test --ui             # Playwright UI mode
npx playwright show-report           # open the last HTML report
```

See [`e2e/README.md`](e2e/README.md) for details on the directory layout, debugging, and troubleshooting.
