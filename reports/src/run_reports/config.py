"""Environment definitions, read from a user-provided YAML file.

Like `profiles/<name>.env`, the file describing which environments exist is
owned by whoever runs the suite and is not committed with real values. See
`reports/examples/environments.example.yaml` for the format.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import yaml

from run_reports.schema import CAUSES

# Colour-blind-safe defaults (Okabe-Ito palette).
DEFAULT_CAUSE_COLORS = {
    "qpu": "#0072B2",
    "platform": "#E69F00",
    "test": "#D55E00",
    "unknown": "#999999",
}


class ConfigError(ValueError):
    """Raised when the environment definition file is invalid."""


@dataclass(frozen=True)
class Environment:
    id: str
    display_name: str
    backends: tuple[str, ...]


@dataclass(frozen=True)
class ReportConfig:
    environments: tuple[Environment, ...] = ()
    cause_colors: dict[str, str] = field(default_factory=lambda: dict(DEFAULT_CAUSE_COLORS))

    def get(self, env_id: str) -> Environment | None:
        for env in self.environments:
            if env.id == env_id:
                return env
        return None

    def display_name(self, env_id: str) -> str:
        env = self.get(env_id)
        return env.display_name if env else env_id

    @property
    def environment_ids(self) -> tuple[str, ...]:
        return tuple(env.id for env in self.environments)

    def order(self, env_ids: set[str] | list[str]) -> list[str]:
        """Order environment IDs as in the config; unknown IDs go last, sorted."""
        known = [e for e in self.environment_ids if e in env_ids]
        extra = sorted(set(env_ids) - set(known))
        return known + extra


def parse_config(data: dict) -> ReportConfig:
    if not isinstance(data, dict) or "environments" not in data:
        raise ConfigError("config must be a mapping with an 'environments' list")
    envs: list[Environment] = []
    seen: set[str] = set()
    for i, item in enumerate(data["environments"] or []):
        if not isinstance(item, dict) or not item.get("id"):
            raise ConfigError(f"environments[{i}] must have an 'id'")
        env_id = str(item["id"])
        if env_id in seen:
            raise ConfigError(f"duplicate environment id: {env_id}")
        seen.add(env_id)
        backends = item.get("backends") or []
        if not isinstance(backends, list) or not backends:
            raise ConfigError(f"environment {env_id!r} must list at least one backend")
        envs.append(
            Environment(
                id=env_id,
                display_name=str(item.get("display_name") or env_id),
                backends=tuple(str(b) for b in backends),
            )
        )
    colors = dict(DEFAULT_CAUSE_COLORS)
    for cause, color in (data.get("cause_colors") or {}).items():
        if cause not in CAUSES:
            raise ConfigError(f"cause_colors: unknown cause {cause!r}")
        colors[cause] = str(color)
    return ReportConfig(environments=tuple(envs), cause_colors=colors)


def load_config(path: str | Path | None) -> ReportConfig:
    """Load the environment definitions. ``None`` gives an empty config."""
    if path is None:
        return ReportConfig()
    with Path(path).open(encoding="utf-8") as fh:
        return parse_config(yaml.safe_load(fh) or {})
