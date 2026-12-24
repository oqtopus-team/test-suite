/**
 * Unit tests for the Bell fidelity Job Summary — no API or device needed, so
 * they run on every benchmark job (unlike the opt-in bell-fidelity.spec.ts).
 *
 * The pair columns depend on whether the circuits addressed physical qubits
 * directly: physical mode on a real device shows a single physical pair
 * column; logical mode, and the qulacs simulator in either mode, show the
 * requested logical pair and the measured physical pair (`n/a (simulator)` on
 * qulacs, which has no physical placement).
 */

import { test, expect } from '@playwright/test';
import { renderSummary, type BellResult, type BellRun } from '../helpers/bell-results';

function run(qubit_mode: BellRun['qubit_mode'], device = 'A-II'): BellRun {
  return {
    device,
    qubit_mode,
    pair_selection: 'manual',
    pairs: ['2-3'],
    shots: 1000,
    optimization_level: qubit_mode === 'logical' && device !== 'qulacs' ? 2 : null,
    selected: null,
    setup_error: null,
    pair_error: null,
    skip_reason: null,
    available_pairs: [],
    topology: null,
  };
}

function result(physical_pair: string | null): BellResult {
  return {
    pair: '2-3',
    physical_pair,
    shots: 1000,
    fidelity: 0.58,
    expectations: { zz: 0.438, xx: 0.482, yy: -0.4 },
    threshold: 0.5,
    pass: true,
    bases: {
      ZZ: { counts: { '00': 591, '01': 177, '10': 104, '11': 128 }, expectation: 0.438 },
      XX: { counts: { '00': 431, '01': 94, '10': 165, '11': 310 }, expectation: 0.482 },
      YY: { counts: { '00': 244, '01': 308, '10': 392, '11': 56 }, expectation: -0.4 },
    },
    retry: 0,
  };
}

/** The table that starts with `header`, as its header line and data rows. */
function table(summary: string, header: string): string[] {
  const lines = summary.split('\n');
  const start = lines.findIndex((l) => l.startsWith(header));
  expect(start, `table starting with "${header}"`).toBeGreaterThanOrEqual(0);
  const rows: string[] = [];
  for (let i = start; i < lines.length && lines[i].startsWith('|'); i++) {
    if (i !== start + 1) rows.push(lines[i]); // skip the alignment row
  }
  return rows;
}

const cells = (row: string) => row.split('|').slice(1, -1).map((c) => c.trim());

