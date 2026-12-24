/**
 * Persistence for Layer-2 Bell pair fidelity results.
 *
 * A failing test makes Playwright restart its worker, so state held in the
 * spec module does not survive a run. The spec therefore writes the run
 * context (`_run.json`) and one entry per measured pair (`pair-<c>-<t>.json`)
 * to `results/bell/`; a retry overwrites the same file so the final attempt
 * wins. Global setup clears the directory and global teardown merges the
 * entries into `results/bell-fidelity.json` (read by `render-bell-map.mjs`)
 * and `results/bell-fidelity-summary.md` (appended to the Job Summary).
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  SIMULATOR_DEVICE,
  usesPhysicalQubits,
  type BellBasis,
  type BellExpectations,
  type BellMitigation,
  type BellVariant,
  type BellVariantName,
  type BestCoupling,
  type PairEvaluation,
  type QubitPair,
  type Topology,
} from './bell-fidelity';

// `BELL_RESULTS_DIR` redirects the Bell entries and outputs (used by the
// mock-API test, which runs the Bell spec in a child process).
const RESULTS_DIR = process.env.BELL_RESULTS_DIR || join(__dirname, '..', 'results');

/**
 * Files under a results directory (`results/` by default; unit tests pass a
 * temporary one so they never touch a real run's results).
 */
function paths(dir: string) {
  const entries = join(dir, 'bell');
  return {
    entries,
    run: join(entries, '_run.json'),
    json: join(dir, 'bell-fidelity.json'),
    summary: join(dir, 'bell-fidelity-summary.md'),
  };
}

export interface QubitMapping {
  logical: number;
  physical: number;
}

/**
 * One measurement basis of a pair. `counts` and `expectation` are always raw;
 * both variants are in `BellResult.raw` / `BellResult.mitigated`.
 */
export interface BellBasisResult {
  counts: unknown;
  /** ⟨PP⟩ = P(even) − P(odd); `null` when the counts were rejected or missing. */
  expectation: number | null;
  job_id?: string;
  /**
   * Physical pair (`control-target`) this basis ran on, from its transpile
   * result (logical mode); `null` when unknown.
   */
  physical_pair?: string | null;
}

/** One measured pair. `qubit_mapping` is ordered control, target. */
export interface BellResult {
  pair: string;
  /**
   * Physical qubits the pair ran on (`control-target`), or `null` when
   * unknown — a logical run whose transpile result had no usable mapping.
   */
  physical_pair: string | null;
  /** Shots per basis. */
  shots: number;
  /**
   * Fidelity with |Φ+⟩, F = (1 + ⟨XX⟩ − ⟨YY⟩ + ⟨ZZ⟩) / 4, always of the raw
   * result; `null` when it could not be evaluated (see `error`) or raw is not
   * available.
   */
  fidelity: number | null;
  /** Raw parity expectations of the three bases; `null` like `fidelity`. */
  expectations: BellExpectations | null;
  threshold: number;
  /** Raw `fidelity >= threshold`; `false` when raw is not available. */
  pass: boolean;
  /** `BELL_MITIGATION` of the run (absent in results written before it existed). */
  mitigation?: BellMitigation;
  /**
   * Variant whose `pass` fails the test (when the threshold is enforced):
   * `raw` for `both` and `none`, `mitigated` for `pseudo_inverse`.
   */
  verdict?: BellVariantName;
  /** Unmitigated result; `null` when no raw counts were obtained. */
  raw?: BellVariant | null;
  /** Readout-error mitigated result (`pseudo_inverse`); `null` when none was obtained. */
  mitigated?: BellVariant | null;
  /** Counts and expectation per measured basis. */
  bases: Partial<Record<BellBasis, BellBasisResult>>;
  qubit_mapping?: QubitMapping[];
  /** Why the sampling result was rejected (e.g. malformed counts). */
  error?: string;
  /** Playwright retry index of the attempt that produced this entry. */
  retry: number;
}

/** Context of the run, written once the device has been inspected. */
export interface BellRun {
  device: string;
  qubit_mode: 'physical' | 'logical';
  pair_selection: string;
  /** Requested pairs (`control-target`), in the order they are measured. */
  pairs: string[];
  /** Shots per basis. */
  shots: number;
  /**
   * Qiskit `optimization_level` sent with logical-mode jobs on a real device;
   * `null` when the jobs are not transpiled with an explicit level (physical
   * mode, or the `qulacs` simulator).
   */
  optimization_level?: number | null;
  /**
   * `BELL_MITIGATION`: which variants each pair collects (absent in runs
   * written before it existed, which are read as `none`).
   */
  mitigation?: BellMitigation;
  /** Variant whose `pass` fails the test (see `BellResult.verdict`); default raw. */
  verdict?: BellVariantName;
  selected: BestCoupling | null;
  /** Why the run could not start (device lookup failed); fails the run. */
  setup_error: string | null;
  /** Why the manually specified pairs were rejected; fails the run. */
  pair_error: string | null;
  /** Why the measurement is not possible on this device; a skip. */
  skip_reason: string | null;
  available_pairs: QubitPair[];
  topology: Topology | null;
}

