from __future__ import annotations

import json
import struct

import pytest

from run_reports.cli import main
from run_reports.plots import WATERMARK_ID, FigureOptions
from run_reports.recordio import write_records

from conftest import EXAMPLE_CONFIG, rec


def _png_size(path):
    with path.open("rb") as fh:
        header = fh.read(24)
    return struct.unpack(">II", header[16:24])


@pytest.fixture(scope="module")
def sample_csv(tmp_path_factory):
    out = tmp_path_factory.mktemp("sample") / "results.csv"
    assert main(["generate-sample", "--config", str(EXAMPLE_CONFIG), "--days", "20", "-o", str(out)]) == 0
    return out


def test_summarize_writes_summary_and_figures(tmp_path, sample_csv):
    out = tmp_path / "out"
    args = ["summarize", str(sample_csv), "--config", str(EXAMPLE_CONFIG), "--out-dir", str(out)]
    assert main(args + ["--width-cm", "12.7", "--height-cm", "5.08", "--font-pt", "7", "--dpi", "100"]) == 0
    summary = json.loads((out / "summary.json").read_text())
    assert summary["synthetic"] is True
    for name in ("daily-success-heatmap", "failure-causes"):
        svg = (out / f"{name}.svg").read_text()
        assert WATERMARK_ID in svg
        # 12.7 cm x 5.08 cm at 100 dpi = 500 x 200 px
        assert _png_size(out / f"{name}.png") == (500, 200)


def test_figure_size_scales_with_options(tmp_path, sample_csv):
    out = tmp_path / "big"
    args = ["summarize", str(sample_csv), "--config", str(EXAMPLE_CONFIG), "--out-dir", str(out)]
    assert main(args + ["--width-cm", "50.8", "--height-cm", "25.4", "--font-pt", "24", "--dpi", "50", "--formats", "png"]) == 0
    assert _png_size(out / "failure-causes.png") == (1000, 500)
    assert not (out / "failure-causes.svg").exists()


def test_figures_are_reproducible(tmp_path, sample_csv):
    hashes = []
    for i in range(2):
        out = tmp_path / f"o{i}"
        assert main(["summarize", str(sample_csv), "--config", str(EXAMPLE_CONFIG), "--out-dir", str(out), "--formats", "svg"]) == 0
        hashes.append((out / "daily-success-heatmap.svg").read_bytes())
    assert hashes[0] == hashes[1]


def test_no_watermark_for_real_data(tmp_path):
    data = tmp_path / "real.csv"
    write_records(
        data,
        [rec(), rec(status="fail", detail="HTTP 503", cause="platform"), rec(env="env-c", backend="simulator", day=1)],
    )
    out = tmp_path / "out"
    assert main(["summarize", str(data), "--out-dir", str(out), "--formats", "svg"]) == 0
    assert WATERMARK_ID not in (out / "failure-causes.svg").read_text()
    assert json.loads((out / "summary.json").read_text())["synthetic"] is False


@pytest.mark.parametrize(
    "kwargs",
    [{"width_cm": 0}, {"font_pt": -1}, {"dpi": 0}, {"formats": ("pdf",)}, {"heatmap_vmin": 1.0}],
)
def test_invalid_figure_options(kwargs):
    with pytest.raises(ValueError):
        FigureOptions(**kwargs)
