from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from run_reports.config import load_config
from run_reports.schema import Record
from run_reports.synthetic import generate

REPORTS_DIR = Path(__file__).resolve().parents[1]
EXAMPLE_CONFIG = REPORTS_DIR / "examples" / "environments.example.yaml"
T0 = datetime(2026, 1, 1, 15, 0, tzinfo=timezone.utc)


def rec(
    *,
    env: str = "env-a",
    backend: str = "superconducting",
    layer: str = "scenario",
    test: str = "sampling-job/sampling-default-transpiler",
    status: str = "pass",
    day: int = 0,
    hour: int = 0,
    detail: str | None = None,
    cause: str | None = None,
    run_id: str | None = None,
) -> Record:
    started = T0 + timedelta(days=day, hours=hour)
    return Record(
        run_id=run_id or f"{env}-{day}-{hour}",
        started_at=started,
        environment=env,
        backend=backend,
        layer=layer,
        test_id=test,
        status=status,
        duration_s=1.0,
        failure_cause=cause,
        failure_detail=detail,
    )


@pytest.fixture(scope="session")
def example_config():
    return load_config(EXAMPLE_CONFIG)


@pytest.fixture(scope="session")
def sample(example_config):
    """Default sample data set (90 days, seed fixed) and its injected events."""
    return generate(example_config)
