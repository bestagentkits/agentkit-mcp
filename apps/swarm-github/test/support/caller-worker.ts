/** Another Worker that uses both service bindings, driven by the test over HTTP. */
import { createGitHubDelivery, type DeliverRequest, type GitHubDeliveryRpc } from '../../src/client.js';

interface CallerEnv {
  GITHUB: GitHubDeliveryRpc;
  CREDENTIALS: { token(target: { repositoryId: number; repository: string }): Promise<string | null> };
}
export type CallerRequest = Omit<DeliverRequest, 'patch'> & { patch: string };

export default {
  async fetch(request: Request, env: CallerEnv): Promise<Response> {
    if (request.method !== 'POST') return new Response('ready');
    const { patch, ...rest } = (await request.json()) as CallerRequest;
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
    const token = await env.CREDENTIALS.token({ repositoryId, repository });
    return Response.json({ resolved, first, again, damaged, inspected, token });
  },
};
