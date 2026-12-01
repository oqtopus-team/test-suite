"""Synthetic sample data for demos, documentation and tests.

The generator works on any environment definition file (use the fictional
`reports/examples/environments.example.yaml`) and is fully deterministic for
a given seed and set of arguments. Every row is marked ``synthetic = true``.

Besides background noise it injects three kinds of events so that the
classification rules and the figures have something to show:

1. QPU maintenance - every environment with a real device gets 1-2 multi-day
   stretches where its device reports maintenance; simulator-only
   environments keep passing.
2. Platform outage - one environment returns HTTP 5xx for 1-2 days.
3. Test change - the same tests fail in every environment on one day and
   pass again the next day.
"""

from __future__ import annotations

import random
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta, timezone

from run_reports.classify import classify, load_rules
from run_reports.config import ReportConfig
from run_reports.schema import Record

# Generic test names taken from test-suite itself.
SCENARIO_TESTS = (
    "sampling-job/sampling-default-transpiler",
    "sampling-job/sampling-custom-transpiler",
    "sampling-job/sampling-no-transpiler",
    "sampling-job/sampling-no-transpiler-mitigation",
    "sampling-job/sampling-qiskit-transpiler",
    "sampling-job/sampling-qiskit-transpiler-mitigation",
    "sampling-job/sampling-with-invalid-qasm",
    "estimation-job/estimation",
    "estimation-job/estimation-qiskit-transpiler",
    "sse-job/sse",
    "sse-job/sse-estimation",
    "sse-job/sse-no-transpiler",
    "sse-job/sse-no-transpiler-failed",
    "sse-job/sse-non-zero-exit",
    "mp-job/mp",
)
E2E_TESTS = (
    "smoke",
    "logo",
    "login-failure",
    "signup",
    "device-list-api",
    "authenticated/composer-sampling",
    "authenticated/device-list",
    "authenticated/job-detail",
    "authenticated/job-list-filter",
    "authenticated/job-submit-validation",
    "authenticated/logout",
    "quality/console",
)
BENCHMARK_TESTS = (
    "device-error-rate",
    "device-threshold",
    "result-archive",
    "bell-fidelity",  # opt-in; always skipped in the sample data
)
OPT_IN_TESTS = {"bell-fidelity"}
# Tests broken by the simulated test-side change.
TEST_CHANGE_TESTS = tuple(t for t in SCENARIO_TESTS if t.startswith(("sampling-job/", "sse-job/", "mp-job/")))

DEFAULT_START = date(2026, 1, 1)
DEFAULT_DAYS = 90
DEFAULT_RUNS_PER_DAY = 1
DEFAULT_SEED = 20260101
REFERENCE_BACKENDS = frozenset({"simulator"})

# Per-row probabilities of background failures.
P_QPU = 0.006  # real-device scenario/benchmark rows
P_PLATFORM_API = 0.0035  # scenario rows
P_PLATFORM_UI = 0.010  # e2e rows
P_UNKNOWN = 0.0015  # any row

QPU_DETAILS = (
    "job failed on device: status=failed",
    "job timed out on device after 600 s",
)
QPU_SILENT_DETAILS = ("assertion failed: expectation value out of tolerance",)
PLATFORM_API_DETAILS = ("HTTP 502 on GET /jobs/{job_id}", "HTTP 503 on POST /jobs")
PLATFORM_UI_DETAILS = (
    "locator timeout: waiting for job table to render",
    "page error: TypeError in job detail view",
)
UNKNOWN_DETAILS = ("connection reset by peer", "runner exited with signal 9")


@dataclass(frozen=True)
class Event:
    kind: str  # "maintenance" | "outage" | "test-change"
    environment: str | None  # None for events affecting every environment
    backend: str | None
    first_day: int
    days: int

    def covers(self, day: int) -> bool:
        return self.first_day <= day < self.first_day + self.days

    def to_json(self, start: date) -> dict[str, object]:
        first = start + timedelta(days=self.first_day)
        return {
            "kind": self.kind,
            "environment": self.environment,
            "backend": self.backend,
            "first_day": first.isoformat(),
            "last_day": (first + timedelta(days=self.days - 1)).isoformat(),
        }


