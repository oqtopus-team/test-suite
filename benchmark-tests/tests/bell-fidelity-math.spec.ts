/**
 * Unit tests for the Bell fidelity math and circuits — no API or device needed,
 * so they run on every benchmark job (unlike the opt-in bell-fidelity.spec.ts).
 *
 * A small state-vector simulator executes the generated OpenQASM and checks
 * that the ZZ / XX / YY circuits give ⟨ZZ⟩ = +1, ⟨XX⟩ = +1, ⟨YY⟩ = −1 and F = 1
 * for |Φ+⟩, F = 0 for |Φ−⟩, and that the native-gate (physical mode) circuits
 * produce the same outcome distributions as the standard-gate ones.
 */

import { test, expect } from '@playwright/test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  aggregateBellResults,
  buildPairResult,
  MAPPING_NOT_CONFIRMED,
  recordBellResult,
  recordBellRun,
  type BellResult,
} from '../helpers/bell-results';
import {
  autoPairModeError,
  BELL_BASES,
  bellCircuit,
  bellTranspilerInfo,
  combineBasisMappings,
  bellStateFidelity,
  DEFAULT_LOGICAL_OPTIMIZATION_LEVEL,
  invalidCounts,
  evaluatePair,
  LOGICAL_SEED_TRANSPILER,
  logicalTranspilerInfo,
  mitigationInfo,
  mitigationRawCounts,
  parityExpectation,
  parseBellMitigation,
  parseOptimizationLevel,
  partialVariants,
  scoreVariant,
  usesLogicalTranspiler,
  verdictVariant,
  type VariantCounts,
  type BellBasis,
  type QubitPair,
} from '../helpers/bell-fidelity';

// ── Minimal state-vector simulator for the gates the circuits use ──

type C = [number, number]; // [re, im]
const mul = (a: C, b: C): C => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const add = (a: C, b: C): C => [a[0] + b[0], a[1] + b[1]];
const expi = (t: number): C => [Math.cos(t), Math.sin(t)];
type M2 = [C, C, C, C]; // row-major 2x2

const R = Math.SQRT1_2;
const GATES: Record<string, (theta?: number) => M2> = {
  h: () => [[R, 0], [R, 0], [R, 0], [-R, 0]],
  x: () => [[0, 0], [1, 0], [1, 0], [0, 0]],
  z: () => [[1, 0], [0, 0], [0, 0], [-1, 0]],
  s: () => [[1, 0], [0, 0], [0, 0], [0, 1]],
  sdg: () => [[1, 0], [0, 0], [0, 0], [0, -1]],
  sx: () => [[0.5, 0.5], [0.5, -0.5], [0.5, -0.5], [0.5, 0.5]],
  rz: (t = 0) => [expi(-t / 2), [0, 0], [0, 0], expi(t / 2)],
};

function angle(expr: string): number {
  const m = expr.trim().match(/^(-)?pi(?:\/(\d+))?$/);
  if (!m) throw new Error(`unsupported angle ${expr}`);
  return (m[1] ? -1 : 1) * Math.PI / (m[2] ? Number(m[2]) : 1);
}

const qubitIndex = (ref: string) => Number(ref.trim().replace(/^\$|^q\[|\]$/g, ''));

