"""Failure-cause classification driven by a rule file.

Rules live in YAML (the default set is `rules.default.yaml` next to this
module) and are evaluated in order for every ``fail`` record; the first rule
that matches sets ``failure_cause`` and its ``name`` is stored in
``failure_rule`` as the basis of the decision. A record no rule matches gets
``unknown`` with ``failure_rule = "no-rule-matched"``.

Each rule has a ``type`` that selects its matcher. Every rule also accepts
the optional filters ``layers`` and ``backends``, which restrict the fail
records the rule applies to. New matchers can be added
without touching this module::

    from run_reports.classify import register_rule_type

    @register_rule_type("my_type")
    def make_my_rule(spec, records):
        def match(record):
            return ...  # True when the rule applies to this fail record
        return match
"""

from __future__ import annotations

import re
from collections import defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from importlib import resources
from pathlib import Path

import yaml

from run_reports.schema import CAUSES, Record

NO_RULE = "no-rule-matched"

Matcher = Callable[[Record], bool]
RuleFactory = Callable[[dict, list[Record]], Matcher]

_RULE_TYPES: dict[str, RuleFactory] = {}


class RuleError(ValueError):
    """Raised for an invalid rule definition."""


def register_rule_type(name: str) -> Callable[[RuleFactory], RuleFactory]:
    def decorator(factory: RuleFactory) -> RuleFactory:
        _RULE_TYPES[name] = factory
        return factory

    return decorator


def rule_types() -> list[str]:
    return sorted(_RULE_TYPES)


def _bucket(record: Record, window_hours: float) -> int:
    return int(record.started_at.timestamp() // (window_hours * 3600))


# --------------------------------------------------------------------------
# Built-in rule types
# --------------------------------------------------------------------------


@register_rule_type("pattern")
def _pattern_rule(spec: dict, records: list[Record]) -> Matcher:
    """Match ``failure_detail`` against regular expressions."""
    patterns = spec.get("patterns")
    if not patterns:
        raise RuleError(f"rule {spec.get('name')!r}: 'patterns' is required")
    compiled = [re.compile(p) for p in patterns]

    def match(record: Record) -> bool:
        detail = record.failure_detail or ""
        return any(p.search(detail) for p in compiled)

    return match


@register_rule_type("same_test_all_environments")
def _all_environments_rule(spec: dict, records: list[Record]) -> Matcher:
    """The same test fails in every environment that ran it in one time window.

    Parameters: ``window_hours`` (default 24, windows aligned to UTC
    midnight when 24) and ``min_environments`` (default 2).
    """
    window = float(spec.get("window_hours", 24))
    min_envs = int(spec.get("min_environments", 2))
    ran: dict[tuple[str, int], set[str]] = defaultdict(set)
    failed: dict[tuple[str, int], set[str]] = defaultdict(set)
    for r in records:
        if r.status == "skip":
            continue
        key = (r.test_id, _bucket(r, window))
        ran[key].add(r.environment)
        if r.status == "fail":
            failed[key].add(r.environment)

    def match(record: Record) -> bool:
        key = (record.test_id, _bucket(record, window))
        envs = ran.get(key, set())
        return len(envs) >= min_envs and failed.get(key, set()) == envs

    return match


@register_rule_type("passes_on_reference_backend")
def _reference_backend_rule(spec: dict, records: list[Record]) -> Matcher:
    """The test failed on a real device but passed on a reference backend
    (typically a simulator) in the same time window.

    Parameters: ``reference_backends`` (default ``[simulator]``) and
    ``window_hours`` (default 24).
    """
    reference = set(spec.get("reference_backends") or ["simulator"])
    window = float(spec.get("window_hours", 24))
    passed: set[tuple[str, int]] = set()
    for r in records:
        if r.status == "pass" and r.backend in reference:
            passed.add((r.test_id, _bucket(r, window)))

    def match(record: Record) -> bool:
        if record.backend in reference:
            return False
        return (record.test_id, _bucket(record, window)) in passed

    return match


@register_rule_type("ui_only_failure")
def _ui_only_rule(spec: dict, records: list[Record]) -> Matcher:
    """A UI test failed while every API-level test in the same run passed.

    Parameters: ``ui_layers`` (default ``[e2e]``) and ``api_layers``
    (default ``[scenario]``).
    """
    ui_layers = set(spec.get("ui_layers") or ["e2e"])
    api_layers = set(spec.get("api_layers") or ["scenario"])
    api_ok: dict[str, bool] = {}
    for r in records:
        if r.layer in api_layers and r.status != "skip":
            api_ok[r.run_id] = api_ok.get(r.run_id, True) and r.status == "pass"

    def match(record: Record) -> bool:
        return record.layer in ui_layers and api_ok.get(record.run_id, False)

    return match


# --------------------------------------------------------------------------
# Rule loading and classification
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Rule:
    name: str
    type: str
    cause: str
    spec: dict


def parse_rules(data: dict) -> list[Rule]:
    if not isinstance(data, dict) or not isinstance(data.get("rules"), list):
        raise RuleError("rule file must be a mapping with a 'rules' list")
    rules: list[Rule] = []
    names: set[str] = set()
    for i, spec in enumerate(data["rules"]):
        if not isinstance(spec, dict):
            raise RuleError(f"rules[{i}] must be a mapping")
        name = spec.get("name")
        rtype = spec.get("type")
        cause = spec.get("cause")
        if not name or not rtype or not cause:
            raise RuleError(f"rules[{i}] needs 'name', 'type' and 'cause'")
        if name in names:
            raise RuleError(f"duplicate rule name: {name}")
        if rtype not in _RULE_TYPES:
            raise RuleError(f"rule {name!r}: unknown type {rtype!r} (known: {rule_types()})")
        if cause not in CAUSES:
            raise RuleError(f"rule {name!r}: cause must be one of {CAUSES}")
        names.add(name)
        rules.append(Rule(name=str(name), type=str(rtype), cause=str(cause), spec=spec))
    return rules


def load_rules(path: str | Path | None = None) -> list[Rule]:
    """Load rules from ``path``, or the bundled defaults when ``None``."""
    if path is None:
        text = resources.files("run_reports").joinpath("rules.default.yaml").read_text("utf-8")
    else:
        text = Path(path).read_text(encoding="utf-8")
    return parse_rules(yaml.safe_load(text) or {})


def _with_filters(spec: dict, match: Matcher) -> Matcher:
    layers = set(spec.get("layers") or [])
    backends = set(spec.get("backends") or [])
    if not layers and not backends:
        return match

    def filtered(record: Record) -> bool:
        if layers and record.layer not in layers:
            return False
        if backends and record.backend not in backends:
            return False
        return match(record)

    return filtered


def classify(
    records: Iterable[Record],
    rules: list[Rule] | None = None,
    keep_existing: bool = False,
) -> list[Record]:
    """Return a copy of ``records`` with ``failure_cause``/``failure_rule`` set.

    Rows that are not ``fail`` get both fields cleared. With
    ``keep_existing``, fail rows that already carry a cause are left as is.
    """
    records = list(records)
    if rules is None:
        rules = load_rules()
    matchers = [(rule, _with_filters(rule.spec, _RULE_TYPES[rule.type](rule.spec, records))) for rule in rules]
    out: list[Record] = []
    for record in records:
        if record.status != "fail":
            out.append(record.with_cause(None, None))
            continue
        if keep_existing and record.failure_cause:
            out.append(record)
            continue
        for rule, match in matchers:
            if match(record):
                out.append(record.with_cause(rule.cause, rule.name))
                break
        else:
            out.append(record.with_cause("unknown", NO_RULE))
    return out
