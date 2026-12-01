from __future__ import annotations

import json

import pytest

from run_reports.loaders import LoaderContext, get_loader
from run_reports.loaders.base import LoaderError
from run_reports.schema import parse_datetime

PLAYWRIGHT_REPORT = {
    "config": {},
    "stats": {"startTime": "2026-01-02T03:04:05.000Z"},
    "suites": [
        {
            "title": "smoke.spec.ts",
            "file": "smoke.spec.ts",
            "specs": [
                {
                    "title": "top page loads",
                    "tests": [{"projectName": "chromium", "status": "expected", "results": [{"status": "passed", "duration": 1500}]}],
                }
            ],
            "suites": [
                {
                    "title": "nested describe",
                    "specs": [
                        {
                            "title": "job list renders",
                            "tests": [
                                {
                                    "projectName": "chromium",
                                    "status": "unexpected",
                                    "results": [
                                        {"status": "failed", "duration": 1000, "error": {"message": "\u001b[31mfirst try\u001b[39m"}},
                                        {"status": "failed", "duration": 2000, "error": {"message": "\nHTTP 503 on GET /jobs\n  at x"}},
                                    ],
                                }
                            ],
                        },
                        {
                            "title": "flaky one",
                            "tests": [{"projectName": "chromium", "status": "flaky", "results": [{"duration": 10}, {"duration": 20}]}],
                        },
                        {
                            "title": "skipped one",
                            "tests": [{"projectName": "chromium", "status": "skipped", "results": []}],
                        },
                    ],
                }
            ],
        }
    ],
}

JUNIT_REPORT = """<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="device-threshold.spec.ts" timestamp="2026-01-02T03:04:05" tests="3">
    <testcase name="error rate under threshold" classname="device-threshold.spec.ts" time="12.5"/>
    <testcase name="qubit count" classname="device-threshold.spec.ts" time="1.0">
      <failure message="device status: maintenance" type="FAILURE">stack</failure>
    </testcase>
    <testcase name="bell" classname="device-threshold.spec.ts" time="0"><skipped/></testcase>
  </testsuite>
</testsuites>
"""

CTX = LoaderContext(environment="env-a", backend="superconducting", layer="e2e")


def test_playwright_json(tmp_path):
    path = tmp_path / "report.json"
    path.write_text(json.dumps(PLAYWRIGHT_REPORT))
    records = get_loader("playwright-json")(path, CTX)
    by_title = {r.test_id.split(" > ")[-1]: r for r in records}
    assert [r.status for r in records] == ["pass", "fail", "pass", "skip"]
    assert by_title["job list renders"].failure_detail == "HTTP 503 on GET /jobs"
    assert by_title["job list renders"].duration_s == pytest.approx(3.0)
    assert by_title["top page loads"].test_id == "smoke.spec.ts > top page loads"
    assert all(r.started_at == parse_datetime("2026-01-02T03:04:05Z") for r in records)
    assert records[0].run_id == "env-a-20260102T030405Z"


def test_junit(tmp_path):
    path = tmp_path / "junit.xml"
    path.write_text(JUNIT_REPORT)
    ctx = LoaderContext(environment="env-b", backend="trapped_ion", layer="benchmark", run_id="run-1")
    records = get_loader("junit")(path, ctx)
    assert [r.status for r in records] == ["pass", "fail", "skip"]
    assert records[1].failure_detail == "device status: maintenance"
    assert records[0].duration_s == 12.5
    assert {r.run_id for r in records} == {"run-1"}
    assert records[0].started_at == parse_datetime("2026-01-02T03:04:05Z")


def test_context_start_time_overrides_report(tmp_path):
    path = tmp_path / "junit.xml"
    path.write_text(JUNIT_REPORT)
    ctx = LoaderContext("env-a", "superconducting", "e2e", started_at=parse_datetime("2026-02-01T00:00:00+09:00"))
    assert get_loader("junit")(path, ctx)[0].started_at == parse_datetime("2026-01-31T15:00:00Z")


def test_unimplemented_and_unknown_loaders(tmp_path):
    with pytest.raises(LoaderError):
        get_loader("runn")(tmp_path / "x.json", CTX)
    with pytest.raises(LoaderError):
        get_loader("nope")


def test_load_cli_validates_against_config(tmp_path):
    from run_reports.cli import main

    from conftest import EXAMPLE_CONFIG

    path = tmp_path / "junit.xml"
    path.write_text(JUNIT_REPORT)
    out = tmp_path / "out.csv"
    base = ["load", str(path), "--format", "junit", "--layer", "benchmark", "--config", str(EXAMPLE_CONFIG), "-o", str(out)]
    assert main(base + ["--environment", "env-b", "--backend", "trapped_ion"]) == 0
    assert "qpu-device-unavailable" in out.read_text()
    assert main(base + ["--environment", "env-x", "--backend", "trapped_ion"]) == 1
    assert main(base + ["--environment", "env-a", "--backend", "trapped_ion"]) == 1
