/**
 * A minimal in-process mock of the OQTOPUS User-API for the Bell fidelity
 * spec, serving sampling results from a fixture (see
 * `tests/fixtures/a2-bell-2-4.json`).
 *
 * It implements just what `runSamplingJob` and the Bell spec call:
 * `GET /devices/{id}`, `POST /jobs`, the presigned upload,
 * `POST /jobs/{id}/submit`, `GET /jobs/{id}` (always `succeeded`) and the
 * result URL. The basis of a job is read from its name
 * (`bell-fidelity-<c>-<t>-<basis>`).
 *
 * A job submitted with `mitigation_info.ro_error_mitigation` gets the
 * mitigated counts as `sampling.counts`, plus the raw counts under
 * `mitigation.details.ro_error_mitigation.raw_counts` when `exposeRawCounts`
 * is true (oqtopus-engine #139). With `exposeRawCounts: false` the result has
 * no mitigation details, like an engine without #139. A job without
 * mitigation gets the raw counts.
 *
 * `transpileMappings` gives, per basis, the physical pair (control, target)
 * the transpiler placed the logical pair on; a job of a basis with a mapping
 * gets a `transpile_result` URL returning
 * `virtual_physical_mapping.qubit_mapping`, and a basis without one (or
 * `null`) gets no transpile result, as when the engine returns none.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BellBasis } from './bell-fidelity';

export interface BellFixture {
  device_id: string;
  pair: [number, number];
  shots: number;
  readout_errors: Record<string, { prob_meas1_prep0: number; prob_meas0_prep1: number }>;
  bases: Record<BellBasis, { job_id: string; mitigated_counts: Record<string, number>; raw_counts: Record<string, number> }>;
}

export interface MockUserApi {
  url: string;
  /** `mitigation_info` of every submitted job, in order. */
  submitted: { name: string; mitigation_info: unknown }[];
  close: () => Promise<void>;
}

export async function startMockUserApi(
  fixture: BellFixture,
  {
    exposeRawCounts = true,
    transpileMappings = {},
  }: { exposeRawCounts?: boolean; transpileMappings?: Partial<Record<BellBasis, [number, number] | null>> } = {},
): Promise<MockUserApi> {
  const jobs = new Map<string, { name?: string; mitigation_info?: Record<string, unknown> }>();
  const submitted: MockUserApi['submitted'] = [];
  let next = 0;
  let base = '';

  const basisOf = (job: { name?: string }) => (job.name ?? '').split('-').pop()?.toUpperCase() as BellBasis;

  const resultOf = (job: { name?: string; mitigation_info?: Record<string, unknown> }) => {
    const basis = basisOf(job);
    const data = fixture.bases[basis];
    if (!data) return { error: `unknown basis in job name ${job.name}` };
    if (!job.mitigation_info?.ro_error_mitigation) return { sampling: { counts: data.raw_counts } };
    return {
      sampling: { counts: data.mitigated_counts },
      mitigation: exposeRawCounts
        ? {
            details: {
              ro_error_mitigation: {
                method: 'local_readout_mitigation',
                raw_counts: data.raw_counts,
                quasi_probabilities: null,
                expectation_values: null,
              },
            },
          }
        : null,
    };
  };

  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (obj: unknown, status = 200) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      const url = req.url ?? '';
      if (url.startsWith('/devices/')) return send({ device_id: fixture.device_id, n_qubits: 64, device_info: null });
      if (url === '/jobs' && req.method === 'POST') {
        const id = `mock-${next++}`;
        jobs.set(id, {});
        return send({ job_id: id, presigned_url: { url: `${base}/upload`, fields: {} } });
      }
      if (url === '/upload') return send({}, 204);
      const job = url.match(/^\/jobs\/([^/]+)(\/submit)?$/);
      if (job && jobs.has(job[1])) {
        if (job[2]) {
          const params = JSON.parse(body) as { name?: string; mitigation_info?: Record<string, unknown> };
          jobs.set(job[1], params);
          submitted.push({ name: params.name ?? '', mitigation_info: params.mitigation_info });
          return send({});
        }
        const mapped = transpileMappings[basisOf(jobs.get(job[1])!)];
        return send({
          job_id: job[1],
          status: 'succeeded',
          job_info: {
            result: `${base}/result/${job[1]}`,
            ...(mapped ? { transpile_result: `${base}/transpile/${job[1]}` } : {}),
          },
        });
      }
      const transpile = url.match(/^\/transpile\/([^/]+)$/);
      if (transpile && jobs.has(transpile[1])) {
        const mapped = transpileMappings[basisOf(jobs.get(transpile[1])!)];
        if (!mapped) return send({ error: 'no transpile result' }, 404);
        return send({
          transpiled_program: null,
          stats: null,
          virtual_physical_mapping: { qubit_mapping: { '0': mapped[0], '1': mapped[1] } },
        });
      }
      const result = url.match(/^\/result\/([^/]+)$/);
      if (result && jobs.has(result[1])) return send(resultOf(jobs.get(result[1])!));
      send({ error: `not found: ${req.method} ${url}` }, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    submitted,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