def plan_events(config: ReportConfig, days: int, rng: random.Random) -> list[Event]:
    """Place the injected events in non-overlapping slots of the period."""
    pending: list[tuple[str, str | None, str | None, int]] = []
    for env in config.environments:
        devices = [b for b in env.backends if b not in REFERENCE_BACKENDS]
        if devices:
            for _ in range(rng.randint(1, 2)):
                pending.append(("maintenance", env.id, devices[0], rng.randint(3, 5)))
    if config.environments:
        target = rng.choice(config.environments)
        pending.append(("outage", target.id, None, rng.randint(1, 2)))
        pending.append(("test-change", None, None, 1))
    if not pending:
        return []
    rng.shuffle(pending)
    margin = min(3, max(days // 10, 0))
    usable = days - 2 * margin
    slot = usable / len(pending)
    events = []
    for i, (kind, env_id, backend, length) in enumerate(pending):
        length = max(1, min(length, int(slot) - 1)) if slot >= 2 else 1
        lo = margin + int(i * slot)
        hi = max(lo, margin + int((i + 1) * slot) - length - 1)
        events.append(Event(kind, env_id, backend, rng.randint(lo, hi), length))
    events.sort(key=lambda e: (e.first_day, e.kind, e.environment or ""))
    return events


def _duration(rng: random.Random, layer: str, failed: bool) -> float:
    median = {"scenario": 45.0, "e2e": 12.0, "benchmark": 150.0}[layer]
    value = rng.lognormvariate(0.0, 0.35) * median
    if failed:
        value *= 1.5
    return round(value, 1)


def generate(
    config: ReportConfig,
    days: int = DEFAULT_DAYS,
    runs_per_day: int = DEFAULT_RUNS_PER_DAY,
    seed: int = DEFAULT_SEED,
    start: date = DEFAULT_START,
    environments: list[str] | None = None,
) -> tuple[list[Record], list[Event]]:
    """Generate classified sample records and the list of injected events."""
    if days < 1 or runs_per_day < 1:
        raise ValueError("days and runs_per_day must be at least 1")
    if not config.environments:
        raise ValueError("the config defines no environments")
    if environments:
        unknown = set(environments) - set(config.environment_ids)
        if unknown:
            raise ValueError(f"unknown environment(s): {sorted(unknown)}")
        config = ReportConfig(
            environments=tuple(e for e in config.environments if e.id in environments),
            cause_colors=config.cause_colors,
        )

    rng = random.Random(seed)
    events = plan_events(config, days, rng)
    raw: list[Record] = []
    step = timedelta(hours=24 / runs_per_day)

    for day in range(days):
        day_start = datetime.combine(start + timedelta(days=day), time(15, 0), tzinfo=timezone.utc)
        if runs_per_day > 1:
            day_start = datetime.combine(start + timedelta(days=day), time(0, 0), tzinfo=timezone.utc)
        active = [e for e in events if e.covers(day)]
        for slot in range(runs_per_day):
            for env_index, env in enumerate(config.environments):
                started = day_start + slot * step + timedelta(minutes=7 * env_index)
                run_id = f"{env.id}-{started:%Y%m%dT%H%MZ}"
                outage = any(e.kind == "outage" and e.environment == env.id for e in active)
                test_change = any(e.kind == "test-change" for e in active)
                # Keep simulator-only environments clean while a device is in
                # maintenance, so the contrast is unambiguous.
                quiet = not any(b not in REFERENCE_BACKENDS for b in env.backends) and any(
                    e.kind == "maintenance" for e in active
                )

                def add(layer: str, test_id: str, backend: str, detail: str | None, status: str | None = None):
                    if status is None:
                        status = "fail" if detail else "pass"
                    raw.append(
                        Record(
                            run_id=run_id,
                            started_at=started,
                            environment=env.id,
                            backend=backend,
                            layer=layer,
                            test_id=test_id,
                            status=status,
                            duration_s=0.0 if status == "skip" else _duration(rng, layer, status == "fail"),
                            failure_detail=detail if status == "fail" else None,
                            synthetic=True,
                        )
                    )

                for backend in env.backends:
                    device = backend not in REFERENCE_BACKENDS
                    maintenance = any(
                        e.kind == "maintenance" and e.environment == env.id and e.backend == backend
                        for e in active
                    )
                    for layer, tests in (("scenario", SCENARIO_TESTS), ("benchmark", BENCHMARK_TESTS)):
                        for test_id in tests:
                            if test_id in OPT_IN_TESTS:
                                add(layer, test_id, backend, None, status="skip")
                                continue
                            detail = None
                            roll = rng.random()
                            if outage and layer == "scenario":
                                detail = rng.choice(PLATFORM_API_DETAILS)
                            elif maintenance:
                                detail = f"device status: maintenance ({backend})"
                            elif test_change and test_id in TEST_CHANGE_TESTS:
                                detail = "AssertionError: expected field 'transpile_result' in job result"
                            elif quiet:
                                pass
                            elif device and roll < P_QPU:
                                detail = rng.choice(QPU_DETAILS + QPU_SILENT_DETAILS)
                            elif layer == "scenario" and roll < (P_QPU if device else 0.0) + P_PLATFORM_API:
                                detail = rng.choice(PLATFORM_API_DETAILS)
                            elif roll > 1 - P_UNKNOWN:
                                detail = rng.choice(UNKNOWN_DETAILS)
                            add(layer, test_id, backend, detail)
                # The UI is not backend specific: run e2e once per environment.
                for test_id in E2E_TESTS:
                    detail = None
                    roll = rng.random()
                    if outage:
                        detail = "page error: HTTP 503 from API"
                    elif quiet:
                        pass
                    elif roll < P_PLATFORM_UI:
                        detail = rng.choice(PLATFORM_UI_DETAILS)
                    elif roll > 1 - P_UNKNOWN:
                        detail = rng.choice(UNKNOWN_DETAILS)
                    add("e2e", test_id, env.backends[0], detail)

    return classify(raw, load_rules()), events
