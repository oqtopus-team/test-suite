"""JUnit XML (Playwright's ``junit`` reporter, and most other runners)."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from pathlib import Path

from run_reports.loaders.base import LoaderContext, LoaderError, first_line, register_loader
from run_reports.schema import Record, parse_datetime


@register_loader("junit")
def load_junit(path: Path, context: LoaderContext) -> list[Record]:
    try:
        root = ET.parse(path).getroot()
    except ET.ParseError as exc:
        raise LoaderError(f"{path}: not an XML file: {exc}") from exc
    suites = [root] if root.tag == "testsuite" else root.findall(".//testsuite")
    if root.tag not in ("testsuite", "testsuites"):
        raise LoaderError(f"{path}: not a JUnit report (root <{root.tag}>)")

    stamps = [s.get("timestamp") for s in suites if s.get("timestamp")]
    fallback = None
    if stamps:
        stamp = min(stamps)
        # JUnit timestamps often omit the timezone; treat those as UTC.
        if not (stamp.endswith("Z") or "+" in stamp[10:] or "-" in stamp[10:]):
            stamp += "Z"
        fallback = parse_datetime(stamp)
    started_at = context.resolve_started_at(fallback)
    run_id = context.resolve_run_id(started_at)

    records: list[Record] = []
    for suite in suites:
        for case in suite.findall("testcase"):
            failure = case.find("failure")
            if failure is None:
                failure = case.find("error")
            if failure is not None:
                status = "fail"
                detail = first_line(failure.get("message") or failure.text)
            elif case.find("skipped") is not None:
                status, detail = "skip", None
            else:
                status, detail = "pass", None
            classname = case.get("classname") or suite.get("name") or ""
            name = case.get("name") or ""
            records.append(
                Record(
                    run_id=run_id,
                    started_at=started_at,
                    environment=context.environment,
                    backend=context.backend,
                    layer=context.layer,
                    test_id=f"{classname} > {name}" if classname else name,
                    status=status,
                    duration_s=float(case.get("time") or 0.0),
                    failure_detail=detail,
                )
            )
    return records
