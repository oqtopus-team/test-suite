/**
 * Bell pair fidelity measurement — circuit generation and analysis.
 *
 * Prepares the Bell state |Φ+⟩ = (|00⟩ + |11⟩)/√2 on two qubits and measures
 * it in three bases: ZZ, XX and YY. Each basis gives a parity expectation
 * ⟨PP⟩ = P(even) − P(odd), and the state fidelity with |Φ+⟩ is
 *
 *   F = (1 + ⟨XX⟩ − ⟨YY⟩ + ⟨ZZ⟩) / 4
 *
 * since |Φ+⟩⟨Φ+| = (II + XX − YY + ZZ) / 4. An ideal |Φ+⟩ gives ⟨XX⟩ = +1,
 * ⟨YY⟩ = −1, ⟨ZZ⟩ = +1 and F = 1; |Φ−⟩ gives F = 0. F > 0.5 certifies that
 * the pair is entangled.
 */

// ── Circuit generation ─────────────────────────────────────────────

/** Measurement basis applied to both qubits of the pair. */
export type BellBasis = 'ZZ' | 'XX' | 'YY';

/** The three bases measured per pair, in the order the jobs are submitted. */
export const BELL_BASES: readonly BellBasis[] = ['ZZ', 'XX', 'YY'];

/**
 * H in native gates: `rz(pi/2); sx; rz(pi/2)` equals H up to a global phase.
 * It is the decomposition the device transpiler produces for `rz`/`sx`/`cx`
 * hardware such as A-II.
 */
const nativeH = (q: string): string[] => [`rz(pi/2) ${q};`, `sx ${q};`, `rz(pi/2) ${q};`];

/**
 * Gates that rotate one qubit so that the Z-basis measurement after them
 * measures X (H) or Y (S† then H). In physical mode they are written in native
 * gates; S† is `rz(-pi/2)` up to a global phase.
 */
function basisChange(basis: BellBasis, q: string, physical: boolean): string[] {
  if (basis === 'ZZ') return [];
  if (basis === 'XX') return physical ? nativeH(q) : [`h ${q};`];
  return physical ? [`rz(-pi/2) ${q};`, ...nativeH(q)] : [`sdg ${q};`, `h ${q};`];
}

/**
 * Generate an OpenQASM 3 circuit that prepares |Φ+⟩ on the given qubit pair
 * (H on the control, then CX control → target) and measures both qubits in
 * `basis`: control into c[0], target into c[1].
 *
 * In physical mode the circuit uses OpenQASM 3 hardware-qubit syntax (`$n`)
 * and skips the transpiler, so it is written in native gates only (`rz`,
 * `sx`, `cx`). Otherwise a virtual register sized to `max(q0, q1) + 1` is
 * declared and the transpiler handles the standard gates (`h`, `sdg`).
 */
export function bellCircuit(
  pair: QubitPair,
  physical = false,
  basis: BellBasis = 'ZZ',
): string {
  const [q0, q1] = pair;

  const decls = physical
    ? ['bit[2] c;']
    : [`qubit[${Math.max(q0, q1) + 1}] q;`, 'bit[2] c;'];
  const ref = (q: number) => (physical ? `$${q}` : `q[${q}]`);
  const change = [
    ...basisChange(basis, ref(q0), physical),
    ...basisChange(basis, ref(q1), physical),
  ];

  const lines = [
    'OPENQASM 3;',
    'include "stdgates.inc";',
    ...decls,
    '',
    ...(physical ? nativeH(ref(q0)) : [`h ${ref(q0)};`]),
    `cx ${ref(q0)}, ${ref(q1)};`,
    '',
    // No comments: physical-mode circuits go to the device untranspiled.
    ...(change.length > 0 ? [...change, ''] : []),
    `c[0] = measure ${ref(q0)};`,
    `c[1] = measure ${ref(q1)};`,
    '',
  ];

  return lines.join('\n');
}

// ── Fidelity computation ───────────────────────────────────────────

/** A measured outcome of the two-qubit circuit (leading zeros may be dropped). */
const OUTCOME_RE = /^[01]{1,2}$/;

