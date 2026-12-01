"""Figures: daily success-rate heatmap and failure-cause breakdown.

Size is given in centimetres and the base font size in points so that the
same code produces a small screen figure or a large print figure.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.dates as mdates  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
from matplotlib.colors import LinearSegmentedColormap  # noqa: E402

from run_reports.config import ReportConfig  # noqa: E402
from run_reports.schema import CAUSES, Record  # noqa: E402
from run_reports.summary import cause_counts, daily_success  # noqa: E402

CM_PER_INCH = 2.54
SAMPLE_LABEL = "SAMPLE DATA"
WATERMARK_ID = "sample-data-watermark"
# Secondary encoding so causes stay distinguishable without colour
# (print, colour-vision deficiencies).
CAUSE_HATCHES = {"qpu": "", "platform": "//", "test": "\\\\", "unknown": ".."}
INK = "#333333"
MUTED = "#767676"
GRID = "#DDDDDD"
MISSING = "#F2F2F2"
# Sequential, single hue: 100 % is near white, low success is dark blue, so
# bad days stand out.
SUCCESS_CMAP = LinearSegmentedColormap.from_list("success", ["#08306B", "#4292C6", "#F7FBFF"])


@dataclass(frozen=True)
class FigureOptions:
    width_cm: float = 16.0
    height_cm: float = 7.0
    font_pt: float = 9.0
    dpi: int = 200
    formats: tuple[str, ...] = ("svg", "png")
    heatmap_vmin: float = 0.5

    def __post_init__(self) -> None:
        if self.width_cm <= 0 or self.height_cm <= 0:
            raise ValueError("figure size must be positive")
        if self.font_pt <= 0:
            raise ValueError("font size must be positive")
        if self.dpi <= 0:
            raise ValueError("dpi must be positive")
        if not 0 <= self.heatmap_vmin < 1:
            raise ValueError("heatmap_vmin must be in [0, 1)")
        bad = set(self.formats) - {"svg", "png"}
        if bad:
            raise ValueError(f"unsupported format(s): {sorted(bad)}")


def _style(opts: FigureOptions) -> dict:
    f = opts.font_pt
    return {
        "font.size": f,
        "axes.titlesize": f * 1.15,
        "axes.labelsize": f,
        "xtick.labelsize": f * 0.85,
        "ytick.labelsize": f * 0.9,
        "legend.fontsize": f * 0.9,
        "axes.edgecolor": MUTED,
        "axes.labelcolor": INK,
        "text.color": INK,
        "xtick.color": MUTED,
        "ytick.color": MUTED,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "svg.hashsalt": "run-reports",
        "svg.fonttype": "path",
        "hatch.color": "#FFFFFF",
        "hatch.linewidth": 0.8,
    }


def _new_figure(opts: FigureOptions):
    return plt.figure(figsize=(opts.width_cm / CM_PER_INCH, opts.height_cm / CM_PER_INCH), layout="constrained")


def _watermark(fig, opts: FigureOptions) -> None:
    fig.text(
        0.5,
        0.5,
        SAMPLE_LABEL,
        ha="center",
        va="center",
        rotation=18,
        fontsize=opts.font_pt * 4,
        fontweight="bold",
        color=MUTED,
        alpha=0.25,
        zorder=10,
        gid=WATERMARK_ID,
    )


def _save(fig, out_base: Path, opts: FigureOptions) -> list[Path]:
    out_base.parent.mkdir(parents=True, exist_ok=True)
    written = []
    for fmt in opts.formats:
        path = out_base.with_suffix(f".{fmt}")
        # Drop timestamps so identical input gives identical files.
        metadata = {"Date": None} if fmt == "svg" else {"Software": None}
        fig.savefig(path, format=fmt, dpi=opts.dpi, metadata=metadata)
        written.append(path)
    plt.close(fig)
    return written


def plot_daily_heatmap(
    records: Sequence[Record], config: ReportConfig, out_base: Path, opts: FigureOptions
) -> list[Path]:
    daily = daily_success(records)
    envs = config.order(set(daily))
    days = sorted({d for env in daily.values() for d in env})
    first, last = days[0], days[-1]
    n_days = (last - first).days + 1
    grid = np.full((len(envs), n_days), np.nan)
    for i, env in enumerate(envs):
        for d, rate in daily[env].items():
            grid[i, (d - first).days] = rate

    with plt.rc_context(_style(opts)):
        fig = _new_figure(opts)
        ax = fig.add_subplot()
        cmap = SUCCESS_CMAP.with_extremes(bad=MISSING)
        x0 = mdates.date2num(first)
        mesh = ax.imshow(
            np.ma.masked_invalid(grid),
            aspect="auto",
            interpolation="nearest",
            cmap=cmap,
            vmin=opts.heatmap_vmin,
            vmax=1.0,
            extent=(x0, x0 + n_days, len(envs), 0),
        )
        ax.set_yticks([i + 0.5 for i in range(len(envs))])
        ax.set_yticklabels([config.display_name(e) for e in envs])
        ax.tick_params(axis="y", length=0)
        locator = mdates.AutoDateLocator(minticks=4, maxticks=10)
        ax.xaxis.set_major_locator(locator)
        formatter = mdates.ConciseDateFormatter(locator)
        formatter.offset_formats = ["", "%Y", "%Y", "%Y", "%Y", "%Y"]
        ax.xaxis.set_major_formatter(formatter)
        for side in ("left", "bottom"):
            ax.spines[side].set_visible(False)
        ax.set_title("Daily success rate", loc="left")
        cbar = fig.colorbar(mesh, ax=ax, fraction=0.04, pad=0.01)
        label = "Success rate"
        if opts.heatmap_vmin > 0:
            label += f" (≤{opts.heatmap_vmin:.0%} shown as {opts.heatmap_vmin:.0%})"
        cbar.set_label(label)
        ticks = list(np.linspace(opts.heatmap_vmin, 1.0, 6))
        cbar.set_ticks(ticks)
        cbar.set_ticklabels([f"{t:.0%}" for t in ticks])
        cbar.outline.set_visible(False)
        if any(r.synthetic for r in records):
            _watermark(fig, opts)
        return _save(fig, out_base, opts)


def plot_cause_breakdown(
    records: Sequence[Record], config: ReportConfig, out_base: Path, opts: FigureOptions
) -> list[Path]:
    counts = cause_counts(records)
    envs = config.order({r.environment for r in records})
    labels = [config.display_name(e) for e in envs]
    x = np.arange(len(envs))

    with plt.rc_context(_style(opts)):
        fig = _new_figure(opts)
        ax = fig.add_subplot()
        bottom = np.zeros(len(envs))
        for cause in CAUSES:
            values = np.array([counts.get(e, {}).get(cause, 0) for e in envs], dtype=float)
            ax.bar(
                x,
                values,
                width=0.55,
                bottom=bottom,
                color=config.cause_colors[cause],
                hatch=CAUSE_HATCHES[cause],
                edgecolor="white",
                linewidth=1.0,
                label=cause,
            )
            bottom += values
        for xi, total in zip(x, bottom):
            ax.text(xi, total, f"{int(total)}", ha="center", va="bottom", fontsize=opts.font_pt * 0.85, color=INK)
        ax.set_xticks(x)
        ax.set_xticklabels(labels)
        ax.tick_params(axis="x", length=0)
        ax.set_ylabel("Failed test executions")
        ax.yaxis.grid(True, color=GRID, linewidth=0.6)
        ax.set_axisbelow(True)
        ax.set_ylim(0, max(bottom.max() * 1.12, 1))
        ax.set_title("Failure causes by environment", loc="left")
        ax.legend(title="Cause", frameon=False, loc="upper left", bbox_to_anchor=(1.0, 1.0))
        if any(r.synthetic for r in records):
            _watermark(fig, opts)
        return _save(fig, out_base, opts)


def render_all(
    records: Iterable[Record], config: ReportConfig, out_dir: Path, opts: FigureOptions
) -> list[Path]:
    records = list(records)
    out_dir = Path(out_dir)
    written = plot_daily_heatmap(records, config, out_dir / "daily-success-heatmap", opts)
    written += plot_cause_breakdown(records, config, out_dir / "failure-causes", opts)
    return written


__all__ = ["FigureOptions", "plot_cause_breakdown", "plot_daily_heatmap", "render_all", "SAMPLE_LABEL"]
