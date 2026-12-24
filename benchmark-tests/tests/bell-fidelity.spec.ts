/**
 * Layer-2 benchmark: Bell pair fidelity measurement.
 *
 * For each specified qubit pair, prepares a Bell state |Φ+⟩ = (|00⟩+|11⟩)/√2
 * using H → CX and measures it in the ZZ, XX and YY bases (one sampling job
 * per basis). Each basis gives ⟨PP⟩ = P(even) − P(odd), and the fidelity with
 * |Φ+⟩ is F = (1 + ⟨XX⟩ − ⟨YY⟩ + ⟨ZZ⟩) / 4; F > 0.5 means the pair is
 * entangled.
 *
 * Before running any circuit, the test validates that the target device
 * has enough qubits to support the requested physical qubit indices.
 * If the device has insufficient qubits, Bell fidelity tests are skipped
 * (not failed) so CI stays green for incompatible device/pair combos.
 *
 * Environment variables:
 *   BELL_QUBIT_PAIRS  — comma-separated qubit pairs (e.g. "0-1,2-3"), or "auto"
 *                        to pick the single coupling with the highest calibrated
 *                        fidelity in device_info and measure only that pair
 *                        (physical mode only: combined with
 *                        BELL_QUBIT_MODE=logical it fails the run in setup)
 *   BELL_QUBIT_MODE   — "physical" (default) or "logical"
 *                        physical: gates target physical qubits directly (transpiler disabled)
 *                        logical:  transpiler maps logical → physical qubits
 *   BELL_SHOTS        — shots per basis (default: 1000)
 *   BELL_OPTIMIZATION_LEVEL — Qiskit optimization_level for logical mode on
 *                        a real device (0–3, default: 2; ignored on qulacs).
 *                        Logical jobs send it explicitly, with a fixed
 *                        seed_transpiler: an empty transpiler_info takes the
 *                        engine default (level 1), which keeps the trivial
 *                        layout so the physical pair always equals the
 *                        logical pair.
 *   BELL_ENFORCE_THRESHOLD — "false" records whether each pair passes
 *                        `bell_fidelity.min_fidelity` but does not fail the test
 *                        (so low fidelity is not retried). Anything else,
 *                        including unset, fails a pair below the threshold.
 *   BELL_MITIGATION   — readout error mitigation: "both" (default), "none" or
 *                        "pseudo_inverse". "both" submits every basis with
 *                        `ro_error_mitigation: pseudo_inverse` and reads the
 *                        unmitigated counts the engine keeps in the result
 *                        (`mitigation.details.ro_error_mitigation.raw_counts`),
 *                        so one job per basis gives both results. The pair's
 *                        `fidelity` / `expectations` / `pass` are always raw;
 *                        `raw.pass` / `mitigated.pass` judge each variant. The
 *                        test fails on raw (`both`, `none`) or mitigated
 *                        (`pseudo_inverse`), and always when a variant the mode
 *                        needs cannot be computed. Any other value fails the run.
 *   DEVICE_ID         — target device (default: "qulacs")
 *
 * Pair selection:
 *   auto   — BELL_QUBIT_PAIRS=auto (see above).
 *   manual — BELL_QUBIT_PAIRS lists the pairs as `control-target`. Each entry
 *            must be `<int>-<int>` with control ≠ target, otherwise the run
 *            fails. In physical mode on a device whose device_info reports
 *            couplings, every pair must also be a directed coupling
 *            (`2-1` passes only if control=2 → target=1 exists; `1-2` does
 *            not), because `cx control, target` is sent to the hardware as is.
 *            A pair that is not a coupling fails the run and the summary lists
 *            the available pairs. Devices without couplings (e.g. qulacs) and
 *            logical mode skip this coupling check.
 */

