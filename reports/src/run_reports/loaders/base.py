"""Loader framework.

A loader is a function ``(path, context) -> list[Record]``. Information that
the raw output does not carry (which environment and backend it ran against,
when, and which layer it belongs to) is passed in through ``LoaderContext``.
"""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from run_reports.schema import Record, format_datetime

Loader = Callable[[Path, "LoaderContext"], list[Record]]

LOADERS: dict[str, Loader] = {}

_ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


class LoaderError(ValueError):
    """Raised when a raw output cannot be converted."""


@dataclass(frozen=True)
class LoaderContext:
    environment: str
    backend: str
    layer: str
    started_at: datetime | None = None
    run_id: str | None = None

    def resolve_started_at(self, fallback: datetime | None) -> datetime:
        started = self.started_at or fallback
        if started is None:
            raise LoaderError("the report has no start time; pass --started-at")
        return started

    def resolve_run_id(self, started_at: datetime) -> str:
        if self.run_id:
            return self.run_id
        return f"{self.environment}-{format_datetime(started_at).replace(':', '').replace('-', '')}"


def register_loader(name: str) -> Callable[[Loader], Loader]:
    def decorator(func: Loader) -> Loader:
        LOADERS[name] = func
        return func

    return decorator


def get_loader(name: str) -> Loader:
    try:
        return LOADERS[name]
    except KeyError:
        raise LoaderError(f"unknown loader {name!r} (known: {sorted(LOADERS)})") from None


def first_line(message: str | None, limit: int = 300) -> str | None:
    """First non-empty line of an error message, without ANSI colours."""
    if not message:
        return None
    for line in _ANSI.sub("", message).splitlines():
        line = line.strip()
        if line:
            return line[:limit]
    return None
