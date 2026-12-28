/** Another Worker that uses both service bindings, driven by the test over HTTP. */
import {
  type CloneTarget,
  createGitHubDelivery,
  type DeliverRequest,
  type GitHubDeliveryRpc,
} from '../../src/client.js';
import type { GitHubConnectionRpc } from '../../src/protocol.js';

interface CallerEnv {
  GITHUB: GitHubDeliveryRpc;
  CONNECTION: GitHubConnectionRpc;
  CREDENTIALS: {
    token(target: CloneTarget): Promise<string>;
    mayRestore(target: CloneTarget, repository: string): Promise<boolean>;
  };
}
export type CallerRequest = Omit<DeliverRequest, 'patch'> & { patch: string };
export type SignInRequest = Parameters<GitHubConnectionRpc['identify']>[0];

export default {
  async fetch(request: Request, env: CallerEnv): Promise<Response> {
    if (request.method !== 'POST') return new Response('ready');
    const body = (await request.json()) as CallerRequest | SignInRequest;
    if ('code' in body) {
      const person = await env.CONNECTION.identify(body);
      const wanted = { repository: 'acme/shop', issue: 12, baseBranch: null };
      const resolved = person.ok ? await env.CONNECTION.resolve({ userId: person.userId, ...wanted }) : null;
      return Response.json({ person, resolved });
    }
    const { patch, ...rest } = body;
    const github = createGitHubDelivery(env.GITHUB);
    const wanted = { ...rest, patch: Uint8Array.from(atob(patch), (char) => char.charCodeAt(0)) };
    const { installationId, target } = wanted;
    const { repository, issue, baseBranch, repositoryId } = target;
    const resolved = await github.resolve({ installationId, repository, issue, baseBranch });
    const refused = await github.deliver(wanted, () => false);
    const broken = await github.deliver(wanted, () => {
      throw new Error('The run is gone');
    });
    let asked = 0;
    const first = await github.deliver(wanted, async () => {
      asked += 1;
      return true;
    });
    const again = await github.deliver(wanted, () => false);
    const damaged = await github.deliver({ ...wanted, patch: wanted.patch.slice(1) }, () => true);
    const inspected = await github.inspect({
      installationId,
      repositoryId,
      pullRequest: first.ok ? first.pullRequest.number : 1,
    });
    const pinned = await github.readPinned({ installationId, target, path: 'src/total.ts' });
    const restore = await env.CREDENTIALS.mayRestore({ installationId, repositoryId }, repository);
    const renamed = await env.CREDENTIALS.mayRestore({ installationId, repositoryId }, 'other/renamed');
    const token = await env.CREDENTIALS.token({ installationId, repositoryId });
    return Response.json({
      resolved,
      refused,
      broken,
      asked,
      first,
      again,
      damaged,
      inspected,
      pinned,
      restore,
      renamed,
      token,
    });
  },
};