import { test, expect, request, type APIRequestContext } from '@playwright/test';
import { loadThresholds } from '../helpers/config';
import { runSamplingJob, fetchTranspileResult, type SubmitParams } from '../helpers/job-runner';
import { resolveDeviceInfo } from '../helpers/device-info';
import {
  AUTO_PAIR,
  autoPairModeError,
  BELL_BASES,
  bellCircuit,
  combineBasisMappings,
  bestCoupling,
  invalidCounts,
  bellTranspilerInfo,
  parseOptimizationLevel,
  usesLogicalTranspiler,
  usesPhysicalQubits,
  checkPairsAgainstCouplings,
  evaluatePair,
  mitigationInfo,
  mitigationRawCounts,
  parseBellMitigation,
  partialVariants,
  verdictVariant,
  BELL_MITIGATIONS,
  directedCouplings,
  extractTopology,
  formatPairs,
  parityExpectation,
  parseManualPairs,
  type BellBasis,
  type VariantCounts,
  type BestCoupling,
  type Topology,
  type QubitPair,
} from '../helpers/bell-fidelity';
import {
  buildPairResult,
  recordBellResult,
  recordBellRun,
  type BellBasisResult,
  type BellResult,
  type QubitMapping,
} from '../helpers/bell-results';

const API_BASE = process.env.USER_API_ENDPOINT ?? process.env.E2E_API_BASE_URL;
const API_TOKEN = process.env.Q_API_TOKEN ?? process.env.E2E_API_TOKEN ?? '';
const DEVICE_ID = process.env.DEVICE_ID ?? 'qulacs';
const SHOTS = Number(process.env.BELL_SHOTS) || 1_000;
const ENFORCE_THRESHOLD = (process.env.BELL_ENFORCE_THRESHOLD ?? '').trim().toLowerCase() !== 'false';
const MITIGATION_RAW = process.env.BELL_MITIGATION;
// An unknown value fails the run in beforeAll; `both` keeps the rest typed.
const MITIGATION = parseBellMitigation(MITIGATION_RAW) ?? 'both';
const MITIGATION_ERROR = parseBellMitigation(MITIGATION_RAW)
  ? ''
  : `BELL_MITIGATION must be one of ${BELL_MITIGATIONS.join(', ')}, got "${MITIGATION_RAW}"`;
const VERDICT = verdictVariant(MITIGATION);
const QUBIT_PAIRS_RAW = process.env.BELL_QUBIT_PAIRS ?? '';
const AUTO = QUBIT_PAIRS_RAW.trim().toLowerCase() === AUTO_PAIR;
// The auto-selected coupling is a physical pair, so it must not be remapped
// by the transpiler.
const QUBIT_MODE = (AUTO ? 'physical' : process.env.BELL_QUBIT_MODE ?? 'physical') as
  | 'physical'
  | 'logical';
const USE_PHYSICAL = usesPhysicalQubits(QUBIT_MODE, DEVICE_ID);
// Manual mode: pairs are listed explicitly rather than auto-selected.
const MANUAL = !AUTO && QUBIT_PAIRS_RAW.trim() !== '';
const MANUAL_PARSE = MANUAL ? parseManualPairs(QUBIT_PAIRS_RAW) : { pairs: [] as QubitPair[] };
const PAIR_SELECTION = AUTO ? 'auto' : `manual (${QUBIT_PAIRS_RAW.trim()})`;
// `auto` is physical-only: combined with BELL_QUBIT_MODE=logical it fails the
// run in setup, before the device is read or any job is sent.
const AUTO_MODE_ERROR = autoPairModeError(QUBIT_PAIRS_RAW, process.env.BELL_QUBIT_MODE);
// Logical mode on a real device transpiles with an explicit optimization
// level (see DEFAULT_LOGICAL_OPTIMIZATION_LEVEL); an invalid value fails the
// run. qulacs keeps the empty transpiler_info in either mode.
const LOGICAL_TRANSPILE = usesLogicalTranspiler(QUBIT_MODE, DEVICE_ID);
const OPT_LEVEL = parseOptimizationLevel(process.env.BELL_OPTIMIZATION_LEVEL);
const LOGICAL_OPT_LEVEL = LOGICAL_TRANSPILE ? OPT_LEVEL.level ?? null : null;

