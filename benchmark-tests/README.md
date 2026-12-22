# Benchmark Tests (Playwright)

HTTP-driven benchmarks of the target device's calibration quality, implemented
with [Playwright](https://playwright.dev/) and TypeScript. They query the
User-API for the device calibration data and compare it against the thresholds
in [`thresholds.toml`](./thresholds.toml); no quantum circuits are executed.

| Spec | Checks |
| --- | --- |
| `device-error-rate.spec.ts` | Average 2-qubit gate error rate (see [What it measures](#what-it-measures)) |
| `device-threshold.spec.ts` | Layer-1 threshold checks (see [Layer-1 threshold checks](#layer-1-threshold-checks)) |

The average error-rate benchmark is a separate gate from the
`check_error_rate` step of `scenario-tests/setup/runn/setup.yml`, and the two
do not enforce equivalent criteria: the scenario-tests gate takes the **maximum** over 1-qubit, readout
and 2-qubit errors and fails when it **reaches** the threshold, whereas this
benchmark takes the **average** of the 2-qubit gate errors only and fails only
when it **exceeds** the threshold.

## What it measures

The benchmark reads `device_info.calibration_data.two_qubit_gates` from the
device response and computes the arithmetic mean of every `gate_error_value`.

Those `gate_error_value`s are **average gate errors measured on the real device
by interleaved randomized benchmarking (IRB)** of the two-qubit gate — i.e.
`(d-1)/d * (1 - p_irb/p_rb)` with `d = 4`, not a Clifford-averaged number. A
high average therefore means the device is too noisy to yield meaningful
results, which is why it is used as a health gate.

## Layer-1 threshold checks

Layer 1 covers static checks of the calibration data the device reports: no
circuit is executed, each value is read from `device_info` and compared with a
threshold. `device-threshold.spec.ts` reads `device_info` from `GET /devices/{DEVICE_ID}`
and checks each value against the `[threshold]` section of `thresholds.toml`:

| Test | Value | Default threshold |
| --- | --- | --- |
| max 1Q gate error | `max(1 − qubits[].fidelity)` | 0.1 |
| max 2Q gate error | `max(1 − couplings[].fidelity)` | 0.5 |
| max readout error | `max(qubits[].meas_error.readout_assignment_error)` | 0.3 |
| calibration freshness | hours since `calibrated_at` | 24 |

- `device_info` may be inline JSON or an HTTP(S)/`file://` URL to JSON or to a
  ZIP containing `device_info.json`, as in the scenario-tests setup. Retrieval
  or decoding errors, a value that is not a JSON object, a non-numeric or
  out-of-range fidelity / readout error (outside [0, 1]), an unparseable
  `calibrated_at`, and a `calibrated_at` more than 5 minutes in the future
  (the tolerance for clock skew) fail the test.
- Missing calibration data is treated as a pass.
- Calibration freshness is skipped for `device_type: simulator`, whose
  `calibrated_at` is static.
- Results are written per test to `results/threshold/` and aggregated into
  `results/threshold.json` after the run (the final retry wins).

## Layer-2 Bell pair fidelity

`bell-fidelity.spec.ts` prepares the Bell state |Φ+⟩ = (|00⟩ + |11⟩)/√2
(H on the control, then CX control → target) on a qubit pair and measures its
fidelity with |Φ+⟩ (see [How fidelity is measured](#how-fidelity-is-measured)).
It is opt-in:
it runs only with `RUN_BELL_FIDELITY=true`, which CI sets when
`tests/bell-fidelity.spec.ts` is passed via the `benchmark-test.yml`
`test_files` input. Results go to `results/bell-fidelity.json`,
`results/bell-fidelity-summary.md` (appended to the Job Summary) and
`results/bell-qubit-map.svg`.

The pair is chosen in one of two ways, set by `BELL_QUBIT_PAIRS`. The log and
the Job Summary show which one was used as `Pair selection: auto` or
`Pair selection: manual (<pairs>)`.

| Pair selection | `BELL_QUBIT_PAIRS` | Behavior |
| --- | --- | --- |
| auto | `auto` | Picks the single coupling in `device_info.couplings` with the highest calibrated 2Q fidelity and measures it in physical mode. Physical mode only: `BELL_QUBIT_MODE=logical` with `auto` is an error that fails the run in setup, before any job is sent — to measure in logical mode, list the pairs manually. |
| manual | `control-target` pairs, comma-separated (e.g. `0-1` or `0-1,2-3`) | Measures the listed pairs in `BELL_QUBIT_MODE` (`physical` by default, or `logical`). |

Manual pairs are checked before any job is submitted, and a failed check fails
the run (it is not a skip):

- Every entry must be `<int>-<int>`, and control and target must differ.
- In physical mode, every pair must be a coupling in `device_info.couplings`.
  Couplings are **directed**: `2-1` passes only when a coupling with control 2
  and target 1 exists, and `1-2` is rejected, because physical mode sends
  `cx control, target` to the hardware without a transpiler. The failure
  message and the Job Summary list the available pairs.
- Devices whose `device_info` has no couplings (e.g. `qulacs`) skip the
  coupling check, and so does logical mode, where the transpiler places the
  qubits.

In physical mode the circuits use native gates only (see above) since no
transpiler runs.

The device is read from `GET /devices/{DEVICE_ID}` before any job is submitted:

- A failed request (any non-2xx status) fails the run. So does an unreadable
  `device_info` (download or decode error) when it is needed — for `auto`, and
  for manual pairs in physical mode, where it guards the untranspiled CX.
- A device that was read but cannot run the measurement is a skip: no coupling
  with a calibrated fidelity for `auto`, or a requested qubit that the device
  does not have. Physical qubits are checked against the ids in
  `device_info.qubits` (falling back to `0..n_qubits-1` only when the device
  reports no qubits); logical pairs only need to fit within `n_qubits`.

Each measured pair is saved to `results/bell/` (emptied by global setup at the
start of every run) and global teardown merges them into the outputs above, so
a worker restart after a failing pair does not drop earlier pairs. Every
attempt of a pair rewrites its file — on pass, fail or exception (API error,
job failure or timeout, recorded as the row's error) — so only the last
attempt of a retried pair is reported. A requested pair that ends up with no
result at all is listed as `missing result` instead of being dropped.

When a job result or transpile result arrives as a ZIP archive with several
JSON files, the one with the expected shape is used (counts for a sampling
result; the transpiled program or qubit mapping for a transpile result); no
match, or more than one, is an error rather than a guess. A ZIP `device_info`
is read from its `device_info.json` entry.

Every basis's sampling result is validated before it is scored: every outcome
label must be a 2-bit binary string and every count a non-negative integer
(with a positive total). A malformed result in any basis fails the pair and
its reason is shown in the summary.

The summary labels the pair columns by how the circuits addressed the qubits:

- Physical mode on a real device: the circuits use the physical qubits
  directly (`$n`, no transpiler), so the requested pair is measured as is and
  the summary shows a single **Physical Pair** column.
- Logical mode on a real device: **Logical Pair (requested)** and
  **Physical Pair (measured)**, the pair the transpiler placed it on.
- `qulacs` (in either mode): the circuits use a virtual register, so the
  summary shows **Logical Pair (requested)** and **Physical Pair (measured)**
  with `n/a (simulator)`, since a simulator has no physical placement.

Only the labels differ: `bell-fidelity.json` (including `qubit_mode`, `pair`
and `physical_pair`) is unchanged.

In logical mode the Physical Pair (measured) comes from the transpile
mapping of each basis job, and the transpiler places each of the three jobs on
its own:

- All three bases map to the same physical pair: that pair is shown.
- The known mappings disagree (e.g. ZZ on `1-2` but XX on `4-5`): the three
  expectations were measured on different hardware, so F describes no single
  pair. The pair **fails**, F is not computed (`—`), and the summary lists the
  physical pair of each basis with the reason.
- Some bases return no usable mapping: on a real device the pair **fails**
  the same way (F is not computed, the reason names the bases without a
  mapping), since it cannot be confirmed that the three bases measured one
  pair. On the `qulacs` simulator, when the known mappings agree, the pair is
  shown as `unknown` (and left off the qubit map) with a warning, instead of
  reusing the logical indices.

Logical-mode jobs on a real device are submitted with an explicit transpiler,
`{"transpiler_lib": "qiskit", "transpiler_options": {"optimization_level": N, "seed_transpiler": 1234}}`,
where N is `BELL_OPTIMIZATION_LEVEL` (default `2`). An empty `transpiler_info`
would take the engine default, `optimization_level: 1`, and at level 1 Qiskit
keeps the trivial layout (logical qubit n on physical qubit n) whenever it
already fits the coupling map — so an adjacent pair such as `0-1` always ran on
physical `0-1`, however poor that coupling was. At levels 2 and 3, VF2Layout
scores the candidate placements it finds by their estimated error (from the
calibration data) and picks one. Under some conditions it falls back to other
layout passes, and when the trivial layout scores best the physical pair is
still the same as the logical pair: the pair is no longer *always* the same,
but it is not guaranteed to differ. The fixed `seed_transpiler` keeps the
three basis jobs, which are transpiled separately, from landing on different
placements by chance. The level is shown in the Job Summary. The `qulacs`
simulator keeps the empty `transpiler_info` and ignores
`BELL_OPTIMIZATION_LEVEL`.

To pin the placement of all three bases, use manual pairs in physical mode
(`BELL_QUBIT_MODE=physical`), where the requested pair runs untranspiled.

| Variable | Purpose | Default |
| --- | --- | --- |
| `BELL_QUBIT_PAIRS` | `auto`, or manual `control-target` pairs | (unset: the spec is skipped) |
| `BELL_QUBIT_MODE` | `physical` or `logical` (manual pairs only; `logical` with `auto` fails the run) | `physical` |
| `BELL_SHOTS` | Shots per basis (each pair runs 3 jobs) | `1000` |
| `BELL_OPTIMIZATION_LEVEL` | Qiskit `optimization_level` (0–3) for logical mode on a real device (ignored on `qulacs`). `0`/`1` keep the trivial layout when it fits, so the physical pair equals the logical pair; an invalid value fails the run | `2` |
| `BELL_ENFORCE_THRESHOLD` | `false`: a pair below `bell_fidelity.min_fidelity` is still marked FAIL in the results, but the test does not fail (and is not retried). Workflow input `bell_enforce_threshold` | `true` |
| `BELL_MITIGATION` | Readout error mitigation: `both`, `none` or `pseudo_inverse` (see [Readout error mitigation](#readout-error-mitigation)). The pair's `fidelity` / `expectations` / `pass` are always raw. Any other value fails the run. Workflow input `bell_mitigation` | `both` |

### How fidelity is measured

Each pair is prepared three times, once per measurement basis, and each circuit
is submitted as its own sampling job with `BELL_SHOTS` shots:

| Basis | Gates before measuring both qubits | Logical mode | Physical mode (native) |
| --- | --- | --- | --- |
| ZZ | none | — | — |
| XX | H | `h` | `rz(pi/2); sx; rz(pi/2)` |
| YY | S† then H | `sdg; h` | `rz(-pi/2); rz(pi/2); sx; rz(pi/2)` |

For each basis the parity expectation is ⟨PP⟩ = P(even) − P(odd), where 00 and
11 are even and 01 and 10 are odd. The fidelity with |Φ+⟩ is

```text
F = (1 + ⟨XX⟩ − ⟨YY⟩ + ⟨ZZ⟩) / 4
```

An ideal |Φ+⟩ gives ⟨ZZ⟩ = +1, ⟨XX⟩ = +1, ⟨YY⟩ = −1 and F = 1; |Φ−⟩ gives
F = 0 and a maximally mixed state F = 0.25. The threshold
`[bell_fidelity] min_fidelity = 0.5` is the separable bound: **F > 0.5 means
the pair is entangled.** The Job Summary shows F together with ⟨ZZ⟩, ⟨XX⟩
and ⟨YY⟩ (counts per basis in a collapsible table), and `bell-fidelity.json`
stores the counts, expectation and job id of every basis. The counts check
below applies to all three bases; one malformed basis fails the pair.

In physical mode H is written as `rz(pi/2); sx; rz(pi/2)` (equal to H up to a
global phase) and S† as `rz(-pi/2)`, so only `rz` / `sx` / `cx` reach the
device. The circuits for the pair `2-1` are:

```qasm
// ZZ
OPENQASM 3;
include "stdgates.inc";
bit[2] c;
rz(pi/2) $2;
sx $2;
rz(pi/2) $2;
cx $2, $1;
c[0] = measure $2;
c[1] = measure $1;
```

```qasm
// XX
OPENQASM 3;
include "stdgates.inc";
bit[2] c;
rz(pi/2) $2;
sx $2;
rz(pi/2) $2;
cx $2, $1;
rz(pi/2) $2;
sx $2;
rz(pi/2) $2;
rz(pi/2) $1;
sx $1;
rz(pi/2) $1;
c[0] = measure $2;
c[1] = measure $1;
```

```qasm
// YY
OPENQASM 3;
include "stdgates.inc";
bit[2] c;
rz(pi/2) $2;
sx $2;
rz(pi/2) $2;
cx $2, $1;
rz(-pi/2) $2;
rz(pi/2) $2;
sx $2;
rz(pi/2) $2;
rz(-pi/2) $1;
rz(pi/2) $1;
sx $1;
rz(pi/2) $1;
c[0] = measure $2;
c[1] = measure $1;
```

### Readout error mitigation

By default (`BELL_MITIGATION=both`) every pair is reported both **without and
with** readout error mitigation, still with one sampling job per basis (3 jobs
per pair). Each job is submitted with
`mitigation_info: {"ro_error_mitigation": "pseudo_inverse"}`. oqtopus-engine
returns the mitigated counts as the sampling result and keeps the measured
counts under `mitigation.details.ro_error_mitigation.raw_counts` of the result
JSON (see oqtopus-engine
`docs/features/error_mitigation/readout_mitigation/sampling.md`), so both
variants come from the same shots.

| `BELL_MITIGATION` | `mitigation_info` | Variants reported | Required variants | Test fails on |
| --- | --- | --- | --- | --- |
| `both` (default) | `pseudo_inverse` | raw and mitigated | raw and mitigated | `raw.pass` |
| `none` | `{}` | raw | raw | `raw.pass` |
| `pseudo_inverse` | `pseudo_inverse` | mitigated (and raw when the engine returns it) | mitigated | `mitigated.pass` |

The pair's existing `fidelity` / `expectations` / `pass` (and
`bases[].counts` / `expectation`) are **always the raw result**, in every mode,
so existing consumers keep reading raw values. Each variant carries its own
threshold result, `raw.pass` and `mitigated.pass`. The `verdict` field names
the variant whose `pass` fails the test when `BELL_ENFORCE_THRESHOLD` is not
`false`: raw unless only mitigated results are requested. The threshold
`min_fidelity = 0.5` is a bound on the state the device prepares; mitigation
corrects the measurement, so the raw result stays the check of the device as a
whole, and the mitigated result is reported next to it for comparison.

A required variant that cannot be computed (a basis without counts, or
malformed counts) **fails the pair, whether or not the threshold is
enforced**, and is not retried away silently: the reason is recorded as the
pair's `error` and in that variant's `error`. With `both`, this covers a job
whose result has no `raw_counts` (an engine or Mitigator that does not expose
mitigation details; use `BELL_MITIGATION=none` on such an engine) and a job
without mitigated counts. The pair's `fidelity` / `expectations` / `pass` still show the raw result
when raw was computed. The exception is a logical-mode mapping problem: the
bases ran on different physical pairs (mismatch), or a basis has no qubit
mapping on a real device (incomplete). Then no F belongs to a confirmed
physical pair, so the pair fails and the pair's `fidelity` / `expectations`
are `null` with `pass: false`, and **both** `raw` and `mitigated` have
`fidelity`, `expectations` and `pass` set to `null` (their `counts` per basis
are kept, and `error` says they were not scored). The Job Summary then shows
`—` for F and ❌ on both rows. Mitigated counts are integers truncated by the
engine, so their total can be slightly below `BELL_SHOTS`; expectations are
normalised by the actual total.

`bell-fidelity.json` keeps the fields it had and adds the variants per pair.
`raw` and `mitigated` are always present; a variant is `null` when no counts
of it were obtained (`mitigated` with `none`; `raw` with `pseudo_inverse` on an
engine without mitigation details; either one when a job failed before it
returned). A variant that was obtained only in part, or whose counts are
malformed, or that belongs to a pair with a logical-mode mapping problem (see
above), has `fidelity`, `expectations` and `pass` set to `null` and `error`
saying why.

```jsonc
{
  "mitigation": "both",          // BELL_MITIGATION of the run
  "verdict": "raw",              // variant whose pass fails the test
  "results": [
    {
      "pair": "0-1",
      // Always raw (null / false when raw is not available), as before:
      "fidelity": 0.91, "expectations": { "zz": 0.95, "xx": 0.90, "yy": -0.79 },
      "threshold": 0.5, "pass": true,
      "bases": { "ZZ": { "counts": {}, "expectation": 0.95, "job_id": "..." } },
      "mitigation": "both",
      "verdict": "raw",
      "raw":       { "fidelity": 0.91, "expectations": { "zz": 0.95, "xx": 0.90, "yy": -0.79 }, "pass": true, "counts": { "ZZ": {}, "XX": {}, "YY": {} } },
      "mitigated": { "fidelity": 0.96, "expectations": { "zz": 0.99, "xx": 0.95, "yy": -0.90 }, "pass": true, "counts": { "ZZ": {}, "XX": {}, "YY": {} } }
    },
    {
      "pair": "2-3",
      // A job failed on XX: both keys are kept, with what was obtained.
      "fidelity": null, "expectations": null, "threshold": 0.5, "pass": false,
      "error": "Job ... ended with status: failed",
      "raw":       { "fidelity": null, "expectations": null, "pass": null, "counts": { "ZZ": {} }, "error": "no counts for XX, YY" },
      "mitigated": { "fidelity": null, "expectations": null, "pass": null, "counts": { "ZZ": {} }, "error": "no counts for XX, YY" }
    }
  ]
}
```

With mitigation on, the Job Summary shows one row per variant (`none (raw)` and
`pseudo_inverse`), each with its own Result; the row that fails the test is
marked `verdict`, and a pair error is shown on the first row. The counts table
lists both variants. The pair columns are the same as without mitigation
(`Physical Pair` in physical mode on a real device; otherwise
`Logical Pair (requested)` and `Physical Pair (measured)`).

`tests/bell-fidelity-mock.spec.ts` runs `bell-fidelity.spec.ts` end to end
against a mock User-API (`helpers/mock-user-api.ts`) for `both`, `none` and
`pseudo_inverse`, and checks the generated `bell-fidelity.json`. The mock
serves `tests/fixtures/a2-bell-2-4.json`: the mitigated counts A-II returned
for physical pair `2-4` on 2026-12-15, and raw counts synthesized from them
with the readout confusion matrices of qubits 2 and 4 (A-II did not return
raw counts). It also covers an engine without mitigation details. It needs no
API and runs with the other benchmark tests; the spec runs in a child process
with `BELL_RESULTS_DIR` set to a temporary directory, so `results/` is not
touched.

`tests/bell-fidelity-math.spec.ts` checks these with a state-vector simulator
(ideal |Φ+⟩ → F = 1, |Φ−⟩ → F = 0, native circuits equal to the standard-gate
ones). It needs no API and runs with the other benchmark tests.

## Prerequisites

- Node.js 20 or later (LTS recommended)
- npm (bundled with Node.js)
- `unzip` on `PATH` (only needed when `device_info` is a URL to a ZIP; e.g.
  `apt-get install unzip`, preinstalled on GitHub-hosted runners and macOS)
- [Task](https://taskfile.dev/) (optional, for the `task` commands below)

## Quick Start

```bash
cd benchmark-tests

# 1. Install dependencies
npm install

# 2. Configure environment variables
cp .env.org .env
$EDITOR .env    # set USER_API_ENDPOINT / Q_API_TOKEN / DEVICE_ID

# 3. Run the benchmark
npx playwright test

# The Bell pair fidelity benchmark is opt-in (it is skipped by default)
RUN_BELL_FIDELITY=true npx playwright test tests/bell-fidelity.spec.ts

# 4. Open the HTML report
npx playwright show-report
```

## Running via Task (with profiles)

[`Taskfile.yml`](./Taskfile.yml) loads environment variables from
`../profiles/<PROFILE>.env` (shared with `scenario-tests` and `e2e`) before
falling back to `benchmark-tests/.env`. This lets you switch between target
environments without editing `.env`.

| Task | Description |
| --- | --- |
| `task install` | `npm install` + `npx playwright install --with-deps` |
| `task test` | Run all benchmark tests |
| `task chart` | Render the measured-vs-threshold chart from the last run |
| `task report` | Open the last HTML report |

Examples:

```bash
# Use the env-a profile (loads ../profiles/env-a.env)
PROFILE=env-a task test

# Pass extra args to Playwright via `--`
PROFILE=env-a task test -- -g "error rate"
```

## Environment Variables

Environment variables hold only environment-specific / secret values (endpoint,
token, target device). Benchmark **thresholds** are kept out of `.env` — see
[Thresholds](#thresholds) below.

| Variable | Purpose | Default |
| --- | --- | --- |
| `USER_API_ENDPOINT` | User-API base URL | (required) |
| `Q_API_TOKEN` | API token sent as the `q-api-token` and `Authorization` headers | (optional; empty for APIs without auth) |
| `DEVICE_ID` | Target device id | `qulacs` |

`USER_API_ENDPOINT` / `Q_API_TOKEN` fall back to `E2E_API_BASE_URL` /
`E2E_API_TOKEN` when unset or empty, matching the `e2e` API specs. Both specs
are skipped when no API base URL is configured; an empty token is still sent, so
APIs without auth are covered. A device with no calibration data is treated as
a pass, consistent with the scenario-tests gate; malformed calibration data
fails the Layer-1 checks (see [Layer-1 threshold checks](#layer-1-threshold-checks)).

## Thresholds

Benchmark thresholds live in [`thresholds.toml`](./thresholds.toml), a tracked
file (unlike `.env`) so changes are reviewed and versioned. As more benchmarks
are added, add their thresholds here rather than introducing new env vars.

```toml
[error_rate]
# Averaged 2-qubit gate error rate above which the benchmark fails.
max_2q_gate_error = 0.4

[threshold]
# Layer-1 threshold checks (see above).
max_1q_gate_error = 0.1
max_2q_gate_error = 0.5
max_readout_error = 0.3
max_calibration_age_hours = 24
```

The loader (`helpers/config.ts`) falls back to built-in defaults when the file
or a key is missing, so a partial config still runs.

## Directory Layout

```text
benchmark-tests/
├── README.md               # this file
├── Taskfile.yml            # task runner (loads ../profiles/*.env)
├── .env.org                # env template (copy to .env)
├── thresholds.toml         # benchmark thresholds (tracked)
├── package.json
├── playwright.config.ts
├── scripts/
│   └── render-chart.mjs    # measured-vs-threshold chart (`task chart`)
├── global-setup.ts         # clears stale threshold results
├── global-teardown.ts      # aggregates results/threshold.json
├── helpers/
│   ├── config.ts           # loads thresholds.toml
│   ├── device-info.ts      # device_info resolution (JSON / URL / ZIP) + Layer-1 metrics
│   ├── error-rate.ts       # device_info parsing + average error computation
│   └── threshold-results.ts # per-test threshold result persistence
├── tests/
│   ├── device-error-rate.spec.ts
│   └── device-threshold.spec.ts
└── results/                # run outputs (git-ignored)
    ├── error-rate.json     # average 2Q error-rate measurement
    ├── error-rate-chart.svg
    └── threshold.json      # aggregated Layer-1 threshold results
```