/**
 * Why `counts` is not a valid two-qubit sampling result, or `null` when it is.
 * Every label must be a 2-bit binary outcome (`00`..`11`; a 1-bit label is
 * read with its leading zero dropped), every count a non-negative integer, and
 * the total positive — so a malformed API result fails the benchmark instead
 * of producing an out-of-range expectation (e.g. from `{foo: 1000}` or
 * negative counts).
 */
export function invalidCounts(counts: unknown): string | null {
  if (counts == null || typeof counts !== 'object' || Array.isArray(counts)) {
    return `expected a counts object, got ${JSON.stringify(counts)}`;
  }
  const entries = Object.entries(counts as Record<string, unknown>);
  if (entries.length === 0) return 'counts is empty';
  const badLabels = entries.filter(([k]) => !OUTCOME_RE.test(k)).map(([k]) => JSON.stringify(k));
  if (badLabels.length > 0) {
    return `outcome labels must be 2-bit binary strings (00, 01, 10, 11), got ${badLabels.join(', ')}`;
  }
  const badCounts = entries
    .filter(([, v]) => !Number.isInteger(v) || (v as number) < 0)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
  if (badCounts.length > 0) {
    return `counts must be non-negative integers, got ${badCounts.join(', ')}`;
  }
  if (entries.reduce((sum, [, v]) => sum + (v as number), 0) === 0) return 'total count is 0';
  return null;
}

/**
 * Parity expectation ⟨PP⟩ = P(even) − P(odd) of a two-qubit measurement:
 * outcomes 00 / 11 count +1 and 01 / 10 count −1, so the bit order does not
 * matter. Throws when the counts are malformed (see `invalidCounts`).
 */
export function parityExpectation(counts: Record<string, number>): number {
  const invalid = invalidCounts(counts);
  if (invalid) throw new Error(`parityExpectation: invalid sampling counts: ${invalid}`);

  let total = 0;
  let even = 0;
  for (const [bitstring, count] of Object.entries(counts)) {
    total += count;
    const bits = bitstring.padStart(2, '0');
    if (bits[0] === bits[1]) even += count;
  }
  return (2 * even - total) / total;
}

// ── Readout error mitigation ───────────────────────────────────────

/**
 * Which results to collect per pair (`BELL_MITIGATION`):
 *   both           — submit with `ro_error_mitigation: pseudo_inverse` and read
 *                    the unmitigated counts the engine keeps under
 *                    `mitigation.details.ro_error_mitigation.raw_counts`, so one
 *                    job per basis gives both variants. The verdict uses raw.
 *   none           — no mitigation (raw only).
 *   pseudo_inverse — mitigated; raw is added when the engine returns it. The
 *                    verdict uses mitigated.
 */
export type BellMitigation = 'both' | 'none' | 'pseudo_inverse';
export const BELL_MITIGATIONS: readonly BellMitigation[] = ['both', 'none', 'pseudo_inverse'];

/** Result variant of a pair: unmitigated or readout-error mitigated counts. */
export type BellVariantName = 'raw' | 'mitigated';

/**
 * Parse `BELL_MITIGATION` (case-insensitive; unset or empty → `both`).
 * Returns `null` for an unknown value.
 */
export function parseBellMitigation(value: string | undefined): BellMitigation | null {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '') return 'both';
  return (BELL_MITIGATIONS as readonly string[]).includes(v) ? (v as BellMitigation) : null;
}

/** `mitigation_info` to submit for a mode. */
export function mitigationInfo(mode: BellMitigation): Record<string, unknown> {
  return mode === 'none' ? {} : { ro_error_mitigation: 'pseudo_inverse' };
}

/** Variant whose `pass` decides whether the test fails (top-level fields are always raw). */
export function verdictVariant(mode: BellMitigation): BellVariantName {
  return mode === 'pseudo_inverse' ? 'mitigated' : 'raw';
}

/**
 * Unmitigated counts kept by oqtopus-engine for a readout-mitigated sampling
 * job (`mitigation.details.ro_error_mitigation.raw_counts` of the result
 * JSON), or `undefined` when the result has none (no mitigation, or an engine
 * or Mitigator that does not expose the details).
 */
export function mitigationRawCounts(result: unknown): unknown {
  const rec = (v: unknown): Record<string, unknown> | undefined =>
    v != null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  const rem = rec(rec(rec(rec(result)?.mitigation)?.details)?.ro_error_mitigation);
  return rem?.raw_counts ?? undefined;
}

