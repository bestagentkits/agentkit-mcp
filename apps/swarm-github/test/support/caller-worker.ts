/** Another Worker that uses both service bindings, driven by the test over HTTP. */
import {
  type CloneTarget,
  createGitHubConnection,
  createGitHubDelivery,
  type DeliverRequest,
  type GitHubConnectionRpc,
  type GitHubDeliveryRpc,
} from '../../src/client.js';

interface CallerEnv {
  GITHUB: GitHubDeliveryRpc;
  CONNECTION: GitHubConnectionRpc;
  CREDENTIALS: { token(target: CloneTarget): Promise<string> };
}
export type CallerRequest = Omit<DeliverRequest, 'patch'> & { patch: string };
export type SignInRequest = Parameters<GitHubConnectionRpc['identify']>[0];

export default {
  async fetch(request: Request, env: CallerEnv): Promise<Response> {
    if (request.method !== 'POST') return new Response('ready');
    const body = (await request.json()) as CallerRequest | SignInRequest;
    if ('code' in body) {
      const connection = createGitHubConnection(env.CONNECTION);
      const person = await connection.identify(body);
      const wanted = { repository: 'acme/shop', issue: 12, baseBranch: null };
      const resolved = person.ok ? await connection.resolve({ userId: person.userId, ...wanted }) : null;
      return Response.json({ person, resolved });
    }
    const { patch, ...rest } = body;
    const github = createGitHubDelivery(env.GITHUB);
    const wanted = { ...rest, patch: Uint8Array.from(atob(patch), (char) => char.charCodeAt(0)) };
    const { installationId, target } = wanted;
    const { repository, issue, baseBranch, repositoryId } = target;
    const resolved = await github.resolve({ installationId, repository, issue, baseBranch });
    const first = await github.deliver(wanted);
    const again = await github.deliver(wanted);
    const damaged = await github.deliver({ ...wanted, patch: wanted.patch.slice(1) });
    const inspected = await github.inspect({
      installationId,
      repositoryId,
      pullRequest: first.ok ? first.pullRequest.number : 1,
    });
    const token = await env.CREDENTIALS.token({ installationId, repositoryId });
    return Response.json({ resolved, first, again, damaged, inspected, token });
  },
};