// Shared state: set by beforeAll, checked by each test. A failed test
// restarts the worker and beforeAll runs again, so these are recomputed.
let skipReason = '';
// Why the device could not be inspected (fails the run, not a skip).
let setupError = '';
// Why the manually specified pairs were rejected (fails the run, not a skip).
let pairError = MANUAL_PARSE.error ?? '';
// Directed couplings from device_info, when the manual pair check ran.
let availablePairs: QubitPair[] = [];
// Coupling picked from device_info when BELL_QUBIT_PAIRS=auto.
let selected: BestCoupling | null = null;
// Qubit positions and couplings from device_info, used to draw the qubit map.
let topology: Topology | null = null;

/**
 * Extract the logical→physical mapping of the measured pair from a transpile
 * result. Returns exactly two entries, ordered control then target, so the
 * summary and the qubit map show the pair rather than every mapped qubit.
 * Returns `undefined` when the pair cannot be located.
 */
function extractQubitMapping(
  transpileResult: Record<string, unknown>,
  pair: QubitPair,
): QubitMapping[] | undefined {
  console.log(`[bell] transpile result keys: ${JSON.stringify(Object.keys(transpileResult))}`);
  console.log(`[bell] transpile result: ${JSON.stringify(transpileResult, null, 2).slice(0, 2000)}`);

  const fromLookup = (lookup: Map<number, number>): QubitMapping[] | undefined => {
    const mapped = pair.map((l) => ({ logical: l, physical: lookup.get(l) }));
    return mapped.every((m) => Number.isInteger(m.physical))
      ? (mapped as QubitMapping[])
      : undefined;
  };

  // OQTOPUS returns { virtual_physical_mapping: { qubit_mapping: {...}, bit_mapping: {...} } },
  // so unwrap one level before falling back to a top-level qubit_mapping.
  const vpm = transpileResult.virtual_physical_mapping as
    | { qubit_mapping?: unknown }
    | undefined;
  const qm = transpileResult.qubit_mapping ?? vpm?.qubit_mapping ?? vpm;
  if (qm && typeof qm === 'object') {
    const entries: [unknown, unknown][] = Array.isArray(qm)
      ? qm.map((entry: unknown) => (entry as unknown[]).slice(0, 2) as [unknown, unknown])
      : Object.entries(qm as Record<string, unknown>);
    const lookup = new Map<number, number>();
    for (const [l, p] of entries) {
      if (Number.isInteger(Number(l)) && Number.isInteger(p)) lookup.set(Number(l), p as number);
    }
    const mapping = fromLookup(lookup);
    if (mapping) return mapping;
  }

  // Try: { layout: { initial_layout: [5, 3, ...] } } — index = logical, value = physical
  const layout = transpileResult.layout as Record<string, unknown> | undefined;
  const initialLayout = (layout?.initial_layout ?? transpileResult.initial_layout) as number[] | undefined;
  if (Array.isArray(initialLayout)) {
    const mapping = fromLookup(new Map(initialLayout.map((p, l) => [l, p])));
    if (mapping) return mapping;
  }

  // Try: the transpiled QASM. The source circuit measures control into c[0]
  // and target into c[1], so `c[i] = measure $n` gives the physical qubit of
  // pair[i].
  const transpiledQasm = (transpileResult.transpiled_program ?? transpileResult.transpiled_qasm
    ?? transpileResult.program ?? transpileResult.qasm) as string | undefined;
  if (typeof transpiledQasm === 'string') {
    console.log(`[bell] transpiled circuit:\n${transpiledQasm.slice(0, 1000)}`);
    const physical = measuredPhysicalQubits(transpiledQasm);
    if (physical[0] !== undefined && physical[1] !== undefined) {
      return pair.map((l, i) => ({ logical: l, physical: physical[i] as number }));
    }
  }

  return undefined;
}

