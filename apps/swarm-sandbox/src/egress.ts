import { LOCKED_NPM, type RegistryCache, registryRead } from './registry-cache.js';

export const REPOSITORY_HOST = 'github.com';
/** What the package managers in the image use by default. */
export const PACKAGE_HOSTS: readonly string[] = [
  'registry.npmjs.org',
  'registry.yarnpkg.com',
  'pypi.org',
  'files.pythonhosted.org',
];

export interface EgressPolicy {
  /** Without an installation the repository is read without a credential, so it has to be public. */
  repository: { repositoryId: number; repository: string; installationId: number | null } | null;
  packages: boolean;
  /** Digest of the trusted partition, present only while installing immutable public archives. */
  cacheScope?: string;
  /** Trusted broker props, installed only for one command. Old workers see packages=false. */
  install?: { version: typeof LOCKED_NPM; attempt: string; expiresAt: number; pins: Record<string, string> };
}

/** Issues a read token for one repository of one installation, or throws. */
export interface RepositoryCredentials {
  /** Required to reopen a workspace. Older bindings can still serve a fresh checkout. */
  mayRestore?(target: { installationId: number; repositoryId: number }, repository: string): Promise<boolean>;
  token(target: { installationId: number; repositoryId: number }): Promise<string>;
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
  registry?: { version: string | undefined; store: () => Promise<RegistryCache> },
): Promise<Response> {
  const grant = policy.install;
  if (grant) {
    const denied = () => new Response('This install is not permitted', { status: 403 });
    if (
      !registry ||
      grant.version !== LOCKED_NPM ||
      registry.version !== LOCKED_NPM ||
      !grant.attempt ||
      !Number.isSafeInteger(grant.expiresAt) ||
      grant.expiresAt <= Date.now() ||
      !Object.hasOwn(grant.pins, request.url) ||
      !grant.pins[request.url]
    )
      return denied();
    // Time covers the cache and the entire body. Neither credential headers nor redirects reach a guest.
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<Response>((resolve) => {
      timer = setTimeout(
        () => {
          abort.abort();
          resolve(denied());
        },
        Math.min(15_000, grant.expiresAt - Date.now()),
      );
    });
    try {
      const safe = new Request(request, { signal: abort.signal });
      const response = await Promise.race([
        registryRead(safe, policy.cacheScope, send, registry.store, grant.pins[request.url]),
        expired,
      ]);
      return Date.now() < grant.expiresAt ? response : denied();
    } catch {
      return denied();
    } finally {
      clearTimeout(timer);
    }
  }
  const destination = classify(request, policy);
  if (!destination) return new Response('This workspace may not reach this address', { status: 403 });
  // Do not forward arbitrary package-manager configuration, cookies or custom auth headers.
  const headers = new Headers(destination === 'packages' ? undefined : request.headers);
  if (destination === 'packages') {
    for (const name of ['accept', 'range', 'if-none-match', 'if-modified-since']) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
  }
  headers.delete('authorization');
  headers.delete('cookie');
  if (destination !== 'packages' && destination.installationId !== null) {
    const { installationId, repositoryId } = destination;
    const token = await credentials?.token({ installationId, repositoryId }).catch(() => null);
    // Not sent without the credential instead: that would read something the approval does not name.
    if (!token) {
      console.warn('no read token for the repository; the request was refused');
      return new Response('This workspace may not read the repository', { status: 403 });
    }
    headers.set('authorization', `Basic ${btoa(`x-access-token:${token}`)}`);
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
  if (!policy.packages || !read || !PACKAGE_HOSTS.includes(host)) return null;
  if (host === 'pypi.org' && !pathname.startsWith('/simple/') && !pathname.startsWith('/pypi/')) return null;
  if (host === 'files.pythonhosted.org' && !pathname.startsWith('/packages/')) return null;
  return 'packages';
}