/** Parity expectations of the three measured bases. */
export interface BellExpectations {
  zz: number;
  xx: number;
  yy: number;
}

/** Fidelity with |Φ+⟩: F = (1 + ⟨XX⟩ − ⟨YY⟩ + ⟨ZZ⟩) / 4. */
export function bellStateFidelity({ zz, xx, yy }: BellExpectations): number {
  return (1 + xx - yy + zz) / 4;
}

/**
 * Expectations, fidelity and threshold verdict of one result variant (raw or
 * mitigated) of a pair, from its counts per basis. `error` says why they could
 * not be computed (a basis without counts, or malformed counts); then
 * `fidelity`, `expectations` and `pass` are `null`.
 */
export interface BellVariant {
  fidelity: number | null;
  expectations: BellExpectations | null;
  /** `fidelity >= threshold`; `null` when not computed. */
  pass: boolean | null;
  counts: Partial<Record<BellBasis, unknown>>;
  error?: string;
}

/** Counts per basis of each variant, as collected from the jobs. */
export type VariantCounts = Record<BellVariantName, Partial<Record<BellBasis, unknown>>>;

/** Score one variant from its counts per basis (see `BellVariant`). */
export function scoreVariant(counts: Partial<Record<BellBasis, unknown>>, threshold: number): BellVariant {
  const missing = BELL_BASES.filter((b) => counts[b] === undefined);
  if (missing.length > 0) {
    return { fidelity: null, expectations: null, pass: null, counts, error: `no counts for ${missing.join(', ')}` };
  }
  const invalid = BELL_BASES.map((b) => [b, invalidCounts(counts[b])] as const)
    .filter(([, why]) => why)
    .map(([b, why]) => `${b}: invalid sampling counts: ${why}`);
  if (invalid.length > 0) {
    return { fidelity: null, expectations: null, pass: null, counts, error: invalid.join('; ') };
  }
  const exp = (b: BellBasis) => parityExpectation(counts[b] as Record<string, number>);
  const expectations = { zz: exp('ZZ'), xx: exp('XX'), yy: exp('YY') };
  const fidelity = bellStateFidelity(expectations);
  return { fidelity, expectations, pass: fidelity >= threshold, counts };
}

/**
 * Variants a mode must produce; a missing or malformed one fails the pair,
 * whether or not the threshold is enforced.
 */
export function requiredVariants(mode: BellMitigation): BellVariantName[] {
  if (mode === 'both') return ['raw', 'mitigated'];
  return mode === 'none' ? ['raw'] : ['mitigated'];
}

/**
 * Both variants as far as they were obtained: a variant without any counts is
 * `null`, otherwise it is scored (and carries an `error` when incomplete).
 * Used when an attempt stops early (job failure, timeout).
 */
export function partialVariants(
  counts: VariantCounts,
  threshold: number,
): Record<BellVariantName, BellVariant | null> {
  const one = (name: BellVariantName) =>
    Object.keys(counts[name]).length === 0 ? null : scoreVariant(counts[name], threshold);
  return { raw: one('raw'), mitigated: one('mitigated') };
}

/** Evaluation of one pair whose jobs all finished (see `evaluatePair`). */
export interface PairEvaluation {
  /** Always the raw result (`null` when raw is not available). */
  fidelity: number | null;
  expectations: BellExpectations | null;
  /** Raw `fidelity >= threshold`; `false` when raw is not available. */
  pass: boolean;
  raw: BellVariant | null;
  mitigated: BellVariant | null;
  /** Variant whose `pass` decides whether the test fails (when enforced). */
  verdict: BellVariantName;
  /** Why a required variant could not be computed; non-empty fails the pair. */
  errors: string[];
}

/**
 * Score both variants of a pair. The top-level `fidelity` / `expectations` /
 * `pass` are always raw; each variant has its own `pass`. Variants the mode
 * does not require are `null` when they have no counts (`mitigated` with
 * `none`, `raw` with `pseudo_inverse` on an engine without mitigation
 * details). A required variant that cannot be computed is reported in
 * `errors`, independently of the threshold.
 */
