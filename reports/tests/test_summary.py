from __future__ import annotations

import pytest

from run_reports.config import parse_config
from run_reports.summary import daily_success, find_incidents, success_rate, summarize

from conftest import rec


def test_success_rate_excludes_skip():
    rows = [rec(status="pass"), rec(status="pass"), rec(status="fail", cause="qpu"), rec(status="skip")]
    assert success_rate(rows) == pytest.approx(2 / 3)
    assert success_rate([rec(status="skip")]) is None


def _run(day, *statuses, env="env-a", cause="qpu"):
    """One run on `day` with tests t0..tn having the given statuses."""
    return [
        rec(
            env=env,
            test=f"t{i}",
            status=s,
            day=day,
            cause=cause if s == "fail" else None,
            run_id=f"{env}-{day}",
        )
        for i, s in enumerate(statuses)
    ]


def test_consecutive_failures_form_one_incident():
    records = (
        _run(0, "pass", "pass")
        + _run(1, "fail", "pass")
        + _run(2, "fail", "fail")
        + _run(3, "fail", "pass")
        + _run(4, "pass", "pass")
    )
    (incident,) = find_incidents(records)
    assert incident.cause == "qpu"
    assert incident.failed_runs == 3
    assert incident.failed_tests == 4
    assert incident.time_to_recover_hours == pytest.approx(72.0)  # day 1 -> day 4


def test_incidents_split_by_cause_and_environment():
    records = (
        _run(0, "fail", "pass", cause="qpu")
        + _run(1, "pass", "pass")
        + _run(2, "fail", "pass", cause="platform")
        + _run(3, "pass", "pass")
        + _run(0, "fail", "pass", env="env-b", cause="qpu")
        + _run(1, "pass", "pass", env="env-b")
    )
    incidents = find_incidents(records)
    assert [(i.environment, i.cause, i.time_to_recover_hours) for i in incidents] == [
        ("env-a", "qpu", 24.0),
        ("env-b", "qpu", 24.0),
        ("env-a", "platform", 24.0),
    ]


def test_different_cause_does_not_resolve_incident():
    records = (
        _run(0, "fail", "pass", cause="qpu")
        + [r for r in _run(1, "pass", "fail", cause="platform")]
        + _run(2, "pass", "pass")
    )
    qpu = [i for i in find_incidents(records) if i.cause == "qpu"]
    assert len(qpu) == 1 and qpu[0].time_to_recover_hours == 24.0


def test_skip_only_runs_neither_extend_nor_resolve():
    records = _run(0, "fail", cause="qpu") + _run(1, "skip") + _run(2, "fail", cause="qpu") + _run(3, "pass")
    (incident,) = find_incidents(records)
    assert incident.failed_runs == 2
    assert incident.time_to_recover_hours == 72.0


def test_unresolved_incident_is_open():
    (incident,) = find_incidents(_run(0, "pass") + _run(1, "fail"))
    assert incident.resolved_at is None and incident.time_to_recover_hours is None


def test_summary_fields_and_mttr_median():
    records = (
        _run(0, "fail", "pass")
        + _run(1, "pass", "pass")  # TTR 24 h
        + _run(2, "fail", "pass")
        + _run(3, "fail", "skip")
        + _run(4, "pass", "pass")  # TTR 48 h
        + _run(5, "fail", "pass")  # open
    )
    config = parse_config({"environments": [{"id": "env-a", "display_name": "A", "backends": ["superconducting"]}]})
    s = summarize(records, config)
    assert s["runs"] == 6
    assert s["test_executions"] == 12
    assert s["status_counts"] == {"pass": 7, "fail": 4, "skip": 1}
    assert s["success_rate"] == pytest.approx(round(7 / 11, 4))
    assert s["environments"]["env-a"]["display_name"] == "A"
    assert s["failure_causes"]["qpu"] == {"count": 4, "share": 1.0}
    assert s["incidents"]["count"] == 3
    assert s["incidents"]["open"] == 1
    assert s["incidents"]["mttr_median_hours"] == 36.0
    assert s["synthetic"] is False


def test_daily_success_per_environment():
    rows = [rec(status="pass"), rec(status="fail", cause="qpu"), rec(env="env-b", status="pass", day=1)]
    daily = daily_success(rows)
    assert list(daily["env-a"].values()) == [0.5]
    assert list(daily["env-b"].values()) == [1.0]


def test_sample_summary_matches_targets(sample, example_config):
    records, _ = sample
    s = summarize(records, example_config)
    assert s["synthetic"] is True
    assert 0.95 <= s["success_rate"] <= 0.98
    rates = {env: v["success_rate"] for env, v in s["environments"].items()}
    assert max(rates, key=rates.get) == "env-c"
    assert rates["env-c"] >= 0.985
    shares = {c: v["share"] for c, v in s["failure_causes"].items()}
    assert 0.50 <= shares["qpu"] <= 0.60
    assert 0.25 <= shares["platform"] <= 0.30
    assert 0.15 <= shares["test"] <= 0.20
    assert s["incidents"]["count"] > 0 and s["incidents"]["mttr_median_hours"] is not None