/** Execute the circuit and return the outcome probabilities keyed `c[1]c[0]`. */
function simulate(qasm: string): Record<string, number> {
  const ops = qasm
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, '').trim())
    .filter((l) => l && !/^(OPENQASM|include|qubit|bit)\b/.test(l));
  const indices = [...qasm.matchAll(/\$(\d+)|q\[(\d+)\]/g)].map((m) => Number(m[1] ?? m[2]));
  const n = Math.max(...indices) + 1;
  let state: C[] = Array.from({ length: 1 << n }, (_, i) => (i === 0 ? [1, 0] : [0, 0]) as C);
  const measured: number[] = [];

  for (const op of ops) {
    let m: RegExpMatchArray | null;
    if ((m = op.match(/^c\[(\d)\]\s*=\s*measure\s+(\S+);$/))) {
      measured[Number(m[1])] = qubitIndex(m[2]);
    } else if ((m = op.match(/^cx\s+([^,]+),\s*([^;]+);$/))) {
      const [c, t] = [qubitIndex(m[1]), qubitIndex(m[2])];
      state = state.map((_, i) => state[(i >> c) & 1 ? i ^ (1 << t) : i]);
    } else if ((m = op.match(/^(\w+)(?:\(([^)]*)\))?\s+([^;]+);$/))) {
      const gate = GATES[m[1]];
      if (!gate) throw new Error(`unsupported gate ${m[1]}`);
      const [a, b, c, d] = gate(m[2] === undefined ? undefined : angle(m[2]));
      const q = qubitIndex(m[3]);
      const next = state.slice();
      for (let i = 0; i < state.length; i++) {
        if ((i >> q) & 1) continue;
        const j = i | (1 << q);
        next[i] = add(mul(a, state[i]), mul(b, state[j]));
        next[j] = add(mul(c, state[i]), mul(d, state[j]));
      }
      state = next;
    } else {
      throw new Error(`unsupported line: ${op}`);
    }
  }

  const probs: Record<string, number> = { '00': 0, '01': 0, '10': 0, '11': 0 };
  state.forEach(([re, im], i) => {
    const key = `${(i >> measured[1]) & 1}${(i >> measured[0]) & 1}`;
    probs[key] += re * re + im * im;
  });
  return probs;
}

/** Exact counts for `shots` from probabilities (rounded; sums may differ by 1). */
const countsOf = (p: Record<string, number>, shots = 1_000_000) =>
  Object.fromEntries(Object.entries(p).map(([k, v]) => [k, Math.round(v * shots)]));

/** |Φ−⟩ circuit: |Φ+⟩ followed by Z on the control (inserted after the CX). */
function phiMinus(qasm: string, physical: boolean, control: string): string {
  const z = physical ? `rz(pi) ${control};` : `z ${control};`;
  return qasm.replace(/^(cx [^\n]*)$/m, `$1\n${z}`);
}

function expectations(circuitFor: (basis: BellBasis) => string) {
  const e = Object.fromEntries(
    BELL_BASES.map((b) => [b, parityExpectation(countsOf(simulate(circuitFor(b))))]),
  ) as Record<BellBasis, number>;
  return { zz: e.ZZ, xx: e.XX, yy: e.YY };
}

const PAIRS: QubitPair[] = [[0, 1], [2, 1]];

