"""Aggregations: success rates, failure-cause shares, incidents and MTTR."""

from __future__ import annotations

import statistics
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timezone

from run_reports.config import ReportConfig
from run_reports.schema import CAUSES, Record, format_datetime


def success_rate(records: Iterable[Record]) -> float | None:
    """pass / (pass + fail); ``skip`` is excluded. ``None`` if nothing ran."""
    counts = Counter(r.status for r in records)
    denominator = counts["pass"] + counts["fail"]
    return counts["pass"] / denominator if denominator else None


@dataclass(frozen=True)
class Run:
    run_id: str
    environment: str
    started_at: datetime
    records: tuple[Record, ...]

    def failing_causes(self) -> set[str]:
        return {r.failure_cause or "unknown" for r in self.records if r.status == "fail"}

    def executed(self) -> bool:
        return any(r.status != "skip" for r in self.records)


def group_runs(records: Iterable[Record]) -> list[Run]:
    by_id: dict[str, list[Record]] = defaultdict(list)
    for r in records:
        by_id[r.run_id].append(r)
    runs = [
        Run(
            run_id=run_id,
            environment=rows[0].environment,
            started_at=min(r.started_at for r in rows),
            records=tuple(rows),
        )
        for run_id, rows in by_id.items()
    ]
    runs.sort(key=lambda run: (run.environment, run.started_at, run.run_id))
    return runs


@dataclass(frozen=True)
class Incident:
    environment: str
    cause: str
    started_at: datetime
    resolved_at: datetime | None
    failed_runs: int
    failed_tests: int

    @property
    def time_to_recover_hours(self) -> float | None:
        if self.resolved_at is None:
            return None
        return (self.resolved_at - self.started_at).total_seconds() / 3600.0

    def to_json(self) -> dict[str, object]:
        ttr = self.time_to_recover_hours
        return {
            "environment": self.environment,
            "cause": self.cause,
            "started_at": format_datetime(self.started_at),
            "resolved_at": format_datetime(self.resolved_at) if self.resolved_at else None,
            "time_to_recover_hours": round(ttr, 3) if ttr is not None else None,
            "failed_runs": self.failed_runs,
            "failed_tests": self.failed_tests,
        }


def find_incidents(records: Iterable[Record]) -> list[Incident]:
    """Group consecutive failing runs of one environment and one cause.

    Runs are ordered per environment. An incident for cause ``c`` opens at the
    first run with a ``c`` failure, extends over the following runs that still
    have a ``c`` failure, and is resolved by the first later run without one.
    Its time to recover is that run's start minus the first failing run's
    start. Runs in which every test was skipped neither extend nor resolve an
    incident. Incidents still failing at the end of the data stay open.
    """
    runs_by_env: dict[str, list[Run]] = defaultdict(list)
    for run in group_runs(records):
        if run.executed():
            runs_by_env[run.environment].append(run)

    incidents: list[Incident] = []
    for env, runs in runs_by_env.items():
        open_: dict[str, dict] = {}
        for run in runs:
            causes = run.failing_causes()
            for cause in list(open_):
                if cause not in causes:
                    state = open_.pop(cause)
                    incidents.append(Incident(env, cause, state["start"], run.started_at, state["runs"], state["tests"]))
            for cause in causes:
                n_failed = sum(
                    1 for r in run.records if r.status == "fail" and (r.failure_cause or "unknown") == cause
                )
                state = open_.setdefault(cause, {"start": run.started_at, "runs": 0, "tests": 0})
                state["runs"] += 1
                state["tests"] += n_failed
        for cause, state in open_.items():
            incidents.append(Incident(env, cause, state["start"], None, state["runs"], state["tests"]))
    incidents.sort(key=lambda i: (i.started_at, i.environment, i.cause))
    return incidents


def daily_success(records: Iterable[Record]) -> dict[str, dict[date, float]]:
    """Success rate per environment and UTC date."""
    buckets: dict[tuple[str, date], list[Record]] = defaultdict(list)
    for r in records:
        buckets[(r.environment, _utc_date(r))].append(r)
    out: dict[str, dict[date, float]] = defaultdict(dict)
    for (env, day), rows in buckets.items():
        rate = success_rate(rows)
        if rate is not None:
            out[env][day] = rate
    return dict(out)


def _utc_date(record: Record) -> date:
    return record.started_at.astimezone(timezone.utc).date()