export function evaluatePair(
  mode: BellMitigation,
  counts: VariantCounts,
  threshold: number,
): PairEvaluation {
  const required = requiredVariants(mode);
  const variant = (name: BellVariantName): BellVariant | null =>
    !required.includes(name) && Object.keys(counts[name]).length === 0
      ? null
      : scoreVariant(counts[name], threshold);
  const raw = variant('raw');
  const mitigated = variant('mitigated');
  const variants = { raw, mitigated };
  const errors: string[] = [];
  for (const name of required) {
    const error = variants[name]?.error;
    if (!error) continue;
    const hint =
      name === 'raw' && mode !== 'none'
        ? ' (raw counts come from mitigation.details.ro_error_mitigation.raw_counts; ' +
          'use BELL_MITIGATION=none if the engine does not expose them)'
        : '';
    errors.push(`${name}: ${error}${hint}`);
  }
  return {
    fidelity: raw?.fidelity ?? null,
    expectations: raw?.expectations ?? null,
    pass: raw?.pass ?? false,
    raw,
    mitigated,
    verdict: verdictVariant(mode),
    errors,
  };
}

// ── Mapping consistency across bases (logical mode) ─────────────────

/** Logical → physical placement of one qubit of the pair. */
export interface PairMapping {
  logical: number;
  physical: number;
}

/**
 * Outcome of combining the transpiled placement of the three basis jobs.
 * - `mapping`: all bases report the same physical pair.
 * - `mismatch`: at least two bases report different physical pairs, so the
 *   three expectations were measured on different hardware and F describes
 *   no single pair — the caller fails the pair with this reason.
 * - `incomplete` (only with `requireAll`): some bases have no usable mapping,
 *   so it cannot be shown that all three measured the same pair — the caller
 *   fails the pair with this reason.
 * - none of these: some bases have no usable mapping and the known ones
 *   agree; the physical pair is unknown but not contradictory.
 * `perBasis` gives each basis's physical pair (`control-target`) or `null`.
 */
export interface CombinedMapping {
  mapping?: PairMapping[];
  mismatch?: string;
  incomplete?: string;
  perBasis: Record<BellBasis, string | null>;
}

/**
 * Combine the per-basis mappings. With `requireAll` (logical mode on a real
 * device, where the transpiler picks the placement of each basis job), a
 * basis without a mapping is an error rather than an unknown pair: F is only
 * meaningful once all three bases are known to share one physical pair.
 */
export function combineBasisMappings(
  mappings: Partial<Record<BellBasis, PairMapping[] | undefined>>,
  { requireAll = false }: { requireAll?: boolean } = {},
): CombinedMapping {
  const perBasis = Object.fromEntries(
    BELL_BASES.map((b) => [b, mappings[b] ? mappings[b]!.map((m) => m.physical).join('-') : null]),
  ) as Record<BellBasis, string | null>;
  const known = BELL_BASES.map((b) => perBasis[b]).filter((k): k is string => k !== null);
  if (new Set(known).size > 1) {
    return {
      perBasis,
      mismatch:
        'qubit mapping differs between bases ' +
        `(${BELL_BASES.map((b) => `${b}: ${perBasis[b] ?? 'unknown'}`).join(', ')}) — ` +
        'the bases did not measure the same physical pair, so F is not computed',
    };
  }
  if (known.length === BELL_BASES.length) return { perBasis, mapping: mappings.ZZ };
  if (requireAll) {
    const missing = BELL_BASES.filter((b) => perBasis[b] === null);
    return {
      perBasis,
      incomplete:
        `no qubit mapping for ${missing.join(', ')} ` +
        `(${BELL_BASES.map((b) => `${b}: ${perBasis[b] ?? 'unknown'}`).join(', ')}) — ` +
        'cannot confirm that the bases measured the same physical pair, so F is not computed',
    };
  }
  return { perBasis };
}

// ── Transpiler settings (logical mode) ─────────────────────────────

/**
 * Default Qiskit `optimization_level` for logical-mode jobs on a real device.
 *
 * A job submitted with an empty `transpiler_info` gets the engine default
 * (`qiskit`, `optimization_level: 1`). At level 1 Qiskit keeps the trivial
 * layout (logical qubit n → physical qubit n) whenever it already satisfies
 * the coupling map, so a Bell pair such as `0-1` always ran on physical `0-1`
 * no matter how poor that coupling was — logical and physical pairs were
 * always the same. Levels 2 and 3 run VF2Layout, which scores the candidate
 * placements it finds by their estimated error (from the calibration data)
 * and takes the best one. It can fall back to other layout passes under some
 * conditions, and when the trivial layout scores best the physical pair is
 * still the same as the logical pair — so the pair is no longer *always* the
 * same, but it is not guaranteed to differ either.
 */