/** Physical qubit measured into each classical bit, from `c[i] = measure $n`. */
function measuredPhysicalQubits(qasm: string): (number | undefined)[] {
  const out: (number | undefined)[] = [];
  const pattern = /c\[(\d+)\]\s*=\s*measure\s+\$(\d+)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(qasm)) !== null) {
    out[Number(match[1])] = Number(match[2]);
  }
  return out;
}

/** Build submission params for a Bell fidelity measurement. */
function submitParams(pair: QubitPair, basis: BellBasis): SubmitParams {
  // Physical mode skips the transpiler. Logical mode on a real device names
  // the transpiler, its level and a fixed seed: `{}` would take the engine
  // default (level 1), whose trivial layout maps each logical qubit to the
  // same-numbered physical qubit. qulacs keeps `{}`.
  const transpiler_info = bellTranspilerInfo(QUBIT_MODE, DEVICE_ID, LOGICAL_OPT_LEVEL);

  return {
    name: `bell-fidelity-${pair[0]}-${pair[1]}-${basis.toLowerCase()}`,
    description: `Bell fidelity (${basis} basis) for ${QUBIT_MODE} qubits ${pair[0]}-${pair[1]}`,
    device_id: DEVICE_ID,
    job_type: 'sampling',
    shots: SHOTS,
    transpiler_info,
    mitigation_info: mitigationInfo(MITIGATION),
    simulator_info: {},
  };
}

