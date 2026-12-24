/**
 * Runs the Bell fidelity spec end to end against a mock User-API that serves
 * the A-II measurement of physical pair 2-4 from 2026-12-15
 * (`fixtures/a2-bell-2-4.json`), and checks the generated
 * `bell-fidelity.json` for every `BELL_MITIGATION` mode. No device or
 * credentials are needed.
 *
 * The fixture's mitigated counts are what A-II returned. A-II's engine did
 * not return raw counts (oqtopus-engine #139 not deployed), so the raw counts
 * are synthesized from the mitigated distribution and the readout confusion
 * matrices of qubits 2 and 4; the first test re-derives them to keep the
 * fixture honest.
 *
 * The spec runs in a child Playwright process (`mock/playwright.bell-mock.config.ts`)
 * with `BELL_RESULTS_DIR` pointing at a temporary directory, so it never
 * touches `results/` of the surrounding run.
 */

import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BELL_BASES, bellStateFidelity, parityExpectation, type BellBasis } from '../helpers/bell-fidelity';
import {
  aggregateBellResults,
  MAPPING_NOT_CONFIRMED,
  type BellResult,
  type BellRun,
} from '../helpers/bell-results';
import { startMockUserApi, type BellFixture } from '../helpers/mock-user-api';

const FIXTURE = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'a2-bell-2-4.json'), 'utf-8'),
) as BellFixture;
const ROOT = join(__dirname, '..');

/** F of one set of counts per basis. */
function fidelityOf(key: 'raw_counts' | 'mitigated_counts'): number {
  const e = (b: 'ZZ' | 'XX' | 'YY') => parityExpectation(FIXTURE.bases[b][key]);
  return bellStateFidelity({ zz: e('ZZ'), xx: e('XX'), yy: e('YY') });
}
const RAW_F = fidelityOf('raw_counts');
const MITIGATED_F = fidelityOf('mitigated_counts');

interface MockRun {
  exitCode: number | null;
  output: string;
  submitted: { name: string; mitigation_info: unknown }[];
  json: BellRun & { results: BellResult[] };
  summary: string;
}