export const DEFAULT_LOGICAL_OPTIMIZATION_LEVEL = 2;

/**
 * Fixed Qiskit `seed_transpiler` for logical-mode jobs. The three basis jobs
 * are transpiled separately; the engine passes `transpiler_options` through
 * tranqu to `qiskit.transpile(**options)`, so a fixed seed keeps the
 * stochastic layout/routing passes from choosing different placements for
 * circuits that differ only in their final single-qubit rotations.
 */
export const LOGICAL_SEED_TRANSPILER = 1234;

/**
 * Parse `BELL_OPTIMIZATION_LEVEL`: an integer 0–3, or empty/unset for
 * `DEFAULT_LOGICAL_OPTIMIZATION_LEVEL`. Returns the level, or the reason the
 * value is rejected.
 */
export function parseOptimizationLevel(
  value: string | undefined,
): { level: number; error?: undefined } | { level?: undefined; error: string } {
  const v = (value ?? '').trim();
  if (v === '') return { level: DEFAULT_LOGICAL_OPTIMIZATION_LEVEL };
  if (!/^[0-3]$/.test(v)) {
    return { error: `BELL_OPTIMIZATION_LEVEL must be 0, 1, 2 or 3, got ${JSON.stringify(value)}` };
  }
  return { level: Number(v) };
}

/** Device id of the simulator, which has no physical qubit placement. */
export const SIMULATOR_DEVICE = 'qulacs';

/**
 * Whether the circuits address physical qubits directly (`$n`, no
 * transpiler): physical mode on a real device only. On the `qulacs`
 * simulator physical mode still uses a virtual register (as in logical mode).
 */
export function usesPhysicalQubits(qubitMode: string, deviceId: string): boolean {
  return qubitMode === 'physical' && deviceId !== SIMULATOR_DEVICE;
}

/**
 * Whether jobs are transpiled with an explicit Qiskit level: logical mode on
 * a real device only. The `qulacs` simulator keeps the empty
 * `transpiler_info` it always had, in either mode.
 */
export function usesLogicalTranspiler(qubitMode: string, deviceId: string): boolean {
  return qubitMode === 'logical' && deviceId !== SIMULATOR_DEVICE;
}

/**
 * `transpiler_info` for a logical-mode job on a real device: Qiskit with an
 * explicit `optimization_level` and a fixed `seed_transpiler`, instead of
 * `{}` (which silently takes the engine default and, at level 1, the trivial
 * layout — see `DEFAULT_LOGICAL_OPTIMIZATION_LEVEL`).
 */
export function logicalTranspilerInfo(level: number): {
  transpiler_lib: 'qiskit';
  transpiler_options: { optimization_level: number; seed_transpiler: number };
} {
  return {
    transpiler_lib: 'qiskit',
    transpiler_options: { optimization_level: level, seed_transpiler: LOGICAL_SEED_TRANSPILER },
  };
}

/**
 * `transpiler_info` of a Bell job:
 * - physical mode on a real device: `{ transpiler_lib: null }` (untranspiled);
 * - logical mode on a real device: `logicalTranspilerInfo(level)`;
 * - `qulacs` (either mode), or no valid level: `{}` (engine default).
 */
export function bellTranspilerInfo(
  qubitMode: string,
  deviceId: string,
  level: number | null,
): Record<string, unknown> {
  if (usesPhysicalQubits(qubitMode, deviceId)) return { transpiler_lib: null };
  if (usesLogicalTranspiler(qubitMode, deviceId) && level != null) {
    return logicalTranspilerInfo(level);
  }
  return {};
}

// ── Configuration parsing ──────────────────────────────────────────

export type QubitPair = [number, number];

/**
 * Parse a comma-separated list of qubit pairs from an environment variable.
 *
 * Format: "0-1" or "0-1,2-3,4-5"
 * Each pair specifies two qubit numbers separated by a hyphen.
 */
