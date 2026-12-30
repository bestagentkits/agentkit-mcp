import { WorkerEntrypoint } from 'cloudflare:workers';
import { type OutputCursor, type ReadRange, type Result, refuse } from '@agentkit-mcp/swarm';
import { type EgressPolicy, forward } from './egress.js';
import {
  type ExecRequest,
  type JobCommand,
  type OpenRequest,
  PREVIEW_VISIT_HEADERS,
  type PreviewRequest,
  type SandboxServiceRpc,
  type WorkspaceOutputRpc,
  type WorkspacePreviewRpc,
  type WorkspaceRpc,
  type WorkspaceTimeRpc,
} from './protocol.js';
import type { SandboxEnv } from './sandbox.js';

export { DocumentExtraction, DocumentParser } from './documents.js';
export { SwarmSandbox } from './sandbox.js';

type ServiceEnv = SandboxEnv & { SANDBOXES: { getByName(key: string): WorkspaceRpc } };

/** The only way in: a service binding to this entrypoint. The Worker has no public route. */
export class SandboxService
  extends WorkerEntrypoint<ServiceEnv>
  implements SandboxServiceRpc, WorkspaceTimeRpc, WorkspaceOutputRpc, WorkspacePreviewRpc
{
  open(key: string, request: OpenRequest) {
    return answer(this.env.SANDBOXES.getByName(key).open(request));
  }
  job(key: string, request: JobCommand) {
    return answer(this.env.SANDBOXES.getByName(key).job(request));
  }
  jobLogs(key: string, id: string, cursor: OutputCursor | null) {
    return answer(this.env.SANDBOXES.getByName(key).jobLogs(id, cursor));
  }
  exec(key: string, request: ExecRequest) {
    return answer(this.env.SANDBOXES.getByName(key).exec(request));
  }
  cancel(key: string, commandId: string) {
    return this.env.SANDBOXES.getByName(key).cancel(commandId);
  }
  readRanges(key: string, session: string, items: readonly ReadRange[], revision?: string) {
    return answer(this.env.SANDBOXES.getByName(key).readRanges(session, items, revision));
  }
  readFile(key: string, path: string) {
    return answer(this.env.SANDBOXES.getByName(key).readFile(path));
  }
  writeFile(key: string, path: string, content: Uint8Array) {
    return answer(this.env.SANDBOXES.getByName(key).writeFile(path, content));
  }
  diff(key: string) {
    return answer(this.env.SANDBOXES.getByName(key).diff());
  }
  snapshot(key: string) {
    return answer(this.env.SANDBOXES.getByName(key).snapshot());
  }
  stop(key: string) {
    return answer(this.env.SANDBOXES.getByName(key).stop());
  }
  destroy(key: string) {
    return answer(this.env.SANDBOXES.getByName(key).destroy());
  }
  fund(key: string, paidMs: number, priceVersion?: string) {
    return answer(this.env.SANDBOXES.getByName(key).fund(paidMs, priceVersion));
  }
  output(key: string, cursor: OutputCursor | null) {
    return answer(this.env.SANDBOXES.getByName(key).output(cursor));
  }
  startPreview(key: string, request: PreviewRequest) {
    return answer(this.env.SANDBOXES.getByName(key).startPreview(request));
  }
  stopPreview(key: string, reason: 'stopped' | 'publishing') {
    return answer(this.env.SANDBOXES.getByName(key).stopPreview(reason));
  }
  previewStatus(key: string) {
    return answer(this.env.SANDBOXES.getByName(key).previewStatus());
  }

  /** One visit to a preview server, addressed by {@link PREVIEW_VISIT_HEADERS}. */
  async fetch(request: Request): Promise<Response> {
    const key = request.headers.get(PREVIEW_VISIT_HEADERS.key);
    if (!key || !request.headers.has(PREVIEW_VISIT_HEADERS.since)) return new Response('Not found', { status: 404 });
    const workspaces = this.env.SANDBOXES as unknown as {
      getByName(key: string): { fetch(request: Request): Promise<Response> };
    };
    return workspaces.getByName(key).fetch(request);
  }
}

/** A workspace that ends during a call, as one does whose container stopped answering, throws instead. */
async function answer<T extends object>(call: Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await call;
  } catch {
    console.warn('the workspace ended during a call');
    return refuse('sandbox_unavailable', 'The workspace stopped responding; open it again');
  }
}

/** Receives every request of a container. Its Durable Object sets `props`; the container cannot. */
export class OutboundGateway extends WorkerEntrypoint<SandboxEnv, EgressPolicy> {
  fetch(request: Request): Promise<Response> {
    return forward(request, this.ctx.props, this.env.REPOSITORY_CREDENTIALS, (allowed) => this.send(allowed), {
      version: this.env.SWARM_REGISTRY_POLICY,
      store: async () => {
        // Recheck the live switch even on a previously issued verification grant.
        if (this.env.SWARM_PACKAGE_CACHE !== 'on') throw new Error('cache disabled');
        return caches.open('swarm-registry-v2');
      },
    });
  }

  protected send(request: Request): Promise<Response> {
    return fetch(request);
  }
}

export default { fetch: () => new Response('Not found', { status: 404 }) };
