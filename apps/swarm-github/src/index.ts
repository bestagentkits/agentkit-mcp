import { WorkerEntrypoint } from 'cloudflare:workers';
import { checked } from './answer.js';
import { GitHubConnection as Connection } from './connection.js';
import { GitHubDelivery as Delivery } from './delivery.js';
import { GitHub } from './github.js';
import {
  type AuthorizeRequest,
  type CloneTarget,
  CloneTargetSchema,
  type CommentRequest,
  type ConfirmRequest,
  type DeliverRequest,
  type GitHubConnectionRpc,
  type GitHubDeliveryRpc,
  type GitHubStatusRpc,
  type IdentifyRequest,
  type InspectRequest,
  type MayPublish,
  type PermitRequest,
  type ReadPinnedRequest,
  type ReconcileRequest,
  type RepositoriesRequest,
  type ResolveForRequest,
  type ResolveRequest,
  type UpdateRequest,
} from './protocol.js';
import { GitHubStatus as Status } from './status.js';

export interface GitHubEnv {
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_APP_CLIENT_ID?: string;
  GITHUB_APP_CLIENT_SECRET?: string;
}

/** One per isolate, so that short-lived tokens can be used again. They are never stored elsewhere. */
let shared: GitHub | undefined;
function github(env: GitHubEnv): GitHub {
  const { GITHUB_APP_ID: appId, GITHUB_APP_PRIVATE_KEY: privateKey } = env;
  const { GITHUB_APP_CLIENT_ID: clientId, GITHUB_APP_CLIENT_SECRET: clientSecret } = env;
  shared ??= new GitHub(appId && privateKey ? { appId, privateKey, clientId, clientSecret } : null);
  return shared;
}

/** For the runtime and the gateway. Whoever holds this binding can publish drafts, so bind it nowhere else. */
export class GitHubDelivery extends WorkerEntrypoint<GitHubEnv> implements GitHubDeliveryRpc {
  readPinned(request: ReadPinnedRequest) {
    return new Delivery(github(this.env)).readPinned(request);
  }
  resolve(request: ResolveRequest) {
    return new Delivery(github(this.env)).resolve(request);
  }
  update(request: UpdateRequest, mayPublish: MayPublish) {
    return new Delivery(github(this.env)).update(request, mayPublish);
  }
  deliver(request: DeliverRequest, mayPublish: MayPublish) {
    return new Delivery(github(this.env)).deliver(request, mayPublish);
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
  async mayRestore(target: CloneTarget, repository: string): Promise<boolean> {
    return github(this.env).mayRestore(checked(CloneTargetSchema, target), repository);
  }

  async token(target: CloneTarget): Promise<string> {
    return github(this.env).cloneToken(checked(CloneTargetSchema, target));
  }
}

/** For the gateway only: it names the person, and this Worker believes it. It can read, never write. */
export class GitHubConnection extends WorkerEntrypoint<GitHubEnv> implements GitHubConnectionRpc {
  repositories(request: RepositoriesRequest) {
    return new Connection(github(this.env)).repositories(request);
  }
  installUrl() {
    return new Connection(github(this.env)).installUrl();
  }
  authorizeUrl(request: AuthorizeRequest) {
    return new Connection(github(this.env)).authorizeUrl(request);
  }
  identify(request: IdentifyRequest) {
    return new Connection(github(this.env)).identify(request);
  }
  resolve(request: ResolveForRequest) {
    return new Connection(github(this.env)).resolve(request);
  }
  confirm(request: ConfirmRequest) {
    return new Connection(github(this.env)).confirm(request);
  }
}

/** For the gateway only: one status comment with fixed words on an issue, and nothing else. */
export class GitHubStatus extends WorkerEntrypoint<GitHubEnv> implements GitHubStatusRpc {
  permitted(request: PermitRequest) {
    return new Status(github(this.env)).permitted(request);
  }
  comment(request: CommentRequest) {
    return new Status(github(this.env)).comment(request);
  }
}

export default { fetch: () => new Response('Not found', { status: 404 }) };
