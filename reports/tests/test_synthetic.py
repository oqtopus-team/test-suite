from __future__ import annotations

import hashlib

from run_reports.cli import main
from run_reports.synthetic import generate

from conftest import EXAMPLE_CONFIG


def _sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_same_seed_gives_identical_output(tmp_path):
    outs = []
    for i in range(2):
        out = tmp_path / f"s{i}.csv"
        assert main(["generate-sample", "--config", str(EXAMPLE_CONFIG), "-o", str(out)]) == 0
        outs.append(_sha(out))
    assert outs[0] == outs[1]


def test_different_seed_gives_different_output(example_config):
    a, _ = generate(example_config, days=10, seed=1)
    b, _ = generate(example_config, days=10, seed=2)
    assert a != b


def test_defaults_and_period_options(example_config, sample):
    records, events = sample
    assert all(r.synthetic for r in records)
    assert len({r.started_at.date() for r in records}) == 90
    assert {r.environment for r in records} == {"env-a", "env-b", "env-c"}
    assert {e.kind for e in events} == {"maintenance", "outage", "test-change"}
    # Maintenance only on environments that have a real device.
    assert {e.environment for e in events if e.kind == "maintenance"} == {"env-a", "env-b"}

    short, _ = generate(example_config, days=14, runs_per_day=2, environments=["env-a"])
    assert {r.environment for r in short} == {"env-a"}
    assert len({r.run_id for r in short}) == 28


def test_backends_come_from_config(example_config, sample):
    records, _ = sample
    allowed = {e.id: set(e.backends) for e in example_config.environments}
    assert all(r.backend in allowed[r.environment] for r in records)
