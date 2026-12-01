from __future__ import annotations

from datetime import datetime

import pytest

from run_reports.recordio import read_records, write_records
from run_reports.schema import Record, RecordError, parse_datetime

from conftest import rec


def test_csv_and_jsonl_round_trip(tmp_path):
    records = [
        rec(status="pass"),
        rec(status="fail", detail="HTTP 503 on POST /jobs", cause="platform"),
        rec(status="skip", layer="benchmark", test="bell-fidelity"),
    ]
    for name in ("r.csv", "r.jsonl"):
        path = tmp_path / name
        write_records(path, records)
        assert read_records(path) == records


def test_append_keeps_single_header(tmp_path):
    path = tmp_path / "r.csv"
    write_records(path, [rec()])
    write_records(path, [rec(day=1)], append=True)
    assert path.read_text().count("run_id,") == 1
    assert len(read_records(path)) == 2


def test_timestamp_requires_timezone():
    assert parse_datetime("2026-01-01T00:00:00Z").utcoffset().total_seconds() == 0
    with pytest.raises(RecordError):
        parse_datetime("2026-01-01T00:00:00")


@pytest.mark.parametrize(
    "overrides",
    [
        {"layer": "unit"},
        {"status": "error"},
        {"status": "pass", "failure_cause": "qpu"},
        {"status": "fail", "failure_cause": "network"},
        {"duration_s": -1.0},
        {"environment": ""},
    ],
)
def test_invalid_records_are_rejected(overrides):
    base = dict(
        run_id="r",
        started_at=parse_datetime("2026-01-01T00:00:00Z"),
        environment="env-a",
        backend="superconducting",
        layer="scenario",
        test_id="t",
        status="fail",
        duration_s=1.0,
    )
    base.update(overrides)
    with pytest.raises(RecordError):
        Record(**base)


def test_naive_datetime_rejected():
    with pytest.raises(RecordError):
        rec().__class__(
            run_id="r",
            started_at=datetime(2026, 1, 1),
            environment="e",
            backend="b",
            layer="e2e",
            test_id="t",
            status="pass",
            duration_s=0.0,
        )
