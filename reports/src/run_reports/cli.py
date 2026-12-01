"""Command-line interface: ``uv run --group reports reports <command> ...``."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import date
from pathlib import Path

from run_reports import synthetic
from run_reports.classify import classify, load_rules
from run_reports.config import ConfigError, load_config
from run_reports.loaders import LOADERS, LoaderContext, get_loader
from run_reports.loaders.base import LoaderError
from run_reports.recordio import read_many, write_records
from run_reports.schema import LAYERS, RecordError, parse_datetime


def _cmd_load(args: argparse.Namespace) -> int:
    config = load_config(args.config)
    if config.environments:
        env = config.get(args.environment)
        if env is None:
            raise ConfigError(f"environment {args.environment!r} is not defined in {args.config}")
        if args.backend not in env.backends:
            raise ConfigError(f"backend {args.backend!r} is not listed for environment {env.id!r}")
    context = LoaderContext(
        environment=args.environment,
        backend=args.backend,
        layer=args.layer,
        started_at=parse_datetime(args.started_at) if args.started_at else None,
        run_id=args.run_id,
    )
    loader = get_loader(args.format)
    records = []
    for path in args.inputs:
        records.extend(loader(Path(path), context))
    if not args.no_classify:
        records = classify(records, load_rules(args.rules))
    write_records(args.output, records, append=args.append)
    print(f"wrote {len(records)} record(s) to {args.output}", file=sys.stderr)
    return 0


def _cmd_classify(args: argparse.Namespace) -> int:
    records = classify(read_many(args.inputs), load_rules(args.rules), keep_existing=args.keep_existing)
    write_records(args.output, records)
    print(f"classified {sum(r.status == 'fail' for r in records)} failure(s) -> {args.output}", file=sys.stderr)
    return 0


def _cmd_summarize(args: argparse.Namespace) -> int:
    from run_reports.plots import FigureOptions, render_all
    from run_reports.summary import summarize

    config = load_config(args.config)
    records = read_many(args.inputs)
    if args.reclassify:
        records = classify(records, load_rules(args.rules))
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    summary = summarize(records, config)
    summary_path = out_dir / "summary.json"
    summary_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    written = [summary_path]
    if not args.no_figures:
        opts = FigureOptions(
            width_cm=args.width_cm,
            height_cm=args.height_cm,
            font_pt=args.font_pt,
            dpi=args.dpi,
            formats=tuple(f.strip() for f in args.formats.split(",") if f.strip()),
            heatmap_vmin=args.heatmap_min,
        )
        written += render_all(records, config, out_dir, opts)
    for path in written:
        print(path, file=sys.stderr)
    return 0


def _cmd_generate_sample(args: argparse.Namespace) -> int:
    config = load_config(args.config)
    records, events = synthetic.generate(
        config,
        days=args.days,
        runs_per_day=args.runs_per_day,
        seed=args.seed,
        start=date.fromisoformat(args.start),
        environments=args.environment or None,
    )
    write_records(args.output, records)
    if args.events:
        Path(args.events).parent.mkdir(parents=True, exist_ok=True)
        Path(args.events).write_text(
            json.dumps(
                {"synthetic": True, "seed": args.seed, "events": [e.to_json(date.fromisoformat(args.start)) for e in events]},
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )
    print(f"wrote {len(records)} synthetic record(s) to {args.output}", file=sys.stderr)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="reports", description="Cross-run reports for test-suite results.")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("load", help="convert raw test output into the common format")
    p.add_argument("inputs", nargs="+", help="raw report file(s)")
    p.add_argument("--format", required=True, choices=sorted(LOADERS), help="input format")
    p.add_argument("--environment", required=True, help="environment ID (from the config file)")
    p.add_argument("--backend", required=True, help="backend of the environment the tests ran against")
    p.add_argument("--layer", required=True, choices=LAYERS)
    p.add_argument("--started-at", help="run start (ISO 8601 with timezone); defaults to the report's own")
    p.add_argument("--run-id", help="run ID; defaults to <environment>-<start time>")
    p.add_argument("--config", help="environment definition YAML used to validate --environment/--backend")
    p.add_argument("--rules", help="classification rule YAML (default: bundled rules)")
    p.add_argument("--no-classify", action="store_true", help="leave failure_cause empty")
    p.add_argument("--append", action="store_true", help="append to the output instead of overwriting")
    p.add_argument("-o", "--output", required=True, help="output .csv or .jsonl")
    p.set_defaults(func=_cmd_load)

    p = sub.add_parser("classify", help="(re)assign failure_cause with the rule file")
    p.add_argument("inputs", nargs="+")
    p.add_argument("--rules", help="classification rule YAML (default: bundled rules)")
    p.add_argument("--keep-existing", action="store_true", help="keep causes that are already set")
    p.add_argument("-o", "--output", required=True)
    p.set_defaults(func=_cmd_classify)

    p = sub.add_parser("summarize", help="write summary.json and figures")
    p.add_argument("inputs", nargs="+", help="common-format .csv/.jsonl file(s)")
    p.add_argument("--config", help="environment definition YAML (display names, order, colours)")
    p.add_argument("--out-dir", required=True)
    p.add_argument("--reclassify", action="store_true", help="re-run classification before summarizing")
    p.add_argument("--rules", help="rule YAML for --reclassify")
    p.add_argument("--no-figures", action="store_true")
    p.add_argument("--width-cm", type=float, default=16.0, help="figure width in cm (default 16)")
    p.add_argument("--height-cm", type=float, default=7.0, help="figure height in cm (default 7)")
    p.add_argument("--font-pt", type=float, default=9.0, help="base font size in pt (default 9)")
    p.add_argument("--dpi", type=int, default=200, help="PNG resolution (default 200)")
    p.add_argument("--formats", default="svg,png", help="comma-separated: svg,png (default both)")
    p.add_argument(
        "--heatmap-min", type=float, default=0.5, help="success rate at the dark end of the heatmap scale (default 0.5)"
    )
    p.set_defaults(func=_cmd_summarize)

    p = sub.add_parser("generate-sample", help="generate synthetic sample data for fictional environments")
    p.add_argument("--config", required=True, help="environment definition YAML")
    p.add_argument("--days", type=int, default=synthetic.DEFAULT_DAYS)
    p.add_argument("--runs-per-day", type=int, default=synthetic.DEFAULT_RUNS_PER_DAY)
    p.add_argument("--seed", type=int, default=synthetic.DEFAULT_SEED)
    p.add_argument("--start", default=synthetic.DEFAULT_START.isoformat(), help="first day (YYYY-MM-DD, UTC)")
    p.add_argument("--environment", action="append", help="limit to this environment (repeatable)")
    p.add_argument("--events", help="also write the injected events as JSON")
    p.add_argument("-o", "--output", required=True)
    p.set_defaults(func=_cmd_generate_sample)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (ConfigError, LoaderError, RecordError, ValueError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