test.describe('Bell pair fidelity (Layer 2)', () => {
  test.skip(
    !API_BASE,
    'USER_API_ENDPOINT (or E2E_API_BASE_URL) is not set',
  );
  test.skip(
    QUBIT_PAIRS_RAW === '',
    'BELL_QUBIT_PAIRS is not set (e.g. "0-1" or "0-1,2-3")',
  );

  // Extend timeout — job polling can take a while.
  // Each pair runs one job per basis (3 jobs), each polled for up to 300 s.
  test.setTimeout(1_000_000);

  const pairs = MANUAL_PARSE.pairs ?? [];

  // Inspect the device before any Bell fidelity test runs. Failing to read it
  // fails the run; a skip is reserved for a device that was read and cannot
  // run the requested measurement.
  test.beforeAll(async () => {
    console.log(`[bell] Pair selection: ${PAIR_SELECTION}`);
    if (LOGICAL_OPT_LEVEL != null) {
      console.log(`[bell] logical mode: transpiler qiskit, optimization_level=${LOGICAL_OPT_LEVEL}`);
    }
    console.log(`[bell] Readout error mitigation: ${MITIGATION} (verdict on ${VERDICT})`);
    if (pairError) console.error(`[bell] qubit pair check failed: ${pairError}`);
    const ctx = await request.newContext();
    try {
      if (AUTO_MODE_ERROR) throw new Error(AUTO_MODE_ERROR);
      if (LOGICAL_TRANSPILE && OPT_LEVEL.error) throw new Error(OPT_LEVEL.error);
      if (MITIGATION_ERROR) throw new Error(MITIGATION_ERROR);
      await inspectDevice(ctx);
    } catch (e) {
      setupError = e instanceof Error ? e.message : String(e);
      console.error(`[bell] ${setupError}`);
      throw e;
    } finally {
      await ctx.dispose();
      recordBellRun({
        device: DEVICE_ID,
        qubit_mode: QUBIT_MODE,
        pair_selection: PAIR_SELECTION,
        pairs: (selected ? [selected.pair] : pairs).map(([c, t]) => `${c}-${t}`),
        shots: SHOTS,
        optimization_level: LOGICAL_OPT_LEVEL,
        mitigation: MITIGATION,
        verdict: VERDICT,
        selected,
        setup_error: setupError || null,
        pair_error: pairError || null,
        skip_reason: skipReason || null,
        available_pairs: availablePairs,
        topology,
      });
    }
  });

  async function inspectDevice(ctx: APIRequestContext): Promise<void> {
    const res = await ctx.get(`${API_BASE}/devices/${DEVICE_ID}`, {
      headers: { 'q-api-token': API_TOKEN, Authorization: API_TOKEN },
    });
    if (!res.ok()) {
      throw new Error(
        `GET /devices/${DEVICE_ID} returned ${res.status()}: ${(await res.text()).slice(0, 500)}`,
      );
    }

    const body = await res.json();
    // Physical mode skips the transpiler, so the circuit must use gates the
    // device accepts natively — log what the device reports for reference.
    console.log(
      `[bell] device basis_gates=${JSON.stringify(body?.basis_gates ?? null)} ` +
        `instructions=${JSON.stringify(body?.instructions ?? null)}`,
    );

    // device_info selects the pair (auto) and guards untranspiled CX gates
    // (manual physical), so a retrieval or decoding error fails those runs.
    // Otherwise it only feeds the qubit map and is best effort. Absent
    // device_info (null) is not an error: it takes the no-couplings path.
    let deviceInfo: unknown = null;
    try {
      deviceInfo = await resolveDeviceInfo(body?.device_info);
    } catch (e) {
      if (AUTO || (MANUAL && USE_PHYSICAL)) {
        throw new Error(`could not resolve device_info of "${DEVICE_ID}": ${e}`);
      }
      console.warn(`[bell] could not resolve device_info for the qubit map: ${e}`);
    }
    topology = extractTopology(deviceInfo);

    // Manual physical mode: `cx control, target` goes to the hardware as is,
    // so each pair must be a directed coupling of the device.
    if (MANUAL && USE_PHYSICAL) {
      const couplings = directedCouplings(deviceInfo);
      if (couplings.length === 0) {
        console.warn(
          `[bell] device_info of "${DEVICE_ID}" has no couplings — skipping the qubit pair check`,
        );
      } else {
        availablePairs = couplings;
        if (pairError) {
          pairError += ` Available pairs: ${formatPairs(couplings)}`;
        } else {
          pairError = checkPairsAgainstCouplings(pairs, couplings) ?? '';
          if (pairError) {
            console.error(`[bell] qubit pair check failed: ${pairError}`);
          } else {
            console.log(
              `[bell] qubit pair check passed: ${formatPairs(pairs)} are couplings of ${DEVICE_ID}`,
            );
          }
        }
      }
    }

    if (AUTO) {
      selected = bestCoupling(deviceInfo);
      if (!selected) {
        skipReason =
          `device_info of "${DEVICE_ID}" has no coupling with a calibrated fidelity — ` +
          `cannot auto-select a qubit pair`;
        console.warn(`[bell] SKIP: ${skipReason}`);
        return;
      }
      console.log(
        `[bell] auto-selected pair ${selected.pair.join('-')} ` +
          `(calibrated 2Q fidelity ${selected.fidelity})`,
      );
    }

    const requested = (selected ? selected.pair : pairs.flat());
    if (requested.length === 0) return;
    const nQubits = body?.n_qubits ?? body?.qubit_count ?? null;

    // Physical qubits are addressed by the ids in device_info.qubits, which
    // need not be 0..n_qubits-1; fall back to that contiguous range only
    // when the device reports no qubit metadata. Logical qubits index a
    // virtual register, so only its size has to fit within n_qubits.
    if (USE_PHYSICAL) {
      const ids = topology?.qubits.map((q) => q.id) ?? null;
      const known = ids ?? (nQubits != null ? [...Array(nQubits).keys()] : null);
      console.log(
        `[bell] device=${DEVICE_ID} qubit ids=${ids ? 'device_info.qubits' : `0..${nQubits == null ? '?' : nQubits - 1} (n_qubits)`} requested=${[...new Set(requested)].join(',')}`,
      );
      const missing = known ? [...new Set(requested)].filter((q) => !known.includes(q)) : [];
      if (missing.length > 0) {
        skipReason =
          `Qubit ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not a qubit of ` +
          `"${DEVICE_ID}" (${ids ? 'device_info.qubits ids' : `n_qubits=${nQubits}`}: ` +
          `${known!.join(', ')}). Use a device with these qubits or adjust BELL_QUBIT_PAIRS.`;
        console.warn(`[bell] SKIP: ${skipReason}`);
      }
      return;
    }

    const maxIndex = Math.max(...requested);
    console.log(
      `[bell] device=${DEVICE_ID} n_qubits=${nQubits ?? 'unknown'} max_requested_index=${maxIndex}`,
    );
    if (nQubits != null && maxIndex >= nQubits) {
      skipReason =
        `Qubit index ${maxIndex} exceeds device capacity (n_qubits=${nQubits}). ` +
        `The device "${DEVICE_ID}" only has qubits 0..${nQubits - 1}. ` +
        `Use a device with more qubits or adjust BELL_QUBIT_PAIRS.`;
      console.warn(`[bell] SKIP: ${skipReason}`);
    }
  }

  /** Logical→physical mapping of `pair` for one basis job, if available. */
  async function mappingOf(
    ctx: APIRequestContext,
    job: Parameters<typeof fetchTranspileResult>[1],
    pair: QubitPair,
    basis: BellBasis,
  ): Promise<QubitMapping[] | undefined> {
    const transpileResult = await fetchTranspileResult(ctx, job);
    if (!transpileResult) {
      console.log(`[bell] ${basis}: no transpile result available`);
      return undefined;
    }
    // Detect the transpiler removing the entangling gate.
    const stats = transpileResult.stats as { after?: { n_gates_2q?: number } } | undefined;
    if (stats?.after?.n_gates_2q === 0) {
      console.warn(
        `[bell] WARNING: ${basis}: transpiled circuit has 0 two-qubit gates — ` +
          `the result does not measure an entangled pair.`,
      );
    }
    const mapping = extractQubitMapping(transpileResult, pair);
    if (mapping) {
      console.log(
        `[bell] ${basis}: qubit mapping ${mapping.map((m) => `L${m.logical}→P${m.physical}`).join(', ')}`,
      );
    } else {
      console.warn(`[bell] ${basis}: could not extract qubit mapping from transpile result`);
    }
    return mapping;
  }

  async function measure(pair: QubitPair): Promise<void> {
    const label = `${pair[0]}-${pair[1]}`;
    const threshold = loadThresholds().bellFidelity.minFidelity;
    const retry = test.info().retry;
    const bases: Partial<Record<BellBasis, BellBasisResult>> = {};

    // Every attempt (re)writes this pair's result file, so the summary always
    // reflects the last attempt. A placeholder goes first: if the attempt is
    // cut off (test timeout, worker stop) it stays as the pair's result
    // instead of an earlier attempt's measurement — or no row at all.
    // Counts per basis of each variant. With mitigation, the job's counts
    // are mitigated and the raw counts come from its mitigation details.
    const variantCounts: VariantCounts = { raw: {}, mitigated: {} };
    let recorded = false;
    const record = (result: BellResult) => {
      recordBellResult(result);
      recorded = true;
    };
    const failed = (error: string): BellResult => ({
      pair: label,
      physical_pair: USE_PHYSICAL ? label : null,
      shots: SHOTS,
      fidelity: null,
      expectations: null,
      threshold,
      pass: false,
      mitigation: MITIGATION,
      verdict: VERDICT,
      // Whatever the attempt obtained before it stopped; null otherwise.
      ...partialVariants(variantCounts, threshold),
      bases,
      error,
      retry,
    });
    recordBellResult(failed(`attempt ${retry + 1} did not finish (timed out or the worker stopped)`));

    const ctx = await request.newContext();
    try {
      // One sampling job per basis; `BELL_SHOTS` shots each.
      const mappings: Partial<Record<BellBasis, QubitMapping[] | undefined>> = {};
      const errors: string[] = [];
      for (const basis of BELL_BASES) {
        const program = bellCircuit(pair, USE_PHYSICAL, basis);
        console.log(`[bell] submitting ${basis} job for ${QUBIT_MODE} qubits ${label}...`);
        console.log(`[bell] circuit (${basis}):\n${program}`);
        const { result, job, full } = await runSamplingJob(ctx, [program], submitParams(pair, basis));

        const raw = MITIGATION === 'none' ? result.counts : mitigationRawCounts(full);
        const mitigated = MITIGATION === 'none' ? undefined : result.counts;
        if (raw !== undefined) variantCounts.raw[basis] = raw;
        if (mitigated !== undefined) variantCounts.mitigated[basis] = mitigated;

        // `bases` keeps the raw counts as before. Missing or malformed counts
        // are judged per variant after all bases ran (see evaluatePair).
        const rawOk = raw !== undefined && !invalidCounts(raw);
        const expectation = rawOk ? parityExpectation(raw as Record<string, number>) : null;
        bases[basis] = { counts: raw ?? null, expectation, job_id: job.job_id };
        const show = (c: unknown) => (c === undefined ? 'n/a' : JSON.stringify(c));
        console.log(
          `[bell] ${basis}: job=${job.job_id} raw=${show(raw)}` +
            (MITIGATION === 'none' ? '' : ` mitigated=${show(mitigated)}`) +
            ` <${basis}>(raw)=${expectation == null ? 'n/a' : expectation.toFixed(4)}`,
        );
        if (QUBIT_MODE === 'logical') mappings[basis] = await mappingOf(ctx, job, pair, basis);
      }

      // The physical pair is the transpile mapping in logical mode, or the
      // requested pair itself when the circuit ran untranspiled; otherwise it
      // is reported as unknown rather than guessed. In logical mode the three
      // bases must land on the same physical pair: if their known mappings
      // disagree, F would mix different hardware, so the pair fails. On a
      // real device all three mappings are required: a missing one fails the
      // pair too, since the shared pair cannot be confirmed.
      let qubit_mapping: QubitMapping[] | undefined;
      let mismatch = false;
      if (QUBIT_MODE === 'logical') {
        const combined = combineBasisMappings(mappings, { requireAll: LOGICAL_TRANSPILE });
        for (const basis of BELL_BASES) {
          if (bases[basis]) bases[basis]!.physical_pair = combined.perBasis[basis];
        }
        const mappingError = combined.mismatch ?? combined.incomplete;
        if (mappingError) {
          // The bases are not known to share one physical pair, so the raw
          // F describes no single pair: the pair fields are left empty.
          mismatch = true;
          errors.push(mappingError);
          console.error(`[bell] ${mappingError}`);
        } else if (combined.mapping) {
          qubit_mapping = combined.mapping;
        } else {
          console.warn(
            `[bell] physical pair unknown: no usable qubit mapping for ` +
              `${BELL_BASES.filter((b) => !combined.perBasis[b]).join(', ')}`,
          );
        }
      } else if (USE_PHYSICAL) {
        qubit_mapping = pair.map((q) => ({ logical: q, physical: q }));
        console.log(`[bell] physical mode: qubits ${label} target hardware directly`);
      }
      const physical_pair = qubit_mapping
        ? qubit_mapping.map((m) => m.physical).join('-')
        : USE_PHYSICAL
          ? label
          : null;

      // Both variants are scored; the top-level fields are always raw. A
      // variant the mode needs that cannot be computed fails the pair even
      // when the threshold is not enforced.
      const ev = evaluatePair(MITIGATION, variantCounts, threshold);
      errors.unshift(...ev.errors);
      for (const name of ['raw', 'mitigated'] as const) {
        const v = ev[name];
        if (v?.fidelity != null) {
          console.log(
            `[bell] pair=${label} ${name}: <ZZ>=${v.expectations!.zz.toFixed(4)} ` +
              `<XX>=${v.expectations!.xx.toFixed(4)} <YY>=${v.expectations!.yy.toFixed(4)} ` +
              `fidelity=${v.fidelity.toFixed(4)} pass=${v.pass}`,
          );
        } else if (v) {
          console.warn(`[bell] pair=${label} ${name}: not scored (${v.error})`);
        }
      }
      // Pair fields stay raw whenever raw was computed, also when the pair
      // fails for another reason (see buildPairResult).
      const result = buildPairResult({
        pair: label,
        physical_pair,
        shots: SHOTS,
        threshold,
        mitigation: MITIGATION,
        ev,
        errors,
        mismatch,
        bases,
        qubit_mapping,
        retry: test.info().retry,
      });
      // Persist per pair (a retry replaces it); global teardown aggregates.
      record(result);
      if (result.error) {
        throw new Error(`Bell result for ${QUBIT_MODE} qubits ${label}: ${result.error}`);
      }

      // The verdict variant is required by the mode, so it was scored.
      const verdictFidelity = ev[ev.verdict]!.fidelity!;
      const verdictPass = ev[ev.verdict]!.pass!;
      const fmt = (v: number | null | undefined) => (v == null ? 'n/a' : v.toFixed(4));

      // Report.
      const mappingInfo = qubit_mapping
        ? ` mapping=${qubit_mapping.map((m) => `L${m.logical}→P${m.physical}`).join(',')}`
        : '';
      const line = [
        `device=${DEVICE_ID}`,
        `mode=${QUBIT_MODE}`,
        `pair=${label}`,
        `shots=${SHOTS}/basis`,
        `<ZZ>=${fmt(ev.expectations?.zz)}`,
        `<XX>=${fmt(ev.expectations?.xx)}`,
        `<YY>=${fmt(ev.expectations?.yy)}`,
        `fidelity=${fmt(ev.fidelity)}`,
        ...(ev.mitigated ? [`fidelity_mitigated=${fmt(ev.mitigated.fidelity)}`] : []),
        `threshold=${threshold}`,
        `mitigation=${MITIGATION}`,
        `verdict=${ev.verdict}`,
      ].join(' ') + mappingInfo;
      console.log(`[bell] ${line}`);
      await test.info().attach('bell-fidelity', {
        body: line,
        contentType: 'text/plain',
      });

      if (ENFORCE_THRESHOLD) {
        expect(
          verdictFidelity,
          `Bell fidelity (${ev.verdict}) ${verdictFidelity.toFixed(4)} for ${QUBIT_MODE} qubits ${label} is below threshold ${threshold}`,
        ).toBeGreaterThanOrEqual(threshold);
      } else if (!verdictPass) {
        // Report-only: the result keeps `pass: false`, the test does not fail.
        test.info().annotations.push({
          type: 'warning',
          description: `Bell fidelity (${ev.verdict}) ${verdictFidelity.toFixed(4)} is below threshold ${threshold} (BELL_ENFORCE_THRESHOLD=false: not failing)`,
        });
        console.log(`[bell] pair=${label} below threshold ${threshold}; not failing (BELL_ENFORCE_THRESHOLD=false)`);
      }
    } catch (e) {
      // An exception (API error, job failure or timeout, ...) still replaces
      // the result with this attempt's error, keeping any bases measured so far.
      if (!recorded) record(failed(e instanceof Error ? e.message.split('\n')[0] : String(e)));
      throw e;
    } finally {
      await ctx.dispose();
    }
  }

  if (AUTO) {
    test('Bell fidelity for the best-calibrated physical coupling', async () => {
      test.skip(!!skipReason, skipReason);
      await measure(selected!.pair);
    });
  }

  if (MANUAL) {
    test('Bell qubit pair check (manual)', async () => {
      if (pairError) throw new Error(`Qubit pair check failed: ${pairError}`);
      test.skip(!!skipReason, skipReason);
    });
  }

  for (const pair of pairs) {
    test(`Bell fidelity for ${QUBIT_MODE} qubits ${pair[0]}-${pair[1]}`, async () => {
      test.skip(!!pairError, 'qubit pair check failed');
      test.skip(!!skipReason, skipReason);
      await measure(pair);
    });
  }
});