test.describe('Bell fidelity math (unit)', () => {
  for (const physical of [false, true]) {
    for (const pair of PAIRS) {
      const mode = physical ? 'physical' : 'logical';

      test(`ideal |Φ+⟩ gives <ZZ>=+1, <XX>=+1, <YY>=-1, F=1 (${mode}, ${pair.join('-')})`, () => {
        const e = expectations((b) => bellCircuit(pair, physical, b));
        expect(e.zz).toBeCloseTo(1, 5);
        expect(e.xx).toBeCloseTo(1, 5);
        expect(e.yy).toBeCloseTo(-1, 5);
        expect(bellStateFidelity(e)).toBeCloseTo(1, 5);
      });

      test(`|Φ−⟩ gives F=0 (${mode}, ${pair.join('-')})`, () => {
        const control = physical ? `$${pair[0]}` : `q[${pair[0]}]`;
        const e = expectations((b) => phiMinus(bellCircuit(pair, physical, b), physical, control));
        expect(e.zz).toBeCloseTo(1, 5);
        expect(e.xx).toBeCloseTo(-1, 5);
        expect(e.yy).toBeCloseTo(1, 5);
        expect(bellStateFidelity(e)).toBeCloseTo(0, 5);
      });
    }
  }

  for (const basis of BELL_BASES) {
    test(`native-gate ${basis} circuit matches the standard-gate one`, () => {
      const pair: QubitPair = [2, 1];
      const physical = bellCircuit(pair, true, basis);
      const logical = bellCircuit(pair, false, basis);
      // Physical mode skips the transpiler: only rz / sx / cx may appear.
      const gates = [...physical.matchAll(/^(\w+)(?:\([^)]*\))?\s+\$/gm)].map((m) => m[1]);
      expect(gates.length).toBeGreaterThan(0);
      expect(gates.filter((g) => !['rz', 'sx', 'cx'].includes(g))).toEqual([]);
      const p = simulate(physical);
      const l = simulate(logical);
      for (const k of Object.keys(l)) expect(p[k]).toBeCloseTo(l[k], 9);
    });
  }

  test('parity expectation and fidelity from counts', () => {
    expect(parityExpectation({ '00': 480, '01': 20, '10': 20, '11': 480 })).toBeCloseTo(0.92, 9);
    expect(parityExpectation({ '00': 250, '01': 250, '10': 250, '11': 250 })).toBeCloseTo(0, 9);
    expect(parityExpectation({ '01': 600, '10': 400 })).toBeCloseTo(-1, 9);
    // A leading zero may be dropped from a label: "1" is "01" (odd).
    expect(parityExpectation({ '0': 300, '1': 100, '11': 600 })).toBeCloseTo(0.8, 9);
    expect(bellStateFidelity({ zz: 0.92, xx: 0.9, yy: -0.88 })).toBeCloseTo(0.925, 9);
    // A mixed state (no coherence) stays at the separable bound F = 0.5.
    expect(bellStateFidelity({ zz: 1, xx: 0, yy: 0 })).toBeCloseTo(0.5, 9);
    expect(bellStateFidelity({ zz: 0, xx: 0, yy: 0 })).toBeCloseTo(0.25, 9);
  });

  test('logical-mode mappings: all bases agree → one physical pair', () => {
    const m = [{ logical: 2, physical: 1 }, { logical: 3, physical: 2 }];
    const c = combineBasisMappings({ ZZ: m, XX: m, YY: m });
    expect(c.mismatch).toBeUndefined();
    expect(c.mapping).toEqual(m);
    expect(c.perBasis).toEqual({ ZZ: '1-2', XX: '1-2', YY: '1-2' });
  });

  test('logical-mode mappings: bases disagree → mismatch (pair fails)', () => {
    const a = [{ logical: 2, physical: 1 }, { logical: 3, physical: 2 }];
    const b = [{ logical: 2, physical: 4 }, { logical: 3, physical: 5 }];
    const c = combineBasisMappings({ ZZ: a, XX: b, YY: undefined });
    expect(c.mapping).toBeUndefined();
    expect(c.mismatch).toContain('ZZ: 1-2, XX: 4-5, YY: unknown');
    // Same qubits in the opposite control/target order is also a different placement.
    const r = [{ logical: 2, physical: 2 }, { logical: 3, physical: 1 }];
    expect(combineBasisMappings({ ZZ: a, XX: a, YY: r }).mismatch).toBeDefined();
  });

  test('logical-mode mappings: some bases unknown, the rest agree → unknown', () => {
    const m = [{ logical: 0, physical: 0 }, { logical: 1, physical: 3 }];
    const partial = combineBasisMappings({ ZZ: m, XX: undefined, YY: m });
    expect(partial.mismatch).toBeUndefined();
    expect(partial.mapping).toBeUndefined();
    expect(partial.perBasis).toEqual({ ZZ: '0-3', XX: null, YY: '0-3' });
    const none = combineBasisMappings({});
    expect(none.mismatch).toBeUndefined();
    expect(none.mapping).toBeUndefined();
  });

  test('malformed counts are rejected', () => {
    for (const bad of [{ foo: 1000 }, { '00': 1000, '01': -500 }, { '00': 0.5 }, { '000': 1 }, {}, null]) {
      expect(invalidCounts(bad)).not.toBeNull();
      expect(() => parityExpectation(bad as Record<string, number>)).toThrow();
    }
    expect(invalidCounts({ '00': 1, '11': 1 })).toBeNull();
  });

  test('logical mode sends an explicit qiskit optimization level (not the trivial-layout default)', () => {
    expect(DEFAULT_LOGICAL_OPTIMIZATION_LEVEL).toBeGreaterThanOrEqual(2);
    expect(parseOptimizationLevel(undefined)).toEqual({ level: DEFAULT_LOGICAL_OPTIMIZATION_LEVEL });
    expect(parseOptimizationLevel('  ')).toEqual({ level: DEFAULT_LOGICAL_OPTIMIZATION_LEVEL });
    for (const v of ['0', '1', '2', '3', ' 3 ']) {
      expect(parseOptimizationLevel(v)).toEqual({ level: Number(v.trim()) });
    }
    for (const v of ['4', '-1', '1.5', 'high']) {
      expect(parseOptimizationLevel(v).error).toContain('BELL_OPTIMIZATION_LEVEL');
    }
    expect(logicalTranspilerInfo(2)).toEqual({
      transpiler_lib: 'qiskit',
      transpiler_options: { optimization_level: 2, seed_transpiler: LOGICAL_SEED_TRANSPILER },
    });
  });

  test('transpiler_info: explicit qiskit level only for logical mode on a real device', () => {
    // Real device, logical: qiskit with the level and a fixed seed.
    expect(usesLogicalTranspiler('logical', 'anemone')).toBe(true);
    expect(bellTranspilerInfo('logical', 'anemone', 2)).toEqual({
      transpiler_lib: 'qiskit',
      transpiler_options: { optimization_level: 2, seed_transpiler: LOGICAL_SEED_TRANSPILER },
    });
    expect(bellTranspilerInfo('logical', 'anemone', 3)).toEqual(logicalTranspilerInfo(3));
    // Real device, physical: untranspiled, as before.
    expect(usesLogicalTranspiler('physical', 'anemone')).toBe(false);
    expect(bellTranspilerInfo('physical', 'anemone', null)).toEqual({ transpiler_lib: null });
    // qulacs keeps `{}` in either mode, whatever level is configured.
    expect(usesLogicalTranspiler('logical', 'qulacs')).toBe(false);
    expect(bellTranspilerInfo('logical', 'qulacs', null)).toEqual({});
    expect(bellTranspilerInfo('logical', 'qulacs', 2)).toEqual({});
    expect(bellTranspilerInfo('physical', 'qulacs', null)).toEqual({});
  });

  test('logical mode on a real device (requireAll): a missing basis mapping fails the pair', () => {
    const m = [{ logical: 0, physical: 2 }, { logical: 1, physical: 3 }];
    // All three present and equal → mapping, no error.
    const full = combineBasisMappings({ ZZ: m, XX: m, YY: m }, { requireAll: true });
    expect(full.mapping).toEqual(m);
    expect(full.incomplete).toBeUndefined();
    expect(full.mismatch).toBeUndefined();
    // One basis missing → incomplete, naming it; no mapping.
    const partial = combineBasisMappings({ ZZ: m, XX: undefined, YY: m }, { requireAll: true });
    expect(partial.mapping).toBeUndefined();
    expect(partial.mismatch).toBeUndefined();
    expect(partial.incomplete).toContain('no qubit mapping for XX');
    expect(partial.incomplete).toContain('ZZ: 2-3, XX: unknown, YY: 2-3');
    // All missing → incomplete.
    expect(combineBasisMappings({}, { requireAll: true }).incomplete).toContain('ZZ, XX, YY');
    // A disagreement is still reported as a mismatch.
    const other = [{ logical: 0, physical: 5 }, { logical: 1, physical: 6 }];
    const mixed = combineBasisMappings({ ZZ: m, XX: other, YY: undefined }, { requireAll: true });
    expect(mixed.mismatch).toContain('ZZ: 2-3, XX: 5-6, YY: unknown');
    expect(mixed.mapping).toBeUndefined();
    // Without requireAll (qulacs), a partial mapping stays "unknown", not an error.
    expect(combineBasisMappings({ ZZ: m, XX: undefined, YY: m }).incomplete).toBeUndefined();
  });

  test('auto pair selection is physical-only: auto + logical is a setup error', () => {
    // auto + logical → error naming both settings and the manual alternative.
    for (const [pairs, mode] of [['auto', 'logical'], [' AUTO ', ' Logical ']]) {
      const err = autoPairModeError(pairs, mode);
      expect(err).toContain('BELL_QUBIT_PAIRS=auto');
      expect(err).toContain('BELL_QUBIT_MODE=logical');
      expect(err).toContain('manually');
    }
    // auto with the mode unset (or empty) or physical → allowed, as before.
    expect(autoPairModeError('auto', undefined)).toBeNull();
    expect(autoPairModeError('auto', '')).toBeNull();
    expect(autoPairModeError('auto', 'physical')).toBeNull();
    // Manual pairs with logical (or physical) → allowed.
    expect(autoPairModeError('0-1', 'logical')).toBeNull();
    expect(autoPairModeError('0-1,2-3', 'logical')).toBeNull();
    expect(autoPairModeError('0-1', 'physical')).toBeNull();
    // Spec not enabled (pairs unset) → nothing to reject.
    expect(autoPairModeError(undefined, 'logical')).toBeNull();
  });

  test('BELL_MITIGATION: default both, case-insensitive, unknown rejected', () => {
    expect(parseBellMitigation(undefined)).toBe('both');
    expect(parseBellMitigation('  ')).toBe('both');
    expect(parseBellMitigation('NONE')).toBe('none');
    expect(parseBellMitigation('pseudo_inverse')).toBe('pseudo_inverse');
    expect(parseBellMitigation('all')).toBeNull();
    expect(mitigationInfo('none')).toEqual({});
    expect(mitigationInfo('both')).toEqual({ ro_error_mitigation: 'pseudo_inverse' });
    expect(mitigationInfo('pseudo_inverse')).toEqual({ ro_error_mitigation: 'pseudo_inverse' });
    expect(verdictVariant('both')).toBe('raw');
    expect(verdictVariant('none')).toBe('raw');
    expect(verdictVariant('pseudo_inverse')).toBe('mitigated');
  });

  test('raw counts are read from the mitigation details of the result', () => {
    const raw = { '00': 475, '11': 430, '01': 48, '10': 47 };
    const result = {
      sampling: { counts: { '00': 524, '11': 474, '01': 0 } },
      mitigation: { details: { ro_error_mitigation: { method: 'local_readout_mitigation', raw_counts: raw } } },
    };
    expect(mitigationRawCounts(result)).toEqual(raw);
    expect(mitigationRawCounts({ sampling: { counts: { '00': 1 } } })).toBeUndefined();
    expect(mitigationRawCounts({ sampling: {}, mitigation: null })).toBeUndefined();
    expect(mitigationRawCounts(null)).toBeUndefined();
  });

  test('a variant is scored from its counts per basis', () => {
    const v = scoreVariant({ ZZ: { '00': 50, '11': 50 }, XX: { '00': 50, '11': 50 }, YY: { '01': 50, '10': 50 } }, 0.5);
    expect(v.error).toBeUndefined();
    expect(v.expectations).toEqual({ zz: 1, xx: 1, yy: -1 });
    expect(v.fidelity).toBe(1);
    expect(v.pass).toBe(true);

    const missing = scoreVariant({ ZZ: { '00': 1 } }, 0.5);
    expect(missing.fidelity).toBeNull();
    expect(missing.pass).toBeNull();
    expect(missing.error).toBe('no counts for XX, YY');

    const bad = scoreVariant({ ZZ: { '00': 1 }, XX: { '00': -1 }, YY: { '01': 1 } }, 0.5);
    expect(bad.fidelity).toBeNull();
    expect(bad.error).toContain('XX: invalid sampling counts');
  });

  // Raw F = 0.25 (maximally mixed), mitigated F = 1 (ideal |Φ+⟩).
  const MIXED = { '00': 25, '01': 25, '10': 25, '11': 25 };
  const IDEAL = {
    ZZ: { '00': 50, '11': 50 },
    XX: { '00': 50, '11': 50 },
    YY: { '01': 50, '10': 50 },
  };
  const counts = (): VariantCounts => ({
    raw: { ZZ: MIXED, XX: MIXED, YY: MIXED },
    mitigated: { ...IDEAL },
  });

  test('pair fields are always raw; each variant has its own pass', () => {
    for (const mode of ['both', 'pseudo_inverse'] as const) {
      const ev = evaluatePair(mode, counts(), 0.5);
      expect(ev.errors).toEqual([]);
      expect(ev.fidelity).toBe(0.25);
      expect(ev.expectations).toEqual({ zz: 0, xx: 0, yy: 0 });
      expect(ev.pass).toBe(false);
      expect(ev.raw?.pass).toBe(false);
      expect(ev.mitigated?.fidelity).toBe(1);
      expect(ev.mitigated?.pass).toBe(true);
    }
    expect(evaluatePair('both', counts(), 0.5).verdict).toBe('raw');
    expect(evaluatePair('pseudo_inverse', counts(), 0.5).verdict).toBe('mitigated');

    const none = evaluatePair('none', { raw: { ...IDEAL }, mitigated: {} }, 0.5);
    expect(none.errors).toEqual([]);
    expect(none.fidelity).toBe(1);
    expect(none.pass).toBe(true);
    expect(none.mitigated).toBeNull();

    // pseudo_inverse on an engine without mitigation details: raw is null and
    // the pair fields have no value, but the pair does not fail.
    const noRaw = evaluatePair('pseudo_inverse', { raw: {}, mitigated: { ...IDEAL } }, 0.5);
    expect(noRaw.errors).toEqual([]);
    expect(noRaw.raw).toBeNull();
    expect(noRaw.fidelity).toBeNull();
    expect(noRaw.pass).toBe(false);
    expect(noRaw.mitigated?.pass).toBe(true);
  });

  test('both: a variant that cannot be computed is an error, whatever the threshold', () => {
    const noMitigated = counts();
    delete noMitigated.mitigated.XX;
    const a = evaluatePair('both', noMitigated, 0);
    expect(a.errors).toEqual(['mitigated: no counts for XX']);
    expect(a.mitigated?.fidelity).toBeNull();
    expect(a.raw?.pass).toBe(true);

    const a2 = evaluatePair('both', { raw: counts().raw, mitigated: {} }, 0);
    expect(a2.errors).toEqual(['mitigated: no counts for ZZ, XX, YY']);

    const noRaw = evaluatePair('both', { raw: {}, mitigated: { ...IDEAL } }, 0);
    expect(noRaw.errors).toHaveLength(1);
    expect(noRaw.errors[0]).toContain('raw: no counts for ZZ, XX, YY');
    expect(noRaw.errors[0]).toContain('BELL_MITIGATION=none');

    const badMitigated = counts();
    badMitigated.mitigated.YY = { '01': -3 };
    expect(evaluatePair('both', badMitigated, 0).errors[0]).toContain('mitigated: YY: invalid sampling counts');

    // Only the variants the mode needs are checked.
    expect(evaluatePair('none', { raw: counts().raw, mitigated: {} }, 0).errors).toEqual([]);
    expect(evaluatePair('pseudo_inverse', { raw: { ZZ: MIXED }, mitigated: { ...IDEAL } }, 0).errors).toEqual([]);
    expect(evaluatePair('pseudo_inverse', { raw: counts().raw, mitigated: {} }, 0).errors).toEqual([
      'mitigated: no counts for ZZ, XX, YY',
    ]);
  });

  test('an attempt that stops early keeps both keys, null when nothing was obtained', () => {
    expect(partialVariants({ raw: {}, mitigated: {} }, 0.5)).toEqual({ raw: null, mitigated: null });
    const partial = partialVariants({ raw: { ZZ: MIXED }, mitigated: {} }, 0.5);
    expect(Object.keys(partial).sort()).toEqual(['mitigated', 'raw']);
    expect(partial.mitigated).toBeNull();
    expect(partial.raw?.fidelity).toBeNull();
    expect(partial.raw?.pass).toBeNull();
    expect(partial.raw?.counts).toEqual({ ZZ: MIXED });
    expect(partial.raw?.error).toBe('no counts for XX, YY');
  });

  /**
   * Record one evaluated pair into a temporary results directory and return
   * the pair entry of the generated `bell-fidelity.json`.
   */
  function generatedPair(
    vc: VariantCounts,
    { mismatch = false, extraErrors = [] as string[] } = {},
  ): BellResult {
    const dir = mkdtempSync(join(tmpdir(), 'bell-results-'));
    try {
      recordBellRun(
        {
          device: 'mock', qubit_mode: 'logical', pair_selection: 'manual (0-1)', pairs: ['0-1'],
          shots: 100, mitigation: 'both', verdict: 'raw', selected: null, setup_error: null,
          pair_error: null, skip_reason: null, available_pairs: [], topology: null,
        },
        dir,
      );
      const ev = evaluatePair('both', vc, 0.5);
      const errors = [...ev.errors, ...extraErrors];
      recordBellResult(
        buildPairResult({
          pair: '0-1', physical_pair: null, shots: 100, threshold: 0.5, mitigation: 'both',
          ev, errors, mismatch, bases: {}, retry: 0,
        }),
        dir,
      );
      aggregateBellResults(dir);
      const json = JSON.parse(readFileSync(join(dir, 'bell-fidelity.json'), 'utf-8'));
      return json.results[0] as BellResult;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('JSON: pair fields keep a valid raw result when mitigated counts are missing', () => {
    // both, raw F = 1.00 (threshold 0.50), mitigated XX counts missing.
    const r = generatedPair({ raw: { ...IDEAL }, mitigated: { ZZ: IDEAL.ZZ, YY: IDEAL.YY } });
    expect(r.error).toBe('mitigated: no counts for XX');
    expect(r.fidelity).toBe(1);
    expect(r.expectations).toEqual({ zz: 1, xx: 1, yy: -1 });
    expect(r.pass).toBe(true);
    expect(r.raw?.pass).toBe(true);
    expect(r.mitigated?.fidelity).toBeNull();
    expect(r.mitigated?.pass).toBeNull();
    expect(r.mitigated?.error).toBe('no counts for XX');
  });

  test('JSON: a physical mapping mismatch leaves the pair fields empty and pass false', () => {
    const mismatch = 'bases ran on different physical pairs: ZZ: 1-2, XX: 4-5, YY: 1-2';
    const r = generatedPair({ raw: { ...IDEAL }, mitigated: { ...IDEAL } }, { mismatch: true, extraErrors: [mismatch] });
    expect(r.error).toBe(mismatch);
    expect(r.fidelity).toBeNull();
    expect(r.expectations).toBeNull();
    expect(r.pass).toBe(false);
    // Neither variant is scored either; counts are kept.
    for (const name of ['raw', 'mitigated'] as const) {
      expect(r[name]?.fidelity).toBeNull();
      expect(r[name]?.expectations).toBeNull();
      expect(r[name]?.pass).toBeNull();
      expect(r[name]?.error).toBe(MAPPING_NOT_CONFIRMED);
      expect(r[name]?.counts).toEqual(IDEAL);
    }
  });

  test('JSON: a pair without errors has no error key and raw pair fields', () => {
    const r = generatedPair({ raw: { ZZ: MIXED, XX: MIXED, YY: MIXED }, mitigated: { ...IDEAL } });
    expect('error' in r).toBe(false);
    expect(r.fidelity).toBe(0.25);
    expect(r.pass).toBe(false);
    expect(r.mitigated?.pass).toBe(true);
  });
});
