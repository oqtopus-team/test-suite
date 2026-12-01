"""Placeholders for loaders that are not implemented yet."""

from __future__ import annotations

from pathlib import Path

from run_reports.loaders.base import LoaderContext, LoaderError, register_loader
from run_reports.schema import Record


@register_loader("runn")
def load_runn(path: Path, context: LoaderContext) -> list[Record]:
    # TODO: convert `runn run --format json` output (one record per runbook).
    # scenario-tests currently run runn with `--verbose` text output only, so
    # the Taskfile also needs a JSON output option before this can be used.
    raise LoaderError("the runn loader is not implemented yet")


@register_loader("benchmark")
def load_benchmark(path: Path, context: LoaderContext) -> list[Record]:
    # TODO: convert benchmark-tests/results/*.json (error-rate, bell-fidelity)
    # into per-metric records. Pass/fail of the benchmark specs themselves can
    # already be loaded with `playwright-json` or `junit` and `--layer benchmark`.
    raise LoaderError("the benchmark results loader is not implemented yet; use playwright-json")
