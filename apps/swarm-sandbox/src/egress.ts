export const REPOSITORY_HOST = 'github.com';
/** What the package managers in the image use by default. */
export const PACKAGE_HOSTS: readonly string[] = ['registry.npmjs.org', 'registry.yarnpkg.com'];

export interface EgressPolicy {
  repository: { repositoryId: number; repository: string } | null;
  packages: boolean;
}

/** Issues a read token for one repository, or null for anonymous access. */
export interface RepositoryCredentials {
  token(target: { repositoryId: number; repository: string }): Promise<string | null>;
}

/**
 * Everything a workspace may send out. A host without a rule never gets here: the container has no
 * network of its own. The token is added on this side, so the container can neither read nor leak it.
 */
export async function forward(
  request: Request,
  policy: EgressPolicy,
  credentials: RepositoryCredentials | undefined,
  send: (request: Request) => Promise<Response>,
): Promise<Response> {
  const destination = classify(request, policy);
  if (!destination) return new Response('This workspace may not reach this address', { status: 403 });
  const headers = new Headers(request.headers);
  headers.delete('authorization');
  headers.delete('cookie');
  if (destination !== 'packages') {
    const token = await credentials?.token(destination);
    if (token) headers.set('authorization', `Basic ${btoa(`x-access-token:${token}`)}`);
  }
  // A redirect goes back to the container, where its target has to pass these rules again.
  return send(new Request(request, { headers, redirect: 'manual' }));
}

function classify(request: Request, policy: EgressPolicy): 'packages' | EgressPolicy['repository'] {
  const { protocol, host, pathname, search } = new URL(request.url);
  if (protocol !== 'https:') return null;
  if (host === REPOSITORY_HOST && policy.repository) {
    const git = `/${policy.repository.repository}.git`;
    const discover = request.method === 'GET' && pathname === `${git}/info/refs`;
    const fetchPack = request.method === 'POST' && pathname === `${git}/git-upload-pack`;
    const allowed = (discover && search === '?service=git-upload-pack') || (fetchPack && search === '');
    return allowed ? policy.repository : null;
  }
  const read = request.method === 'GET' || request.method === 'HEAD';
  return policy.packages && read && PACKAGE_HOSTS.includes(host) ? 'packages' : null;
}
