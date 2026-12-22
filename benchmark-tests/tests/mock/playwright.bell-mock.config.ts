import { defineConfig } from '@playwright/test';

/**
 * Runs only `tests/bell-fidelity.spec.ts`, for `bell-fidelity-mock.spec.ts`,
 * which starts it in a child process against a mock User-API. No global
 * setup or teardown: the parent test points `BELL_RESULTS_DIR` at a temporary
 * directory and aggregates the entries itself, so a real run's `results/` is
 * never touched.
 */
export default defineConfig({
  testDir: '..',
  testMatch: 'bell-fidelity.spec.ts',
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: process.env.BELL_RESULTS_DIR ? `${process.env.BELL_RESULTS_DIR}/test-output` : undefined,
});
