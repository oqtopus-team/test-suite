"""Cross-run, cross-environment reports for test-suite results.

The package converts the outputs of scenario-tests (runn), e2e (Playwright)
and benchmark-tests into one common record format, classifies failure causes
with pluggable rules, and renders a summary JSON plus figures.
"""

from run_reports.schema import CAUSES, LAYERS, STATUSES, Record

__all__ = ["CAUSES", "LAYERS", "STATUSES", "Record"]