export function parseQubitPairs(value: string): QubitPair[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      const parts = s.split('-').map(Number);
      if (
        parts.length !== 2 ||
        !Number.isInteger(parts[0]) ||
        !Number.isInteger(parts[1])
      ) {
        throw new Error(
          `Invalid qubit pair "${s}": expected format "q0-q1" (e.g. "0-1")`,
        );
      }
      return parts as QubitPair;
    });
}

/** Value of `BELL_QUBIT_PAIRS` that selects the best-calibrated coupling. */
export const AUTO_PAIR = 'auto';

/**
 * Reject `BELL_QUBIT_PAIRS=auto` combined with `BELL_QUBIT_MODE=logical`.
 * `auto` picks a physical coupling from `device_info` and always measures it
 * in physical mode, so a logical-mode request would silently run as physical.
 * Returns the error message, or `null` when the combination is allowed
 * (`auto` with the mode unset or `physical`, or any manual pairs).
 */
export function autoPairModeError(
  qubitPairs: string | undefined,
  qubitMode: string | undefined,
): string | null {
  const auto = (qubitPairs ?? '').trim().toLowerCase() === AUTO_PAIR;
  const logical = (qubitMode ?? '').trim().toLowerCase() === 'logical';
  if (!auto || !logical) return null;
  return (
    'BELL_QUBIT_PAIRS=auto is for physical mode only and cannot be combined with ' +
    'BELL_QUBIT_MODE=logical. To measure in logical mode, specify the pairs manually ' +
    '(e.g. BELL_QUBIT_PAIRS=0-1).'
  );
}

/** A coupling chosen from `device_info.couplings`. */
export interface BestCoupling {
  pair: QubitPair;
  /** Calibrated two-qubit gate fidelity reported in `device_info`. */
  fidelity: number;
}

/**
 * Pick the coupling with the highest calibrated fidelity from
 * `device_info.couplings` (an array, as the User-API returns, or a keyed
 * object). Each entry is `{ control, target, fidelity }`.
 *
 * Entries without a finite `fidelity` in [0, 1] or without integer
 * `control` / `target` are ignored. Ties keep the first entry. Returns `null`
 * when no usable coupling exists.
 */
export function bestCoupling(deviceInfo: unknown): BestCoupling | null {
  if (deviceInfo == null || typeof deviceInfo !== 'object') return null;
  const couplings = (deviceInfo as { couplings?: unknown }).couplings;
  if (couplings == null || typeof couplings !== 'object') return null;

  let best: BestCoupling | null = null;
  for (const entry of Object.values(couplings)) {
    if (entry == null || typeof entry !== 'object') continue;
    const { control, target, fidelity } = entry as Record<string, unknown>;
    if (!Number.isInteger(control) || !Number.isInteger(target)) continue;
    if (typeof fidelity !== 'number' || !Number.isFinite(fidelity)) continue;
    if (fidelity < 0 || fidelity > 1) continue;
    if (best === null || fidelity > best.fidelity) {
      best = { pair: [control as number, target as number], fidelity };
    }
  }
  return best;
}

// ── Manual pair validation ─────────────────────────────────────────

const MANUAL_PAIR_RE = /^\d+-\d+$/;

/** Format a pair list as `` `0-1`, `2-3` `` for messages and summaries. */
export function formatPairs(pairs: QubitPair[]): string {
  return pairs.map(([c, t]) => `\`${c}-${t}\``).join(', ');
}

/**
 * Strictly parse a manually specified `BELL_QUBIT_PAIRS` value
 * (`control-target`, comma-separated). Returns the pairs, or the reason the
 * value is rejected: empty, malformed entries, or control equal to target.
 */
