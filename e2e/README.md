# E2E Tests (Playwright)

Browser-based end-to-end tests for OQTOPUS user-facing web flows.
Implemented with [Playwright](https://playwright.dev/) and TypeScript.

## Prerequisites

- Node.js 20 or later (LTS recommended)
- npm (bundled with Node.js)
- Playwright browser binaries (installed via `npx playwright install`)
- A dedicated test account (do not use production users)

## Quick Start

```bash
cd e2e

# 1. Install dependencies
npm install

# 2. Install Playwright browsers (first time only)
npx playwright install --with-deps

# 3. Configure environment variables
cp .env.example .env   # create .env manually if .env.example is not present
$EDITOR .env           # set E2E_BASE_URL / E2E_EMAIL / E2E_PASSWORD

# 4. Run the tests
npx playwright test

# 5. Open the HTML report
npx playwright show-report
```

Run headed/debug modes to observe behavior:

```bash
npx playwright test --headed
npx playwright test --ui        # Playwright UI mode
npx playwright test --debug     # step-through debugger
```

Run a single test:

```bash
npx playwright test tests/logo.spec.ts
npx playwright test -g "logo"   # filter by title substring
```

## Running via Task (with profiles)

[`Taskfile.yml`](./Taskfile.yml) wraps the common Playwright commands and loads
environment variables from `../profiles/<PROFILE>.env` (shared with
`scenario-tests`) before falling back to `e2e/.env`. This lets you switch
between target environments (e.g. `env-a`, `env-b`, `env-c`) without editing
`.env` each time.

List available tasks:

```bash
task --list
```

| Task | Description |
| --- | --- |
| `task install` | `npm install` + `npx playwright install --with-deps` |
| `task test` | Run all Playwright tests |
| `task test-headed` | Run tests with a visible browser |
| `task test-ui` | Open Playwright UI mode |
| `task test-debug` | Run in step-through debug mode |
| `task report` | Open the last HTML report |

Examples:

```bash
# Use the env-a profile (loads ../profiles/env-a.env)
PROFILE=env-a task test

# Pass extra arguments to playwright via `--`
PROFILE=env-a task test -- tests/logo.spec.ts
PROFILE=env-b task test -- -g "logo"

# UI mode against the env-b profile
PROFILE=env-b task test-ui
```

The profile file takes precedence over `e2e/.env`. Variables not defined in the
profile fall back to `e2e/.env`. Running `task test` without `PROFILE` uses
`e2e/.env` only.

## Test Catalog

### GUI tests (browser-driven)

| Spec | Test Title | What it verifies |
| --- | --- | --- |
| `tests/auth.setup.ts` | authenticate | Login + TOTP MFA flow with `.env` credentials leaves the user on a non-login URL; the resulting session is saved and reused by the authenticated tests below |
| `tests/logo.spec.ts` | logo is rendered in light/dark mode | The header logo is visible and has `naturalWidth > 0` in both light and dark color schemes |
| `tests/smoke.spec.ts` | base URL is reachable | The frontend at `E2E_BASE_URL` returns a 2xx response on `/` |
| `tests/authenticated/device-list.spec.ts` | device list shows qulacs after opening the devices page | After login, the `デバイス` page shows a `qulacs` row within 60s |
| `tests/authenticated/api-docs.spec.ts` | API docs (Swagger UI) render without errors in light/dark mode | After login, the `/howto` API docs page fetches `static_assets/openapi.yaml` with 200, Swagger UI shows the API title and version, lists at least one operation, and every operation, once expanded, shows its parameters and responses with no Swagger UI error. Checked in both light and dark mode. See [API docs check](#api-docs-check) for how failures are reported |
| `tests/authenticated/api-docs.spec.ts` | API docs error detection › detects a broken openapi.yaml: … | Serves a broken `openapi.yaml` to the real page with `page.route` (404, 403, network failure, HTML with 200, empty body with 200, broken `$ref`), runs the same check as the test above, and requires it to fail and to record the Swagger UI error and request outcome as annotations plus the `swagger-ui-error-light.png` screenshot, so a Swagger UI change or a reporting regression cannot silently disable the check |

### API docs check

`tests/authenticated/api-docs.spec.ts` fails when Swagger UI shows any of its
in-page error states, even if the page itself loads. It checks once the
definition has loaded and again after expanding every operation, because
Swagger UI resolves an operation's `$ref`s only when it is expanded.

| Indicator | Typical text | Usual cause |
| --- | --- | --- |
| `.loading-container .title` + `.errors-wrapper .error-wrapper` | `Failed to load API definition.` / `Fetch error Not Found <url>` (or `Forbidden`, `Failed to fetch`) | `openapi.yaml` could not be fetched or parsed |
| `.errors-wrapper .error-wrapper` | `Resolver error ...` (after expanding) | The definition has broken `$ref`s |
| `.version-pragma` | `Unable to render this definition` | The response is not an OpenAPI document (e.g. `index.html` served with 200) |
| `h4` | `No API definition provided.` | The response body is empty |

What the report keeps:

- **Always**: `openapi-fetch-<mode>.txt` — every `openapi.yaml` request with
  its URL, status (or `failed (...)` / `no response yet`), content-type and the
  first 200 bytes of the body.
- **On success**: `api-docs-<mode>.png`, a full-page screenshot per color
  scheme.
- **On failure** (including timeouts while waiting for Swagger UI to render):
  `swagger-ui-error-<mode>.png`, a full-page screenshot, plus annotations for
  each Swagger UI error message (`swagger-ui error`) and the request summary
  (`openapi.yaml fetch`).

Timing: the test timeout is 90 s (`test.setTimeout`). The check itself fixes
a 75 s deadline when it starts, and every wait in it (navigation, rendering,
and each operation's click and checks while expanding) uses the time left
before that deadline, capped per step (20 s for navigation/rendering, 5 s per
operation step). A stuck step therefore fails on its own wait, with a message
that names the step (for operations, `operation #N <METHOD> <path>`), and the
remaining 15 s leave room for the report to be written.

Skipping: unlike the other specs under `tests/authenticated/`, this spec skips
in a `beforeEach` hook when `E2E_BASE_URL` is unset or when the saved login
state (`test-results/.auth/state.json`) does not exist, i.e. when `setup` was
skipped because a credential is missing. When `setup` fails (login broken),
Playwright skips it through the `setup` project dependency, like every other
authenticated spec. (The other authenticated specs currently error rather than
skip when `setup` was skipped; fixing them is out of scope here.)

### API tests (HTTP-driven)

| Spec | Test Title | What it verifies |
| --- | --- | --- |
| `tests/device-list-api.spec.ts` | GET /devices returns a non-empty device list | The User-API `/devices` endpoint returns 200 with a non-empty array whose first item has `device_info` (auth via `Q_API_TOKEN`) |

## Environment Variables

Defined in `e2e/.env` (never commit this file; it is excluded via `.gitignore`).

| Variable | Purpose |
| --- | --- |
| `E2E_BASE_URL` | Base URL of the frontend under test |
| `E2E_EMAIL` | Test user email for login |
| `E2E_PASSWORD` | Test user password |
| `E2E_TOTP_SECRET` | TOTP secret used to generate the MFA code at login |

In CI, values are provided via GitHub Actions Secrets instead of `.env`.

## Directory Layout

```
e2e/
├── README.md             # this file
├── Taskfile.yml          # task runner entrypoint (loads ../profiles/*.env)
├── .env                  # local only (not tracked)
├── tests/                # test specs (*.spec.ts)
│   ├── auth.setup.ts     # logs in once, saves the session for reuse
│   └── authenticated/    # specs that require login (gated on auth.setup.ts)
├── helpers/              # shared utilities (login, storage, etc.)
├── playwright.config.ts  # Playwright configuration
├── playwright-report/    # HTML report output (not tracked)
└── test-results/         # failure traces / screenshots (not tracked)
```

## Artifacts

- `playwright-report/`, `test-results/`, and `node_modules/` are excluded in the repository-root `.gitignore`.
- Failure traces are written to `test-results/`. View them with `npx playwright show-trace test-results/.../trace.zip`.

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| `browserType.launch: Executable doesn't exist` | Run `npx playwright install` |
| Test stalls on the login screen | Verify `.env` values; for MFA flows, provide the TOTP secret |
| Passes locally but fails in CI | Check missing Secrets, or clock drift (when TOTP is used) |

## Notes

- **Do not put production credentials in `e2e/.env` or Secrets.** Use dedicated test accounts only.
- Never commit TOTP seeds or other secrets. The repository runs [`gitleaks`](../.github/workflows/gitleaks.yml) in CI to catch accidental commits.
