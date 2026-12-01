"""Playwright JSON reporter output (``--reporter=json``).

Used for both e2e/ and benchmark-tests/, which are Playwright projects. One
record is produced per test (per Playwright project); retries are folded into
the final outcome, so a flaky test that passed on retry counts as ``pass``.
"""

from __future__ import annotations

import json
from pathlib import Path

from run_reports.loaders.base import LoaderContext, LoaderError, first_line, register_loader
from run_reports.schema import Record, parse_datetime

_OUTCOME = {"expected": "pass", "flaky": "pass", "unexpected": "fail", "skipped": "skip"}


def _error_message(result: dict) -> str | None:
    error = result.get("error") or {}
    if error.get("message"):
        return error["message"]
    for err in result.get("errors") or []:
        if err.get("message"):
            return err["message"]
    return None


def _walk(suite: dict, file_hint: str | None):
    file_name = suite.get("file") or file_hint
    for spec in suite.get("specs") or []:
        yield file_name, spec
    for child in suite.get("suites") or []:
        yield from _walk(child, file_name)


@register_loader("playwright-json")
def load_playwright_json(path: Path, context: LoaderContext) -> list[Record]:
    try:
        report = json.loads(Path(path).read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise LoaderError(f"{path}: not a JSON file: {exc}") from exc
    if "suites" not in report:
        raise LoaderError(f"{path}: not a Playwright JSON report (no 'suites')")

    stats_start = (report.get("stats") or {}).get("startTime")
    started_at = context.resolve_started_at(parse_datetime(stats_start) if stats_start else None)
    run_id = context.resolve_run_id(started_at)
    projects = {
        t.get("projectName")
        for suite in report["suites"]
        for _, spec in _walk(suite, None)
        for t in spec.get("tests") or []
    }

    records: list[Record] = []
    for suite in report["suites"]:
        for file_name, spec in _walk(suite, None):
            for test in spec.get("tests") or []:
                results = test.get("results") or []
                status = _OUTCOME.get(test.get("status", ""), "fail")
                duration = sum(float(r.get("duration") or 0) for r in results) / 1000.0
                detail = None
                if status == "fail" and results:
                    detail = first_line(_error_message(results[-1]))
                test_id = f"{file_name} > {spec.get('title', '')}" if file_name else spec["title"]
                if len(projects) > 1 and test.get("projectName"):
                    test_id = f"[{test['projectName']}] {test_id}"
                records.append(
                    Record(
                        run_id=run_id,
                        started_at=started_at,
                        environment=context.environment,
                        backend=context.backend,
                        layer=context.layer,
                        test_id=test_id,
                        status=status,
                        duration_s=duration,
                        failure_detail=detail,
                    )
                )
    return records