export function parseManualPairs(
  value: string,
): { pairs: QubitPair[]; error?: undefined } | { pairs?: undefined; error: string } {
  if (value.trim() === '') {
    return { error: 'BELL_QUBIT_PAIRS is empty. Set `control-target` qubit numbers, e.g. `0-1` or `0-1,2-3`.' };
  }
  const tokens = value.split(',').map((s) => s.trim());
  const bad = tokens.filter((s) => !MANUAL_PAIR_RE.test(s));
  if (bad.length > 0) {
    return {
      error:
        `BELL_QUBIT_PAIRS has invalid entries: ${bad.map((s) => `\`${s}\``).join(', ')}. ` +
        'Use `control-target` with qubit numbers, comma-separated, e.g. `0-1,2-3`.',
    };
  }
  const pairs = tokens.map((s) => s.split('-').map(Number) as QubitPair);
  const same = pairs.filter(([c, t]) => c === t);
  if (same.length > 0) {
    return { error: `control and target must differ: ${formatPairs(same)}.` };
  }
  return { pairs };
}

/**
 * Directed `control → target` couplings in `device_info.couplings` (an array
 * or a keyed object). Entries without integer `control` / `target` are
 * skipped; the calibrated fidelity is not required here.
 */
export function directedCouplings(deviceInfo: unknown): QubitPair[] {
  if (deviceInfo == null || typeof deviceInfo !== 'object') return [];
  const couplings = (deviceInfo as { couplings?: unknown }).couplings;
  if (couplings == null || typeof couplings !== 'object') return [];
  const out: QubitPair[] = [];
  for (const entry of Object.values(couplings)) {
    if (entry == null || typeof entry !== 'object') continue;
    const { control, target } = entry as Record<string, unknown>;
    if (Number.isInteger(control) && Number.isInteger(target)) {
      out.push([control as number, target as number]);
    }
  }
  return out;
}

/**
 * Check manually specified pairs against the device's directed couplings.
 * Physical mode sends `cx control, target` to the hardware as is, so `2-1`
 * passes only when a coupling with control 2 and target 1 exists — `1-2`
 * does not. Returns `null` when every pair is a coupling, or the reason
 * (including the list of valid pairs) otherwise. Callers skip the check when
 * the device reports no couplings at all.
 */
export function checkPairsAgainstCouplings(
  pairs: QubitPair[],
  couplings: QubitPair[],
): string | null {
  const known = new Set(couplings.map(([c, t]) => `${c}-${t}`));
  const missing = pairs.filter(([c, t]) => !known.has(`${c}-${t}`));
  if (missing.length === 0) return null;
  return (
    `${formatPairs(missing)} ${missing.length === 1 ? 'is' : 'are'} not in device_info.couplings ` +
    '(couplings are directed: `control-target`). ' +
    `Available pairs: ${formatPairs(couplings)}`
  );
}

// ── Device topology (for the qubit map) ────────────────────────────

/** A qubit and its on-chip position, as reported in `device_info.qubits`. */
export interface TopologyQubit {
  id: number;
  physical_id?: number;
  x?: number;
  y?: number;
}

/** Qubits and couplings of a device, reduced to what the qubit map draws. */
export interface Topology {
  qubits: TopologyQubit[];
  couplings: QubitPair[];
}

const isInt = (v: unknown): v is number => Number.isInteger(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Extract qubit ids, positions (`position: { x, y }`) and coupling edges from
 * `device_info`. Malformed entries are skipped rather than thrown on, because
 * the map is informational. Returns `null` when there are no qubits.
 */
export function extractTopology(deviceInfo: unknown): Topology | null {
  if (deviceInfo == null || typeof deviceInfo !== 'object') return null;
  const { qubits, couplings } = deviceInfo as { qubits?: unknown; couplings?: unknown };

  const outQubits: TopologyQubit[] = [];
  if (qubits != null && typeof qubits === 'object') {
    for (const entry of Object.values(qubits)) {
      if (entry == null || typeof entry !== 'object') continue;
      const { id, physical_id, position } = entry as Record<string, unknown>;
      if (!isInt(id)) continue;
      const q: TopologyQubit = { id };
      if (isInt(physical_id)) q.physical_id = physical_id;
      if (position != null && typeof position === 'object') {
        const { x, y } = position as Record<string, unknown>;
        if (isNum(x) && isNum(y)) {
          q.x = x;
          q.y = y;
        }
      }
      outQubits.push(q);
    }
  }
  if (outQubits.length === 0) return null;

  const outCouplings: QubitPair[] = [];
  if (couplings != null && typeof couplings === 'object') {
    for (const entry of Object.values(couplings)) {
      if (entry == null || typeof entry !== 'object') continue;
      const { control, target } = entry as Record<string, unknown>;
      if (isInt(control) && isInt(target)) outCouplings.push([control, target]);
    }
  }
  return { qubits: outQubits, couplings: outCouplings };
}