/** Run the Bell spec for pair 2-4 against the mock and return its JSON. */
async function runSpec(
  mitigation: string,
  {
    exposeRawCounts = true,
    enforce = 'false',
    qubitPairs = FIXTURE.pair.join('-'),
    qubitMode = 'physical',
    transpileMappings = {} as Partial<Record<BellBasis, [number, number] | null>>,
  } = {},
): Promise<MockRun> {
  const api = await startMockUserApi(FIXTURE, { exposeRawCounts, transpileMappings });
  const dir = mkdtempSync(join(tmpdir(), 'bell-mock-'));
  try {
    const { exitCode, output } = await new Promise<{ exitCode: number | null; output: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', join(__dirname, 'mock', 'playwright.bell-mock.config.ts')],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            CI: '',
            RUN_BELL_FIDELITY: 'true',
            USER_API_ENDPOINT: api.url,
            Q_API_TOKEN: 'mock-token',
            DEVICE_ID: FIXTURE.device_id,
            BELL_QUBIT_PAIRS: qubitPairs,
            BELL_QUBIT_MODE: qubitMode,
            BELL_SHOTS: String(FIXTURE.shots),
            BELL_MITIGATION: mitigation,
            BELL_ENFORCE_THRESHOLD: enforce,
            BELL_RESULTS_DIR: dir,
          },
        },
      );
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ exitCode: code, output: out }));
    });
    aggregateBellResults(dir);
    const json = JSON.parse(readFileSync(join(dir, 'bell-fidelity.json'), 'utf-8'));
    const summary = readFileSync(join(dir, 'bell-fidelity-summary.md'), 'utf-8');
    return { exitCode, output, submitted: [...api.submitted], json, summary };
  } finally {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test.describe('Bell fidelity with the A-II fixture (mock API)', () => {
  // Each case starts a Playwright child process.
  test.setTimeout(120_000);

  test('fixture: raw counts follow from the mitigated counts and the readout errors', () => {
    // Confusion matrix of one qubit: column = prepared, row = measured.
    const matrix = (q: number) => {
      const { prob_meas1_prep0: e10, prob_meas0_prep1: e01 } = FIXTURE.readout_errors[String(q)];
      return [[1 - e10, e01], [e10, 1 - e01]];
    };
    const [control, target] = FIXTURE.pair;
    const [ac, at] = [matrix(control), matrix(target)];
    const labels = ['00', '01', '10', '11']; // c[1]c[0]: c[0] = control, c[1] = target
    for (const basis of BELL_BASES) {
      const { mitigated_counts: mit, raw_counts: raw } = FIXTURE.bases[basis];
      const total = Object.values(mit).reduce((a, b) => a + b, 0);
      expect(Object.values(raw).reduce((a, b) => a + b, 0)).toBe(FIXTURE.shots);
      for (const m of labels) {
        const expected = labels.reduce(
          (sum, t) => sum + ac[+m[1]][+t[1]] * at[+m[0]][+t[0]] * ((mit[t] ?? 0) / total),
          0,
        ) * FIXTURE.shots;
        // Rounded to whole shots (largest remainder), so within one count.
        expect(Math.abs((raw[m] ?? 0) - expected)).toBeLessThan(1);
      }
    }
    expect(MITIGATED_F).toBeCloseTo(0.9286, 4);
    expect(RAW_F).toBeCloseTo(0.49, 4);
  });

  test('both: raw and mitigated from 3 jobs; pair fields raw; fails on raw', async () => {
    const run = await runSpec('both', { enforce: 'true' });
    expect(run.submitted).toHaveLength(3);
    expect(run.submitted.every((s) => JSON.stringify(s.mitigation_info) === '{"ro_error_mitigation":"pseudo_inverse"}')).toBe(true);
    expect(run.json.mitigation).toBe('both');
    expect(run.json.verdict).toBe('raw');
    const r = run.json.results[0];
    expect(r.pair).toBe('2-4');
    expect(r.physical_pair).toBe('2-4');
    expect(r.error).toBeUndefined();
    expect(r.fidelity).toBeCloseTo(RAW_F, 10);
    expect(r.pass).toBe(false);
    expect(r.raw?.fidelity).toBeCloseTo(RAW_F, 10);
    expect(r.raw?.pass).toBe(false);
    expect(r.mitigated?.fidelity).toBeCloseTo(MITIGATED_F, 10);
    expect(r.mitigated?.expectations).toEqual({ zz: 1, xx: expect.closeTo(0.7143, 4), yy: -1 });
    expect(r.mitigated?.pass).toBe(true);
    for (const b of BELL_BASES) {
      expect(r.bases[b]?.counts).toEqual(FIXTURE.bases[b].raw_counts);
      expect(r.raw?.counts[b]).toEqual(FIXTURE.bases[b].raw_counts);
      expect(r.mitigated?.counts[b]).toEqual(FIXTURE.bases[b].mitigated_counts);
    }
    // raw F 0.49 < 0.5 with the threshold enforced: the run fails.
    expect(run.exitCode).not.toBe(0);
  });

  test('none: raw only, mitigated null; report-only run passes', async () => {
    const run = await runSpec('none');
    expect(run.submitted).toHaveLength(3);
    expect(run.submitted.every((s) => JSON.stringify(s.mitigation_info) === '{}')).toBe(true);
    const r = run.json.results[0];
    expect(run.json.verdict).toBe('raw');
    expect(r.error).toBeUndefined();
    expect(r.fidelity).toBeCloseTo(RAW_F, 10);
    expect(r.pass).toBe(false);
    expect(r.raw?.pass).toBe(false);
    expect(r.mitigated).toBeNull();
    expect(run.exitCode).toBe(0);
  });

  test('pseudo_inverse: judged on mitigated; pair fields stay raw', async () => {
    const run = await runSpec('pseudo_inverse', { enforce: 'true' });
    expect(run.submitted).toHaveLength(3);
    const r = run.json.results[0];
    expect(run.json.verdict).toBe('mitigated');
    expect(r.error).toBeUndefined();
    expect(r.fidelity).toBeCloseTo(RAW_F, 10);
    expect(r.pass).toBe(false);
    expect(r.mitigated?.fidelity).toBeCloseTo(MITIGATED_F, 10);
    expect(r.mitigated?.pass).toBe(true);
    // Mitigated F 0.93 passes the enforced threshold.
    expect(run.exitCode).toBe(0);
  });

  test('engine without #139 (no raw counts, like A-II today): pseudo_inverse passes, both fails', async () => {
    const pi = await runSpec('pseudo_inverse', { exposeRawCounts: false, enforce: 'true' });
    const p = pi.json.results[0];
    expect(p.error).toBeUndefined();
    expect(p.raw).toBeNull();
    expect(p.fidelity).toBeNull();
    expect(p.pass).toBe(false);
    expect(p.mitigated?.fidelity).toBeCloseTo(MITIGATED_F, 10);
    expect(pi.exitCode).toBe(0);

    const both = await runSpec('both', { exposeRawCounts: false });
    const b = both.json.results[0];
    expect(b.error).toContain('raw: no counts for ZZ, XX, YY');
    expect(b.fidelity).toBeNull();
    expect(b.pass).toBe(false);
    expect(b.mitigated?.fidelity).toBeCloseTo(MITIGATED_F, 10);
    // A missing required variant fails the pair even when report-only.
    expect(both.exitCode).not.toBe(0);
  });

  // Logical mode on a real device: the transpiler places each basis job, and
  // all three must be known to share one physical pair (#135). When they are
  // not, neither variant's F belongs to a pair: the pair fields and both
  // variants are unscored (counts kept) and no row of the summary passes.
  const mappingCases: { name: string; mappings: Partial<Record<BellBasis, [number, number] | null>>; error: string }[] = [
    { name: 'XX mapping missing (incomplete)', mappings: { ZZ: [2, 4], XX: null, YY: [2, 4] }, error: 'no qubit mapping for XX' },
    { name: 'XX on another pair (mismatch)', mappings: { ZZ: [2, 4], XX: [2, 5], YY: [2, 4] }, error: 'XX: 2-5' },
  ];
  for (const c of mappingCases) {
    test(`logical, both, ${c.name}: no F and no pass in the JSON or the summary`, async () => {
      const run = await runSpec('both', { qubitPairs: '0-1', qubitMode: 'logical', transpileMappings: c.mappings });
      expect(run.submitted).toHaveLength(3);
      const r = run.json.results[0];
      expect(r.pair).toBe('0-1');
      expect(r.error).toContain(c.error);
      // Pair fields.
      expect(r.fidelity).toBeNull();
      expect(r.expectations).toBeNull();
      expect(r.pass).toBe(false);
      // Both variants: no aggregate, no verdict, counts kept.
      for (const [name, key] of [['raw', 'raw_counts'], ['mitigated', 'mitigated_counts']] as const) {
        const v = r[name]!;
        expect(v).not.toBeNull();
        expect(v.fidelity).toBeNull();
        expect(v.expectations).toBeNull();
        expect(v.pass).toBeNull();
        expect(v.error).toBe(MAPPING_NOT_CONFIRMED);
        for (const b of BELL_BASES) expect(v.counts[b]).toEqual(FIXTURE.bases[b][key]);
      }
      // A mapping error fails the pair even when report-only.
      expect(run.exitCode).not.toBe(0);

      // Summary: both comparison rows show no F and fail; nothing passes.
      const lines = run.summary.split('\n');
      const header = lines.findIndex((l) => l.startsWith('| Logical Pair (requested) | Physical Pair (measured) | Readout Mitigation |'));
      expect(header).toBeGreaterThanOrEqual(0);
      const rows = [lines[header + 2], lines[header + 3]].map((l) => l.split('|').slice(1, -1).map((x) => x.trim()));
      expect(rows.map((row) => row[2])).toEqual(['none (raw) — verdict', 'pseudo_inverse']);
      for (const row of rows) {
        expect(row[0]).toBe('0-1');
        expect(row.slice(3, 7)).toEqual(['—', '—', '—', '—']); // F, ⟨ZZ⟩, ⟨XX⟩, ⟨YY⟩
        expect(row[8].startsWith('❌')).toBe(true);
      }
      expect(rows[0][8]).toContain(c.error);
      expect(rows[1][8]).toContain(MAPPING_NOT_CONFIRMED);
      expect(run.summary).not.toContain('✅');
    });
  }

  test('logical, both, all three bases on 2-4: scored as usual', async () => {
    const run = await runSpec('both', {
      qubitPairs: '0-1',
      qubitMode: 'logical',
      transpileMappings: { ZZ: [2, 4], XX: [2, 4], YY: [2, 4] },
    });
    const r = run.json.results[0];
    expect(r.error).toBeUndefined();
    expect(r.physical_pair).toBe('2-4');
    expect(r.fidelity).toBeCloseTo(RAW_F, 10);
    expect(r.raw?.fidelity).toBeCloseTo(RAW_F, 10);
    expect(r.mitigated?.fidelity).toBeCloseTo(MITIGATED_F, 10);
    expect(r.mitigated?.pass).toBe(true);
    expect(run.exitCode).toBe(0);
  });
});