/** Variant `error` when the bases are not known to share one physical pair. */
export const MAPPING_NOT_CONFIRMED =
  'not scored: the bases are not confirmed to share one physical pair (see the pair error)';

/** What `buildPairResult` needs besides the evaluation. */
export interface PairResultInput {
  pair: string;
  physical_pair: string | null;
  shots: number;
  threshold: number;
  mitigation: BellMitigation;
  ev: PairEvaluation;
  /** Why the pair fails (required variant missing, mapping mismatch, ...). */
  errors: string[];
  /**
   * Logical mode: the bases ran on different physical pairs, or (on a real
   * device) not every basis has a qubit mapping, so no F describes a
   * confirmed single pair: the pair fields and both variants are left
   * unscored (counts are kept).
   */
  mismatch: boolean;
  bases: Partial<Record<BellBasis, BellBasisResult>>;
  qubit_mapping?: QubitMapping[];
  retry: number;
}

/**
 * The recorded result of a pair whose jobs all finished. The pair fields
 * (`fidelity`, `expectations`, `pass`) are the raw result whenever raw was
 * computed — also when the pair fails for another reason (e.g. missing
 * mitigated counts), which `error` and the test outcome report.
 *
 * A mapping mismatch or incomplete mapping (`mismatch`) empties them
 * (`pass: false`) and also clears `fidelity`, `expectations` and `pass` of
 * both `raw` and `mitigated` (set to `null`, with `error` saying why), since
 * neither variant's F belongs to a confirmed physical pair. Their counts
 * per basis are kept.
 */
export function buildPairResult(input: PairResultInput): BellResult {
  const { ev, mismatch, errors } = input;
  const unscored = (v: BellVariant | null): BellVariant | null =>
    v && mismatch
      ? {
          ...v,
          fidelity: null,
          expectations: null,
          pass: null,
          error: MAPPING_NOT_CONFIRMED + (v.error ? `; ${v.error}` : ''),
        }
      : v;
  return {
    pair: input.pair,
    physical_pair: input.physical_pair,
    shots: input.shots,
    fidelity: mismatch ? null : ev.fidelity,
    expectations: mismatch ? null : ev.expectations,
    threshold: input.threshold,
    pass: mismatch ? false : ev.pass,
    mitigation: input.mitigation,
    verdict: ev.verdict,
    raw: unscored(ev.raw),
    mitigated: unscored(ev.mitigated),
    bases: input.bases,
    qubit_mapping: input.qubit_mapping,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
    retry: input.retry,
  };
}

/** Record (or replace) the run context. */
export function recordBellRun(run: BellRun, dir = RESULTS_DIR): void {
  const p = paths(dir);
  mkdirSync(p.entries, { recursive: true });
  writeFileSync(p.run, `${JSON.stringify(run, null, 2)}\n`);
}

/** Record (or replace on retry) the result for a single pair. */
export function recordBellResult(result: BellResult, dir = RESULTS_DIR): void {
  const p = paths(dir);
  mkdirSync(p.entries, { recursive: true });
  writeFileSync(
    join(p.entries, `pair-${result.pair}.json`),
    `${JSON.stringify(result, null, 2)}\n`,
  );
}

/** Drop entries and outputs left over from a previous run. */
export function clearBellResults(dir = RESULTS_DIR): void {
  const p = paths(dir);
  rmSync(p.entries, { recursive: true, force: true });
  rmSync(p.json, { force: true });
  rmSync(p.summary, { force: true });
}

