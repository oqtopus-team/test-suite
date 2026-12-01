from __future__ import annotations

from datetime import timedelta

import pytest

from run_reports.classify import (
    NO_RULE,
    RuleError,
    classify,
    load_rules,
    parse_rules,
    register_rule_type,
)

from conftest import rec


def _by_test(records):
    return {(r.environment, r.backend, r.test_id): r for r in records if r.status == "fail"}


@pytest.mark.parametrize(
    "detail, cause, rule",
    [
        ("device status: maintenance (superconducting)", "qpu", "qpu-device-unavailable"),
        ("device is offline", "qpu", "qpu-device-unavailable"),
        ("job failed on device: status=failed", "qpu", "qpu-job-failed-on-device"),
        ("job timed out on device after 600 s", "qpu", "qpu-job-failed-on-device"),
        ("HTTP 503 on POST /jobs", "platform", "platform-http-5xx"),
        ("HTTP 401 Unauthorized", "platform", "platform-auth-failure"),
        ("response schema mismatch at $.job_info", "platform", "platform-unexpected-schema"),
        ("something odd", "unknown", NO_RULE),
    ],
)
def test_pattern_rules(detail, cause, rule):
    (out,) = classify([rec(status="fail", detail=detail)])
    assert (out.failure_cause, out.failure_rule) == (cause, rule)
    assert out.failure_detail == detail  # the original detail is kept


def test_same_test_failing_everywhere_is_test_cause():
    t = "sampling-job/sampling-no-transpiler"
    records = [
        rec(env="env-a", test=t, status="fail", detail="AssertionError: x"),
        rec(env="env-b", test=t, status="fail", detail="AssertionError: x"),
        rec(env="env-c", backend="simulator", test=t, status="fail", detail="AssertionError: x"),
        # Next day it passes again; must not affect day 0.
        rec(env="env-a", test=t, day=1),
    ]
    out = classify(records)
    assert {r.failure_cause for r in out if r.status == "fail"} == {"test"}
    assert {r.failure_rule for r in out if r.status == "fail"} == {"test-fails-in-all-environments"}


def test_not_all_environments_failing_is_not_test_cause():
    t = "mp-job/mp"
    records = [
        rec(env="env-a", test=t, status="fail", detail="AssertionError: x"),
        rec(env="env-b", test=t, status="fail", detail="AssertionError: x"),
        rec(env="env-c", backend="simulator", test=t, status="pass"),
    ]
    out = _by_test(classify(records))
    # env-c (simulator) passed, so the device failures are attributed to the QPU.
    assert out[("env-a", "superconducting", t)].failure_rule == "qpu-passes-on-simulator"
    assert out[("env-a", "superconducting", t)].failure_cause == "qpu"


def test_reference_backend_rule_ignores_e2e_and_other_days():
    records = [
        rec(env="env-c", backend="simulator", test="t1", status="pass"),
        rec(env="env-a", test="t1", status="fail", detail="x", day=1),  # other day
        rec(env="env-c", backend="simulator", layer="e2e", test="ui", status="pass"),
        rec(env="env-a", layer="e2e", test="ui", status="fail", detail="x", run_id="ra"),
        rec(env="env-a", test="t2", status="fail", detail="y", run_id="ra"),  # API failing too
    ]
    out = classify(records)
    assert all(r.failure_cause == "unknown" for r in out if r.status == "fail")


def test_ui_only_failure_is_platform():
    records = [
        rec(test="s1", run_id="r1"),
        rec(test="s2", run_id="r1"),
        rec(layer="e2e", test="authenticated/job-detail", status="fail", detail="locator timeout", run_id="r1"),
    ]
    (fail,) = [r for r in classify(records) if r.status == "fail"]
    assert (fail.failure_cause, fail.failure_rule) == ("platform", "platform-ui-only-failure")


def test_non_fail_rows_have_no_cause():
    out = classify([rec(status="pass"), rec(status="skip")])
    assert all(r.failure_cause is None and r.failure_rule is None for r in out)


def test_keep_existing():
    records = [rec(status="fail", detail="HTTP 503", cause="qpu")]
    assert classify(records, keep_existing=True)[0].failure_cause == "qpu"
    assert classify(records)[0].failure_cause == "platform"


def test_rules_are_pluggable(tmp_path):
    @register_rule_type("test_id_prefix")
    def _factory(spec, records):
        return lambda r: r.test_id.startswith(spec["prefix"])

    path = tmp_path / "rules.yaml"
    path.write_text(
        "rules:\n"
        "  - {name: sse-is-platform, type: test_id_prefix, cause: platform, prefix: sse-job/}\n"
        "  - {name: e2e-only, type: pattern, cause: test, patterns: ['.*'], layers: [e2e]}\n"
    )
    rules = load_rules(path)
    out = classify(
        [
            rec(test="sse-job/sse", status="fail", detail="boom"),
            rec(test="mp-job/mp", status="fail", detail="boom"),
            rec(layer="e2e", test="logo", status="fail", detail="boom"),
        ],
        rules,
    )
    assert [(r.failure_cause, r.failure_rule) for r in out] == [
        ("platform", "sse-is-platform"),
        ("unknown", NO_RULE),
        ("test", "e2e-only"),
    ]


@pytest.mark.parametrize(
    "data",
    [
        {},
        {"rules": [{"name": "x", "type": "pattern"}]},
        {"rules": [{"name": "x", "type": "nope", "cause": "qpu"}]},
        {"rules": [{"name": "x", "type": "pattern", "cause": "network", "patterns": ["a"]}]},
        {"rules": [{"name": "x", "type": "pattern", "cause": "qpu", "patterns": ["a"]}] * 2},
    ],
)
def test_invalid_rule_files(data):
    with pytest.raises(RuleError):
        parse_rules(data)


def test_sample_events_are_classified_as_intended(sample):
    records, events = sample
    by_day = {}
    for r in records:
        by_day.setdefault((r.started_at.date(), r.environment), []).append(r)
    start = min(r.started_at for r in records).date()

    for e in events:
        first = start + timedelta(days=e.first_day)
        days = [first + timedelta(days=i) for i in range(e.days)]
        if e.kind == "maintenance":
            for d in days:
                fails = [
                    r
                    for r in by_day[(d, e.environment)] if r.status == "fail" and r.backend == e.backend and r.layer != "e2e"
                ]
                assert fails and all(r.failure_cause == "qpu" for r in fails)
                # The simulator-only environment keeps passing the job tests.
                sim = [r for r in by_day[(d, "env-c")] if r.layer == "scenario"]
                assert sim and all(r.status == "pass" for r in sim)
        elif e.kind == "outage":
            for d in days:
                scen = [r for r in by_day[(d, e.environment)] if r.layer == "scenario"]
                assert all(r.status == "fail" and r.failure_cause == "platform" for r in scen)
        elif e.kind == "test-change":
            (d,) = days
            for env in ("env-a", "env-b", "env-c"):
                causes = {r.failure_cause for r in by_day[(d, env)] if r.failure_rule == "test-fails-in-all-environments"}
                assert causes == {"test"}
                next_day = by_day[(d + timedelta(days=1), env)]
                assert not any(r.failure_cause == "test" for r in next_day)
