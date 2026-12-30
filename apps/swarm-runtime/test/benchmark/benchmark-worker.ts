/** The runtime Worker as shipped, with one route that shows the ledger of a run to the benchmark. */

import { trialReport } from '@agentkit-mcp/swarm';
import type { Provider } from '@earendil-works/pi-ai';
import { SwarmAgent } from '../../src/agent-object.js';
import type { Env } from '../../src/env.js';
import runtime from '../../src/index.js';
import type { CatalogModel } from '../../src/models.js';
import { durableSql, SwarmRun } from '../../src/run-object.js';

/** `MODEL_URL` replaces the provider in a rehearsal, which costs nothing. */
type BenchmarkEnv = Env & { MODEL_URL?: string };

export class BenchmarkRun extends SwarmRun {
  measurements(runId: string) {
    return trialReport(durableSql(this.ctx.storage), [{ runId, accepted: null }]);
  }
  calls() {
    return this.ctx.storage.sql
      .exec<{ attempt_id: string; kind: string; state: string; actual: number; usage: string | null }>(
        'SELECT attempt_id, kind, state, actual, usage FROM swarm_call ORDER BY rowid',
      )
      .toArray()
      .map(({ attempt_id: attemptId, usage, ...call }) => ({ ...call, attemptId, usage: usage && JSON.parse(usage) }));
  }
}

export class BenchmarkAgent extends SwarmAgent {
  protected override provider(entry: CatalogModel, apiKey: string): Provider {
    const { MODEL_URL: baseUrl } = this.env as BenchmarkEnv;
    return super.provider(baseUrl ? { ...entry, model: { ...entry.model, baseUrl } } : entry, apiKey);
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const [, scope, runId = ''] = new URL(request.url).pathname.split('/');
    if (scope === '') return new Response('ready');
    if (scope === 'measurements')
      return Response.json(await (env.SWARM_RUN.getByName(runId) as unknown as BenchmarkRun).measurements(runId));
    if (scope !== 'calls') return runtime.fetch(request, env);
    return Response.json(await (env.SWARM_RUN.getByName(runId) as unknown as BenchmarkRun).calls());
  },
} satisfies ExportedHandler<Env>;
