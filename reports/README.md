# Test Run Reports

`reports/` turns test-suite results from many runs and many environments into
one table, works out why each failure happened, and writes a summary and two
figures. It answers questions such as:

- Which environment failed, when, and why?
- How long did it take to recover?

Instead of reading every log, you convert each run's output to a
[common format](#common-format), [classify](#failure-cause-classification)
the failures, and [summarize](#summary-and-figures) the result.

The tool does not assume any particular deployment. Environments are defined
in a YAML file that you provide, in the same way as `profiles/<name>.env`.

## Quick start

```bash
make install         # installs the `reports` dependency group as well
make report-sample   # sample data -> reports/out/sample/{results.csv,summary.json,*.svg,*.png}
make report-test     # unit tests
```

`make report-sample` generates 90 days of [synthetic data](#sample-data)
for fictional environments and runs the full pipeline on it.

## Usage

All commands run through `uv`:

```bash
uv run --group reports reports <command> [options]
```

### 1. Describe your environments

Copy `reports/examples/environments.example.yaml` to
`reports/environments.yaml`. The copy is ignored by git. Then list your
environments in it:

```yaml
environments:
  - id: env-a                    # value of the `environment` column
    display_name: "Environment A" # used in figure labels and legends
    backends: [superconducting]   # allowed values of the `backend` column
```

### 2. Convert raw output (`load`)

```bash
uv run --group reports reports load e2e/results.json \
  --format playwright-json --layer e2e \
  --environment env-a --backend superconducting \
  --config reports/environments.yaml \
  --append -o reports/out/results.csv
```

- `--environment` and `--backend` must be defined in the config file.
- `--started-at` and `--run-id` are optional. By default the start time
  comes from the report, and the run ID is `<environment>-<start time>`.
- The loaded rows are classified with the default rules, unless you pass
  `--no-classify`.

| `--format`        | Input                                                       | Status          |
| ----------------- | ----------------------------------------------------------- | --------------- |
| `playwright-json` | Playwright JSON reporter (`--reporter=json`): e2e, benchmark | Implemented     |
| `junit`           | JUnit XML, e.g. Playwright's `junit` reporter               | Implemented     |
| `runn`            | `runn run --format json`: scenario-tests                    | TODO            |
| `benchmark`       | `benchmark-tests/results/*.json` metrics                    | TODO            |

benchmark-tests is a Playwright project, so you can load its pass/fail
results with `playwright-json` or `junit` and `--layer benchmark`. To get
the JSON or JUnit file, add the reporter to the Playwright command, for
example `npx playwright test --reporter=json > results.json`.

### 3. Summarize (`summarize`)

```bash
uv run --group reports reports summarize reports/out/results.csv \
  --config reports/environments.yaml --out-dir reports/out/report \
  --width-cm 16 --height-cm 7 --font-pt 9 --dpi 200
```

This command writes `summary.json`, `daily-success-heatmap.{svg,png}` and
`failure-causes.{svg,png}`.

| Option            | Default   | Meaning                                                   |
| ----------------- | --------- | --------------------------------------------------------- |
| `--width-cm`      | 16        | Figure width (cm)                                         |
| `--height-cm`     | 7         | Figure height (cm)                                        |
| `--font-pt`       | 9         | Base font size (pt). Titles, ticks and legends scale from it |
| `--dpi`           | 200       | PNG resolution                                            |
| `--formats`       | `svg,png` | Output formats                                            |
| `--heatmap-min`   | 0.5       | Success rate at the dark end of the heatmap scale. Lower values are drawn at this value |
| `--reclassify`    | off       | Re-run the classification first. Use `--rules` for a custom rule file |
| `--no-figures`    | off       | Write `summary.json` only                                 |

The same command can make a small figure for a screen and a large one for
print. For example, `--width-cm 84 --height-cm 40 --font-pt 36 --dpi 150`
gives a poster-size figure.

### Other commands

- `classify INPUT... -o OUT [--rules FILE] [--keep-existing]` re-assigns
  `failure_cause` in existing common-format files.
- `generate-sample --config FILE -o OUT [--days N] [--runs-per-day N] [--seed N] [--start YYYY-MM-DD] [--environment ID]... [--events FILE]`
  writes [sample data](#sample-data).

## Common format

Each row is one executed test case. Files can be CSV or JSONL (`.jsonl`); the
format is chosen by the file extension.

| Column           | Type        | Description                                                         |
| ---------------- | ----------- | ------------------------------------------------------------------- |
| `run_id`         | str         | Run ID, unique per environment and start time                       |
| `started_at`     | datetime    | Run start, ISO 8601 with a timezone (written in UTC, `...Z`)        |
| `environment`    | str         | Environment ID from the config file                                 |
| `backend`        | str         | Backend from the config file, e.g. `superconducting`, `trapped_ion`, `simulator` |
| `layer`          | enum        | `scenario` / `e2e` / `benchmark`                                    |
| `test_id`        | str         | Scenario or test name                                               |
| `status`         | enum        | `pass` / `fail` / `skip`                                            |
| `duration_s`     | float       | Duration in seconds                                                 |
| `failure_cause`  | enum or empty | `qpu` / `platform` / `test` / `unknown`. Set only when `status` is `fail` |
| `failure_detail` | str or empty | Failure message, e.g. `HTTP 503 on POST /jobs`                     |
| `failure_rule`   | str or empty | Name of the rule that set `failure_cause`. This is the basis of the decision |
| `synthetic`      | bool        | `true` for rows made by the sample generator                        |

`failure_rule` and `synthetic` are optional when you read files. Missing
values are treated as empty and `false`.

## Failure-cause classification

The rules live in a YAML file. The defaults are in
`reports/src/run_reports/rules.default.yaml`. For each `fail` row, the rules
are checked from top to bottom, and the first rule that matches decides
`failure_cause`. Its `name` goes into `failure_rule`. If no rule matches, the
row gets `unknown` with `failure_rule = no-rule-matched`.

| Cause      | Default rules (in order)                                                                    |
| ---------- | ------------------------------------------------------------------------------------------- |
| `qpu`      | `qpu-device-unavailable`: the message says the device is offline, in maintenance or unavailable. `qpu-job-failed-on-device`: the job failed or timed out on the device |
| `platform` | `platform-http-5xx`: HTTP 5xx. `platform-auth-failure`: HTTP 401/403 or an authentication error. `platform-unexpected-schema`: the response schema was not as expected |
| `test`     | `test-fails-in-all-environments`: the same test failed in every environment that ran it on the same UTC day. This points to a change on the test side |
| `qpu`      | `qpu-passes-on-simulator`: a scenario or benchmark test failed on a device but passed on a `simulator` backend on the same day |
| `platform` | `platform-ui-only-failure`: an e2e test failed while every scenario test in the same run passed |
| `unknown`  | None of the above                                                                           |

The rules that look for explicit messages come first. They have the
strongest evidence. The rules that compare rows come after them.

### Rule types

Each rule has a `name`, a `type` and a `cause`. Any rule can also take
`layers: [...]` and `backends: [...]` to limit which rows it applies to.

| `type`                        | Parameters                                                 | Matches when                                           |
| ----------------------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| `pattern`                     | `patterns` (regular expressions)                           | `failure_detail` matches one of the patterns           |
| `same_test_all_environments`  | `window_hours` (24), `min_environments` (2)                | Every environment that ran the test in the window failed it |
| `passes_on_reference_backend` | `reference_backends` (`[simulator]`), `window_hours` (24)  | The same test passed on a reference backend in the window |
| `ui_only_failure`             | `ui_layers` (`[e2e]`), `api_layers` (`[scenario]`)         | Every API-layer test of the same run passed            |

To change the rules, copy the default file, edit it, and pass it with
`--rules`. To add a new rule type, register a factory in Python:

```python
from run_reports.classify import register_rule_type

@register_rule_type("test_id_prefix")
def make_rule(spec, records):
    return lambda record: record.test_id.startswith(spec["prefix"])
```

## Summary and figures

`summary.json` contains:

- `period`, `runs` (number of runs), `test_executions` (number of rows) and
  `status_counts`.
- `success_rate` for all data and per environment. The rate is
  `pass / (pass + fail)`; `skip` is not counted.
- `failure_causes`: the count and share of each cause. `failure_rules`: the
  count for each rule.
- `incidents`: the number of incidents, how many are still open, and the
  MTTR as median, mean and 90th percentile (`mttr_median_hours`,
  `mttr_mean_hours`, `mttr_p90_hours`). These are also given per cause and
  per environment, followed by the list of incidents.
  `mttr_resolution_hours` is the run interval estimated from the data (the
  median gap between consecutive runs of an environment).
    - An **incident** is a stretch of runs, in one environment, that all have
      a failure with the same cause. Runs in which every test was skipped do
      not end an incident.
    - **Time to recover** is the time from the start of the first failing run
      to the start of the first later run without a failure of that cause.
      MTTR statistics use only the incidents that have recovered.
    - **The precision of MTTR is set by the run interval.** Recovery is only
      seen at the next run, so with one run a day every time to recover is a
      whole number of days (`mttr_resolution_hours` = 24).

Figures:

- `daily-success-heatmap`: environments on the vertical axis, UTC dates on
  the horizontal axis, and success rate as colour. The colour scale uses one
  hue, so bad days show up as dark cells.
- `failure-causes`: a stacked bar of failure counts per environment, split
  by cause.

The cause colours are colour-blind safe (Okabe-Ito): `qpu` `#0072B2`,
`platform` `#E69F00`, `test` `#D55E00`, `unknown` `#999999`. Each cause also
has its own hatch pattern, so the bars can be told apart without colour. You
can change the colours with `cause_colors` in the config file. Labels and
legends use `display_name`. If any input row has `synthetic = true`, the
figures show a **SAMPLE DATA** watermark.

## Sample data

`generate-sample` creates data for fictional environments
(`reports/examples/environments.example.yaml`). Use it for demos, for this
page and for the unit tests. With the same seed and the same arguments, the
output is always identical. The defaults are 90 days from 2026-01-01, one run
per day, all environments and seed `20260101`. Every row has
`synthetic = true`. The test names are the generic scenario and test names
used in test-suite.

The data is tuned to look realistic:

- The overall success rate is about 96–97%. The simulator-only environment
  has the highest rate, about 99%.
- Of the failures, about 55% are `qpu`, 28% `platform` and 15% `test`.

It also contains three kinds of events, so that you can check the
classification rules. The events in the default sample are listed in
`reports/examples/sample-events.json`:

1. **QPU maintenance.** Each environment with a real device (`env-a`,
   `env-b`) has one or two maintenance windows of 3–5 days. Its device
   reports maintenance and the tests fail as `qpu`. On the same days,
   `env-c` keeps passing. In the default sample, these are `env-b` on Feb
   10–12 and Mar 3–5, and `env-a` on Mar 14–16.
2. **Platform outage.** One environment returns HTTP 5xx for 1–2 days, so
   its failures are `platform`. In the default sample, this is `env-a` on
   Jan 4–5.
3. **Test change.** The sampling, SSE and MP scenarios fail in every
   environment on one day and pass again the next day. These failures are
   `test`. In the default sample, this is Jan 28.

![Daily success rate (sample data)](asset/daily-success-heatmap.svg)

![Failure causes by environment (sample data)](asset/failure-causes.svg)

The summary of this data set is in `reports/examples/sample-summary.json`. To
regenerate the figures and the summary, run `make report-docs-figures`.
