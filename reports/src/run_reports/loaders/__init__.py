"""Loaders that convert raw test outputs into common-format records.

| name               | input                                   | status          |
| ------------------ | --------------------------------------- | --------------- |
| `playwright-json`  | Playwright JSON reporter (e2e/benchmark)| implemented     |
| `junit`            | JUnit XML (e.g. Playwright `junit`)     | implemented     |
| `runn`             | runn `--format json` output             | TODO            |
| `benchmark`        | benchmark-tests `results/*.json`        | TODO            |

benchmark-tests run on Playwright, so their pass/fail results can already be
loaded with `playwright-json` / `junit` and `--layer benchmark`.
"""

from run_reports.loaders.base import LOADERS, LoaderContext, get_loader, register_loader

# Import modules for their registration side effects.
from run_reports.loaders import junit, pending, playwright  # noqa: F401, E402

__all__ = ["LOADERS", "LoaderContext", "get_loader", "register_loader"]
