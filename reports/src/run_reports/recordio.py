"""Read and write records as CSV or JSONL (chosen by file extension)."""

from __future__ import annotations

import csv
import json
from collections.abc import Iterable
from pathlib import Path

from run_reports.schema import COLUMNS, Record, RecordError


def _is_jsonl(path: Path) -> bool:
    return path.suffix.lower() in (".jsonl", ".ndjson")


def read_records(path: str | Path) -> list[Record]:
    path = Path(path)
    records: list[Record] = []
    with path.open(encoding="utf-8", newline="") as fh:
        if _is_jsonl(path):
            for lineno, line in enumerate(fh, start=1):
                if not line.strip():
                    continue
                try:
                    records.append(Record.from_mapping(json.loads(line)))
                except (RecordError, ValueError) as exc:
                    raise RecordError(f"{path}:{lineno}: {exc}") from exc
        else:
            for lineno, row in enumerate(csv.DictReader(fh), start=2):
                try:
                    records.append(Record.from_mapping(row))
                except (RecordError, ValueError) as exc:
                    raise RecordError(f"{path}:{lineno}: {exc}") from exc
    return records


def read_many(paths: Iterable[str | Path]) -> list[Record]:
    records: list[Record] = []
    for path in paths:
        records.extend(read_records(path))
    return records


def write_records(path: str | Path, records: Iterable[Record], append: bool = False) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    exists = path.exists() and path.stat().st_size > 0
    mode = "a" if append else "w"
    with path.open(mode, encoding="utf-8", newline="") as fh:
        if _is_jsonl(path):
            for record in records:
                fh.write(json.dumps(record.to_json(), ensure_ascii=False, sort_keys=False))
                fh.write("\n")
        else:
            writer = csv.DictWriter(fh, fieldnames=list(COLUMNS), lineterminator="\n")
            if not (append and exists):
                writer.writeheader()
            for record in records:
                writer.writerow(record.to_row())
