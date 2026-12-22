import { WorkerEntrypoint } from 'cloudflare:workers';
import { GitHubDelivery as Delivery } from './delivery.js';
import { GitHub } from './github.js';
import type {
  DeliverRequest,
  GitHubDeliveryRpc,
  InspectRequest,
  ReconcileRequest,
  ResolveRequest,
} from './protocol.js';

export interface GitHubEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
}

/** One per isolate, so that short-lived tokens can be used again. They are never stored elsewhere. */
let shared: GitHub | undefined;
function github({ GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey }: GitHubEnv): GitHub {
  shared ??= new GitHub(appId && privateKey ? { appId, privateKey } : null);
  return shared;
}

/** For the runtime and the gateway. Whoever holds this binding can publish drafts, so bind it nowhere else. */
export class GitHubDelivery extends WorkerEntrypoint<GitHubEnv> implements GitHubDeliveryRpc {
  resolve(request: ResolveRequest) {
    return new Delivery(github(this.env)).resolve(request);
  }
  deliver(request: DeliverRequest) {
    return new Delivery(github(this.env)).deliver(request);
  }
  reconcile(request: ReconcileRequest) {
    return new Delivery(github(this.env)).reconcile(request);
  }
  inspect(request: InspectRequest) {
    return new Delivery(github(this.env)).inspect(request);
  }
}

/** The `REPOSITORY_CREDENTIALS` binding of the sandbox Worker. It can only hand out read tokens. */
export class RepositoryCredentials extends WorkerEntrypoint<GitHubEnv> {
  token(target: { repositoryId: number; repository: string }): Promise<string | null> {
    return github(this.env).cloneToken(target);
  }
}

export default { fetch: () => new Response('Not found', { status: 404 }) };
