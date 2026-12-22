import { WorkerEntrypoint } from 'cloudflare:workers';
import { type EgressPolicy, forward } from './egress.js';
import type { ExecRequest, OpenRequest, SandboxServiceRpc, WorkspaceRpc } from './protocol.js';
import type { SandboxEnv } from './sandbox.js';

export { SwarmSandbox } from './sandbox.js';

type ServiceEnv = SandboxEnv & { SANDBOXES: { getByName(key: string): WorkspaceRpc } };

/** The only way in: a service binding to this entrypoint. The Worker has no public route. */
export class SandboxService extends WorkerEntrypoint<ServiceEnv> implements SandboxServiceRpc {
  open(key: string, request: OpenRequest) {
    return this.env.SANDBOXES.getByName(key).open(request);
  }
  exec(key: string, request: ExecRequest) {
    return this.env.SANDBOXES.getByName(key).exec(request);
  }
  cancel(key: string, commandId: string) {
    return this.env.SANDBOXES.getByName(key).cancel(commandId);
  }
  readFile(key: string, path: string) {
    return this.env.SANDBOXES.getByName(key).readFile(path);
  }
  writeFile(key: string, path: string, content: Uint8Array) {
    return this.env.SANDBOXES.getByName(key).writeFile(path, content);
  }
  diff(key: string) {
    return this.env.SANDBOXES.getByName(key).diff();
  }
  snapshot(key: string) {
    return this.env.SANDBOXES.getByName(key).snapshot();
  }
  stop(key: string) {
    return this.env.SANDBOXES.getByName(key).stop();
  }
  destroy(key: string) {
    return this.env.SANDBOXES.getByName(key).destroy();
  }
}

/** Receives every request of a container. Its Durable Object sets `props`; the container cannot. */
export class OutboundGateway extends WorkerEntrypoint<SandboxEnv, EgressPolicy> {
  fetch(request: Request): Promise<Response> {
    return forward(request, this.ctx.props, this.env.REPOSITORY_CREDENTIALS, (allowed) => this.send(allowed));
  }

  protected send(request: Request): Promise<Response> {
    return fetch(request);
  }
}

export default { fetch: () => new Response('Not found', { status: 404 }) };