test.describe('renderSummary pair labels', () => {
  test('logical mode labels the requested logical pair and the measured physical pair', () => {
    const summary = renderSummary(run('logical'), [result('7-8')]);

    const [head, row] = table(summary, '| Logical Pair (requested) |');
    expect(cells(head).slice(0, 3)).toEqual(['Logical Pair (requested)', 'Physical Pair (measured)', 'Fidelity F']);
    expect(cells(row).slice(0, 3)).toEqual(['2-3', '7-8', '0.5800']);

    const [countsHead, countsRow] = table(summary, '| Logical Pair (requested) | ZZ |');
    expect(cells(countsHead)).toEqual(['Logical Pair (requested)', 'ZZ', 'XX', 'YY']);
    expect(cells(countsRow)[0]).toBe('2-3');

    expect(summary).not.toContain('Logical Qubit Pair');
    expect(summary).not.toContain('| Physical Pair |');
  });

  test('logical mode lists the pair of each basis when the bases ran on different pairs', () => {
    const r = { ...result(null), fidelity: null, pass: false, error: 'bases ran on different physical pairs' };
    r.bases.ZZ = { ...r.bases.ZZ!, physical_pair: '32-33' };
    r.bases.XX = { ...r.bases.XX!, physical_pair: '32-30' };
    r.bases.YY = { ...r.bases.YY!, physical_pair: '32-30' };
    const [, row] = table(renderSummary(run('logical'), [r]), '| Logical Pair (requested) |');
    expect(cells(row).slice(0, 2)).toEqual(['2-3', 'ZZ: 32-33<br>XX: 32-30<br>YY: 32-30']);
  });

  test('physical mode has a single physical pair column', () => {
    const summary = renderSummary(run('physical'), [result('2-3')]);

    const [head, row] = table(summary, '| Physical Pair |');
    expect(cells(head)).toEqual(['Physical Pair', 'Fidelity F', '⟨ZZ⟩', '⟨XX⟩', '⟨YY⟩', 'Threshold', 'Result']);
    expect(cells(row)).toEqual(['2-3', '0.5800', '0.4380', '0.4820', '-0.4000', '0.5', '✅']);

    const [countsHead, countsRow] = table(summary, '| Physical Pair | ZZ |');
    expect(cells(countsHead)).toEqual(['Physical Pair', 'ZZ', 'XX', 'YY']);
    expect(cells(countsRow)[0]).toBe('2-3');

    expect(summary).not.toContain('Logical');
  });

  for (const mode of ['physical', 'logical'] as const) {
    test(`qulacs (${mode} mode) shows the requested pair as logical and no physical placement`, () => {
      // qulacs runs a virtual-register circuit in either mode; its result has
      // no physical pair (physical_pair is null in bell-fidelity.json).
      const summary = renderSummary(run(mode, 'qulacs'), [result(null)]);

      const [head, row] = table(summary, '| Logical Pair (requested) |');
      expect(cells(head).slice(0, 3)).toEqual(['Logical Pair (requested)', 'Physical Pair (measured)', 'Fidelity F']);
      expect(cells(row).slice(0, 3)).toEqual(['2-3', 'n/a (simulator)', '0.5800']);

      const [countsHead, countsRow] = table(summary, '| Logical Pair (requested) | ZZ |');
      expect(cells(countsHead)).toEqual(['Logical Pair (requested)', 'ZZ', 'XX', 'YY']);
      expect(cells(countsRow)[0]).toBe('2-3');

      expect(summary).not.toContain('| Physical Pair |');
      expect(summary).not.toContain('unknown');
    });
  }

  // With readout error mitigation (#133) the tables get one row per variant;
  // the pair columns follow the same rule.
  const withMitigation = (r: BellResult): BellResult => ({
    ...r,
    mitigation: 'both',
    verdict: 'raw',
    raw: { fidelity: 0.58, expectations: r.expectations, pass: true, counts: { ZZ: r.bases.ZZ?.counts } },
    mitigated: { fidelity: 0.9, expectations: { zz: 0.9, xx: 0.8, yy: -0.9 }, pass: true, counts: { ZZ: { '00': 50, '11': 50 } } },
  });

  test('mitigation rows keep the logical / physical pair columns', () => {
    const logical = renderSummary({ ...run('logical'), mitigation: 'both', verdict: 'raw' }, [withMitigation(result('7-8'))]);
    const [head, rawRow, mitRow] = table(logical, '| Logical Pair (requested) |');
    expect(cells(head).slice(0, 4)).toEqual(['Logical Pair (requested)', 'Physical Pair (measured)', 'Readout Mitigation', 'Fidelity F']);
    expect(cells(rawRow).slice(0, 4)).toEqual(['2-3', '7-8', 'none (raw) — verdict', '0.5800']);
    expect(cells(mitRow).slice(0, 4)).toEqual(['2-3', '7-8', 'pseudo_inverse', '0.9000']);
    const [countsHead, countsRaw, countsMit] = table(logical, '| Logical Pair (requested) | Readout Mitigation | ZZ |');
    expect(cells(countsHead)).toEqual(['Logical Pair (requested)', 'Readout Mitigation', 'ZZ', 'XX', 'YY']);
    expect(cells(countsRaw).slice(0, 2)).toEqual(['2-3', 'none (raw)']);
    expect(cells(countsMit).slice(0, 3)).toEqual(['2-3', 'pseudo_inverse', '00: 50, 11: 50']);

    const physical = renderSummary({ ...run('physical'), mitigation: 'both', verdict: 'raw' }, [withMitigation(result('2-3'))]);
    const [pHead, pRaw, pMit] = table(physical, '| Physical Pair |');
    expect(cells(pHead).slice(0, 3)).toEqual(['Physical Pair', 'Readout Mitigation', 'Fidelity F']);
    expect(cells(pRaw).slice(0, 3)).toEqual(['2-3', 'none (raw) — verdict', '0.5800']);
    expect(cells(pMit).slice(0, 3)).toEqual(['2-3', 'pseudo_inverse', '0.9000']);
    expect(physical).not.toContain('Logical');
    expect(physical).not.toContain('Logical Qubit Pair');
  });
});
