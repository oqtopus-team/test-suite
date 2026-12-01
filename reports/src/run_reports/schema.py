"""The common record format: one row per executed test case."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import datetime, timezone

LAYERS = ("scenario", "e2e", "benchmark")
STATUSES = ("pass", "fail", "skip")
CAUSES = ("qpu", "platform", "test", "unknown")

# Columns of the common format, in output order. The first ten are the core
# format; `failure_rule` records which classification rule produced
# `failure_cause`, and `synthetic` marks rows produced by the sample generator.
COLUMNS = (
    "run_id",
    "started_at",
    "environment",
    "backend",
    "layer",
    "test_id",
    "status",
    "duration_s",
    "failure_cause",
    "failure_detail",
    "failure_rule",
    "synthetic",
)


class RecordError(ValueError):
    """Raised when a record does not follow the common format."""


def parse_datetime(value: str | datetime) -> datetime:
    """Parse an ISO 8601 timestamp that must carry a timezone."""
    if isinstance(value, datetime):
        dt = value
    else:
        text = value.strip()
        # datetime.fromisoformat() accepts "Z" only from Python 3.11.
        if text.endswith(("Z", "z")):
            text = text[:-1] + "+00:00"
        try:
            dt = datetime.fromisoformat(text)
        except ValueError as exc:
            raise RecordError(f"invalid ISO 8601 timestamp: {value!r}") from exc
    if dt.tzinfo is None:
        raise RecordError(f"timestamp must include a timezone: {value!r}")
    return dt


def format_datetime(dt: datetime) -> str:
    """Format a timestamp as ISO 8601 in UTC with a trailing "Z"."""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


@dataclass(frozen=True)
class Record:
    run_id: str
    started_at: datetime
    environment: str
    backend: str
    layer: str
    test_id: str
    status: str
    duration_s: float
    failure_cause: str | None = None
    failure_detail: str | None = None
    failure_rule: str | None = None
    synthetic: bool = field(default=False)

    def __post_init__(self) -> None:
        for name in ("run_id", "environment", "backend", "test_id"):
            if not getattr(self, name):
                raise RecordError(f"{name} must not be empty")
        if self.started_at.tzinfo is None:
            raise RecordError("started_at must include a timezone")
        if self.layer not in LAYERS:
            raise RecordError(f"layer must be one of {LAYERS}, got {self.layer!r}")
        if self.status not in STATUSES:
            raise RecordError(f"status must be one of {STATUSES}, got {self.status!r}")
        if self.duration_s < 0:
            raise RecordError("duration_s must not be negative")
        if self.failure_cause is not None:
            if self.status != "fail":
                raise RecordError("failure_cause is only allowed when status is 'fail'")
            if self.failure_cause not in CAUSES:
                raise RecordError(
                    f"failure_cause must be one of {CAUSES}, got {self.failure_cause!r}"
                )

    def with_cause(self, cause: str | None, rule: str | None) -> Record:
        return replace(self, failure_cause=cause, failure_rule=rule)

    def to_row(self) -> dict[str, str]:
        """Serialize to the flat string form used by CSV."""
        return {
            "run_id": self.run_id,
            "started_at": format_datetime(self.started_at),
            "environment": self.environment,
            "backend": self.backend,
            "layer": self.layer,
            "test_id": self.test_id,
            "status": self.status,
            "duration_s": f"{self.duration_s:.3f}",
            "failure_cause": self.failure_cause or "",
            "failure_detail": self.failure_detail or "",
            "failure_rule": self.failure_rule or "",
            "synthetic": "true" if self.synthetic else "false",
        }

    def to_json(self) -> dict[str, object]:
        """Serialize to the typed form used by JSONL."""
        return {
            "run_id": self.run_id,
            "started_at": format_datetime(self.started_at),
            "environment": self.environment,
            "backend": self.backend,
            "layer": self.layer,
            "test_id": self.test_id,
            "status": self.status,
            "duration_s": round(self.duration_s, 3),
            "failure_cause": self.failure_cause,
            "failure_detail": self.failure_detail,
            "failure_rule": self.failure_rule,
            "synthetic": self.synthetic,
        }

    @classmethod
    def from_mapping(cls, row: dict[str, object]) -> Record:
        """Build a record from a CSV row or a JSON object."""

        def text(name: str) -> str | None:
            value = row.get(name)
            if value is None:
                return None
            value = str(value)
            return value if value != "" else None

        missing = [c for c in COLUMNS[:8] if text(c) is None]
        if missing:
            raise RecordError(f"missing required column(s): {', '.join(missing)}")
        synthetic = row.get("synthetic", False)
        if isinstance(synthetic, str):
            synthetic = synthetic.strip().lower() in ("1", "true", "yes")
        return cls(
            run_id=text("run_id") or "",
            started_at=parse_datetime(text("started_at") or ""),
            environment=text("environment") or "",
            backend=text("backend") or "",
            layer=text("layer") or "",
            test_id=text("test_id") or "",
            status=text("status") or "",
            duration_s=float(text("duration_s") or 0.0),
            failure_cause=text("failure_cause"),
            failure_detail=text("failure_detail"),
            failure_rule=text("failure_rule"),
            synthetic=bool(synthetic),
        )
