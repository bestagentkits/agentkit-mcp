import { type Result, type RunAccess, type RunPrincipal, refuse, type SwarmRuntime } from '@agentkit-mcp/swarm';
import type { GatewayConfig } from '../config.js';
import type { SqlDatabase } from '../store/sql.js';
import { personalCloud } from './cloudflare.js';

const unavailable = () =>
  refuse('runtime_unavailable', 'Reconnect the Cloudflare deployment that started this session.');
/** A run stays on the same deployment for every operation, including background cleanup.
 * A missing or rotated pairing never sends an old payload to a new account or the hosted runtime. */
export function ownerRuntime(db: SqlDatabase, config: GatewayConfig, hosted: SwarmRuntime): SwarmRuntime {
  async function route<T extends object>(
    access: RunAccess | RunPrincipal,
    id: string,
    call: (runtime: SwarmRuntime) => Promise<Result<T>> | undefined,
  ): Promise<Result<T>> {
    const owner = 'owner' in access ? access.owner : access.principal.owner;
    try {
      const row = await db
        .prepare('SELECT cloud_id FROM swarm_runs WHERE owner=? AND id=?')
        .bind(owner, id)
        .first<{ cloud_id: string | null }>();
      if (!row) return unavailable();
      if (!row.cloud_id) return call(hosted) ?? unavailable();
      const pair = await personalCloud(db, config, owner, row.cloud_id);
      if (!pair) return unavailable();
      return (await call(pair.runtime)) ?? unavailable();
    } catch {
      return unavailable();
    }
  }
  return {
    ...hosted,
    ...(hosted.web && { web: hosted.web.bind(hosted) }),
    submit: (request) => route(request.principal, request.runId, (r) => r.submit(request)),
    command: (a, id, c) => route(a, id, (r) => r.command(a, id, c)),
    inspect: (a, id) => route(a, id, (r) => r.inspect(a, id)),
    events: (a, id, page) => route(a, id, (r) => r.events(a, id, page)),
    ...(hosted.live && {
      live: { output: (a, id, task, cursor) => route(a, id, (r) => r.live?.output(a, id, task, cursor)) },
    }),
    ...(hosted.mail && {
      mail: { messages: (a, id, task, after) => route(a, id, (r) => r.mail?.messages(a, id, task, after)) },
    }),
    ...(hosted.transcripts && {
      transcripts: { read: (a, id, after) => route(a, id, (r) => r.transcripts?.read(a, id, after)) },
    }),
    ...(hosted.previews && {
      previews: { act: (a, id, task, c) => route(a, id, (r) => r.previews?.act(a, id, task, c)) },
    }),
    ...(hosted.files && {
      files: {
        putInput: (a, id, input, data) => route(a, id, (r) => r.files?.putInput(a, id, input, data)),
        readFile: (a, id, file) => route(a, id, (r) => r.files?.readFile(a, id, file)),
        purge: (a, id) => route(a, id, (r) => r.files?.purge(a, id)),
      },
    }),
  };
}