def cause_counts(records: Iterable[Record]) -> dict[str, dict[str, int]]:
    """Failure counts per environment and cause."""
    out: dict[str, dict[str, int]] = defaultdict(lambda: {c: 0 for c in CAUSES})
    for r in records:
        if r.status == "fail":
            out[r.environment][r.failure_cause or "unknown"] += 1
    return dict(out)


def _rate(value: float | None) -> float | None:
    return round(value, 4) if value is not None else None


def _median(values: list[float]) -> float | None:
    return round(statistics.median(values), 3) if values else None


def _mean(values: list[float]) -> float | None:
    return round(statistics.fmean(values), 3) if values else None


def _p90(values: list[float]) -> float | None:
    """90th percentile with linear interpolation between data points."""
    if not values:
        return None
    if len(values) == 1:
        return round(values[0], 3)
    return round(statistics.quantiles(values, n=10, method="inclusive")[-1], 3)


def _mttr_stats(incidents: Iterable[Incident]) -> dict[str, float | None]:
    ttr = [i.time_to_recover_hours for i in incidents if i.resolved_at is not None]
    return {"mttr_median_hours": _median(ttr), "mttr_mean_hours": _mean(ttr), "mttr_p90_hours": _p90(ttr)}


def run_interval_hours(records: Iterable[Record]) -> float | None:
    """Typical time between consecutive runs of one environment, in hours.

    This is the median of the gaps between the starts of consecutive executed
    runs, taken over all environments. It is the resolution of every time to
    recover: an incident is only seen to end at the next run, so recovery
    times are multiples of the run interval. ``None`` if no environment has
    two executed runs.
    """
    runs_by_env: dict[str, list[Run]] = defaultdict(list)
    for run in group_runs(records):
        if run.executed():
            runs_by_env[run.environment].append(run)
    gaps = [
        (b.started_at - a.started_at).total_seconds() / 3600.0
        for runs in runs_by_env.values()
        for a, b in zip(runs, runs[1:])
        if b.started_at > a.started_at
    ]
    return round(statistics.median(gaps), 3) if gaps else None


def summarize(records: Iterable[Record], config: ReportConfig | None = None) -> dict[str, object]:
    records = list(records)
    config = config or ReportConfig()
    if not records:
        raise ValueError("no records to summarize")

    statuses = Counter(r.status for r in records)
    envs = config.order({r.environment for r in records})

    by_env: dict[str, object] = {}
    for env in envs:
        rows = [r for r in records if r.environment == env]
        counts = Counter(r.status for r in rows)
        by_env[env] = {
            "display_name": config.display_name(env),
            "runs": len({r.run_id for r in rows}),
            "pass": counts["pass"],
            "fail": counts["fail"],
            "skip": counts["skip"],
            "success_rate": _rate(success_rate(rows)),
        }

    fails = [r for r in records if r.status == "fail"]
    causes = Counter(r.failure_cause or "unknown" for r in fails)
    rules = Counter(r.failure_rule or "" for r in fails)
    failure_causes = {
        c: {"count": causes[c], "share": _rate(causes[c] / len(fails)) if fails else None} for c in CAUSES
    }

    incidents = find_incidents(records)
    incidents_by_cause = {}
    for c in CAUSES:
        sub = [i for i in incidents if i.cause == c]
        incidents_by_cause[c] = {"count": len(sub), **_mttr_stats(sub)}
    incidents_by_env = {}
    for env in envs:
        sub = [i for i in incidents if i.environment == env]
        incidents_by_env[env] = {
            "count": len(sub),
            **_mttr_stats(sub),
            "mttr_resolution_hours": run_interval_hours(r for r in records if r.environment == env),
        }

    return {
        "synthetic": any(r.synthetic for r in records),
        "period": {
            "start": format_datetime(min(r.started_at for r in records)),
            "end": format_datetime(max(r.started_at for r in records)),
        },
        "runs": len({r.run_id for r in records}),
        "test_executions": len(records),
        "status_counts": {s: statuses[s] for s in ("pass", "fail", "skip")},
        "success_rate": _rate(success_rate(records)),
        "environments": by_env,
        "failure_causes": failure_causes,
        "failure_rules": dict(sorted(rules.items())),
        "incidents": {
            "count": len(incidents),
            "open": sum(1 for i in incidents if i.resolved_at is None),
            **_mttr_stats(incidents),
            "mttr_resolution_hours": run_interval_hours(records),
            "by_cause": incidents_by_cause,
            "by_environment": incidents_by_env,
            "list": [i.to_json() for i in incidents],
        },
    }