/** Read the per-pair entries in the order they were requested. */
function readResults(run: BellRun, entryDir: string): BellResult[] {
  const order = run.pairs;
  const files = readdirSync(entryDir).filter((f) => f.startsWith('pair-') && f.endsWith('.json'));
  const results = files.map(
    (f) => JSON.parse(readFileSync(join(entryDir, f), 'utf-8')) as BellResult,
  );
  // A requested pair without any result file (its test never started, e.g.
  // the run was interrupted) is shown as missing rather than dropped. Pairs
  // the run never measured on purpose (setup error, rejected pairs, skip)
  // are explained by the run-level message instead.
  if (!run.setup_error && !run.pair_error && !run.skip_reason) {
    const have = new Set(results.map((r) => r.pair));
    for (const pair of order.filter((p) => !have.has(p))) {
      results.push({
        pair,
        physical_pair: null,
        shots: run.shots,
        fidelity: null,
        expectations: null,
        threshold: Number.NaN,
        pass: false,
        bases: {},
        error: 'missing result: no attempt recorded a result for this pair',
        retry: 0,
      });
    }
  }
  const rank = (pair: string) => {
    const i = order.indexOf(pair);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  return results.sort((a, b) => rank(a.pair) - rank(b.pair) || a.pair.localeCompare(b.pair));
}

/**
 * Markdown summary for GITHUB_STEP_SUMMARY.
 *
 * The pair columns depend on whether the circuits addressed physical qubits
 * directly (`usesPhysicalQubits`: physical mode on a real device). Then the
 * requested pair is measured as is, so there is a single physical column.
 * Otherwise (logical mode, or the `qulacs` simulator in either mode) the
 * requested pair is a logical pair, shown next to the physical pair it was
 * measured on; the simulator has no physical placement (`n/a (simulator)`).
 * Display only: `bell-fidelity.json` is unchanged.
 */
export function renderSummary(run: BellRun, results: BellResult[]): string {
  const logical = !usesPhysicalQubits(run.qubit_mode, run.device);
  const simulator = run.device === SIMULATOR_DEVICE;
  const lines: string[] = [];
  lines.push('## Bell Pair Fidelity Results');
  lines.push('');
  lines.push(
    `**Device**: \`${run.device}\` | **Qubit mode**: ${run.qubit_mode} | **Shots**: ${run.shots} per basis (ZZ, XX, YY)` +
      (run.optimization_level != null ? ` | **Transpiler**: qiskit, optimization_level=${run.optimization_level}` : ''),
  );
  lines.push('');
  lines.push(`**Pair selection**: ${run.pair_selection}`);
  lines.push('');
  const mitigationLabel: Record<string, string> = {
    both: 'both (raw and `pseudo_inverse` from the same jobs; verdict on raw)',
    none: 'none',
    pseudo_inverse: '`pseudo_inverse` (verdict on mitigated)',
  };
  lines.push(`**Readout error mitigation**: ${mitigationLabel[run.mitigation ?? 'none'] ?? run.mitigation}`);
  lines.push('');

  if (run.selected) {
    lines.push(
      `**Auto-selected pair**: \`${run.selected.pair.join('-')}\` ` +
        `(highest calibrated 2Q fidelity: ${run.selected.fidelity.toFixed(4)})`,
    );
    lines.push('');
  }

  if (run.setup_error) {
    lines.push(`> **Failed**: ${run.setup_error}`);
  } else if (run.pair_error) {
    lines.push(`> **Qubit pair check failed**: ${run.pair_error}`);
  } else if (run.skip_reason) {
    lines.push(`> **Skipped**: ${run.skip_reason}`);
  } else if (results.length === 0) {
    lines.push('> No results collected.');
  } else {
    const num = (v: number | null | undefined) => (v == null ? '—' : v.toFixed(4));
    // Pair columns (#146): physical mode on a real device shows the measured
    // pair only; otherwise the requested logical pair and the physical pair
    // it ran on.
    const pairHeader = logical ? '| Logical Pair (requested) | Physical Pair (measured) |' : '| Physical Pair |';
    const pairAlign = logical ? '|:------------------------:|:------------------------:|' : '|:-------------:|';
    // When the bases ran on different physical pairs (logical mode), show
    // each basis's pair instead of a single one.
    const physicalOf = (r: BellResult) => {
      if (simulator) return 'n/a (simulator)';
      if (r.physical_pair) return r.physical_pair;
      const perBasis = (['ZZ', 'XX', 'YY'] as const).map((b) => [b, r.bases[b]?.physical_pair] as const);
      const known = new Set(perBasis.map(([, p]) => p).filter(Boolean));
      return known.size > 1
        ? perBasis.map(([b, p]) => `${b}: ${p ?? 'unknown'}`).join('<br>')
        : 'unknown';
    };
    const pairCells = (r: BellResult) => (logical ? `| ${r.pair} | ${physicalOf(r)} |` : `| ${r.pair} |`);
    const threshold = (r: BellResult) => (Number.isFinite(r.threshold) ? r.threshold : '—');
    const icon = (r: BellResult) => (r.error ? `❌ ${r.error}` : r.pass ? '✅' : '❌');
    // Without mitigation (or for results written before it existed) the
    // table is one row per pair, as before.
    const compare = (run.mitigation ?? 'none') !== 'none';
    if (!compare) {
      lines.push(`${pairHeader} Fidelity F | ⟨ZZ⟩ | ⟨XX⟩ | ⟨YY⟩ | Threshold | Result |`);
      lines.push(`${pairAlign}:----------:|:----:|:----:|:----:|:---------:|:------:|`);
      for (const r of results) {
        const e = r.expectations;
        lines.push(
          `${pairCells(r)} ${num(r.fidelity)} | ` +
            `${num(e?.zz ?? r.bases.ZZ?.expectation)} | ${num(e?.xx ?? r.bases.XX?.expectation)} | ` +
            `${num(e?.yy ?? r.bases.YY?.expectation)} | ${threshold(r)} | ${icon(r)} |`,
        );
      }
    } else {
      // One row per variant, each with its own threshold result. The pair's
      // error (a required variant missing, a job failure, ...) is shown on
      // the first row.
      lines.push(`${pairHeader} Readout Mitigation | Fidelity F | ⟨ZZ⟩ | ⟨XX⟩ | ⟨YY⟩ | Threshold | Result |`);
      lines.push(`${pairAlign}:------------------:|:----------:|:----:|:----:|:----:|:---------:|:------:|`);
      const verdict = run.verdict ?? 'raw';
      for (const r of results) {
        (['raw', 'mitigated'] as const).forEach((name, i) => {
          const v = r[name];
          const isVerdict = name === (r.verdict ?? verdict);
          const label = (name === 'raw' ? 'none (raw)' : 'pseudo_inverse') + (isVerdict ? ' — verdict' : '');
          const own = v?.error
            ? `❌ ${v.error}`
            : v == null
              ? '— (not available)'
              : v.pass
                ? '✅'
                : '❌';
          const result = i === 0 && r.error ? `❌ ${r.error}` : own;
          const e = v?.expectations;
          lines.push(
            `${pairCells(r)} ${label} | ${num(v?.fidelity)} | ` +
              `${num(e?.zz)} | ${num(e?.xx)} | ${num(e?.yy)} | ${threshold(r)} | ${result} |`,
          );
        });
      }
      lines.push('');
      lines.push(
        `A pair fails on the **${verdict === 'raw' ? 'unmitigated (raw)' : 'mitigated'}** result (the \`verdict\` row). ` +
          'Mitigated counts come from the same jobs (`mitigation_info: {"ro_error_mitigation": "pseudo_inverse"}`); ' +
          'the raw counts are the ones oqtopus-engine keeps under `mitigation.details.ro_error_mitigation.raw_counts`.',
      );
    }
    lines.push('');
    lines.push('F = (1 + ⟨XX⟩ − ⟨YY⟩ + ⟨ZZ⟩) / 4 is the fidelity with |Φ+⟩; F > 0.5 means the pair is entangled.');
    lines.push('');
    lines.push('<details><summary>Counts per basis</summary>');
    lines.push('');
    const fmt = (c: unknown) =>
      c != null && typeof c === 'object' && !Array.isArray(c)
        ? Object.entries(c as Record<string, unknown>)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${k}: ${v}`)
            .join(', ')
        : c === undefined
          ? '—'
          : JSON.stringify(c);
    const countsHeader = logical ? '| Logical Pair (requested) |' : '| Physical Pair |';
    const countsAlign = logical ? '|:------------------------:|' : '|:-------------:|';
    if (!compare) {
      lines.push(`${countsHeader} ZZ | XX | YY |`);
      lines.push(`${countsAlign}:--:|:--:|:--:|`);
      for (const r of results) {
        lines.push(
          `| ${r.pair} | ${fmt(r.bases.ZZ?.counts)} | ${fmt(r.bases.XX?.counts)} | ${fmt(r.bases.YY?.counts)} |`,
        );
      }
    } else {
      lines.push(`${countsHeader} Readout Mitigation | ZZ | XX | YY |`);
      lines.push(`${countsAlign}:------------------:|:--:|:--:|:--:|`);
      for (const r of results) {
        for (const name of ['raw', 'mitigated'] as const) {
          const c = r[name]?.counts ?? {};
          lines.push(
            `| ${r.pair} | ${name === 'raw' ? 'none (raw)' : 'pseudo_inverse'} | ` +
              `${fmt(c.ZZ)} | ${fmt(c.XX)} | ${fmt(c.YY)} |`,
          );
        }
      }
    }
    lines.push('');
    lines.push('</details>');
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Merge the run context and per-pair entries into `bell-fidelity.json` and
 * `bell-fidelity-summary.md`; no-op when the Bell spec did not run.
 */
export function aggregateBellResults(dir = RESULTS_DIR): void {
  const p = paths(dir);
  if (!existsSync(p.run)) return;
  const run = JSON.parse(readFileSync(p.run, 'utf-8')) as BellRun;
  const results = readResults(run, p.entries);
  writeFileSync(p.json, `${JSON.stringify({ ...run, results }, null, 2)}\n`);
  writeFileSync(p.summary, renderSummary(run, results));
}

