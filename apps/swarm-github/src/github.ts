import { decodeUtf8, readAtMost } from './bytes.js';
import { Failure, type FailureReason } from './protocol.js';

const API = 'https://api.github.com';
const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Tokens live for an hour; one this close to its end is replaced. */
const TOKEN_MARGIN_MS = 5 * 60_000;
const MAX_CACHED_TOKENS = 500;

/** The least each kind of request needs. Every token is also limited to one repository. */
export const SCOPES = {
  clone: { contents: 'read' },
  read: { contents: 'read', issues: 'read', pull_requests: 'read' },
  status: { checks: 'read', statuses: 'read', pull_requests: 'read' },
  push: { contents: 'write' },
  propose: { contents: 'read', pull_requests: 'write' },
} as const satisfies Record<string, Record<string, 'read' | 'write'>>;
export type Scope = keyof typeof SCOPES;

/** What the installation has to grant before any work starts. */
const REQUIRED = {
  contents: 'write',
  pull_requests: 'write',
  issues: 'read',
  checks: 'read',
  statuses: 'read',
} as const;

export interface AppCredentials {
  appId: string;
  /** PEM, as GitHub offers it for download or converted to PKCS#8. */
  privateKey: string;
}

export interface Repository {
  id: number;
  /** `owner/name` as GitHub has it now, also after a rename. */
  name: string;
  defaultBranch: string;
}

export interface CallOptions {
  body?: unknown;
  raw?: boolean;
  /** What a status means for this request. Null returns null instead of failing. */
  on?: Record<number, FailureReason | null>;
}

/** GitHub's REST API as the App, or as one installation limited to one repository. */
export class GitHub {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private key: Promise<CryptoKey> | undefined;

  constructor(
    private readonly app: AppCredentials | null,
    private readonly send: (request: Request) => Promise<Response> = (request) => fetch(request),
  ) {}

  /**
   * Confirms with GitHub that the installation exists, is active, has its permissions and covers the
   * repository. Called before every write, so that a revoked grant ends the delivery at once.
   */
  async access(installationId: number, repository: number | string): Promise<Repository> {
    const installation = await this.asApp('GET', `/app/installations/${installationId}`, {
      on: { 404: 'installation_revoked' },
    });
    if (installation.suspended_at) throw new Failure('installation_suspended');
    const missing = Object.entries(REQUIRED).filter(([name, level]) => {
      const granted = installation.permissions?.[name];
      return granted !== 'write' && granted !== level;
    });
    if (missing.length > 0) {
      const list = missing.map(([name, level]) => `${name}: ${level}`).join(', ');
      throw new Failure('permission_missing', `The GitHub App lacks these permissions: ${list}`);
    }
    const page = await this.call(installationId, repository, 'read', 'GET', '/installation/repositories?per_page=100');
    const found = page.repositories?.find(
      (entry: { id: number; full_name: string }) =>
        entry.id === repository || entry.full_name.toLowerCase() === String(repository).toLowerCase(),
    );
    if (!found) throw new Failure('repository_not_selected');
    return { id: found.id, name: found.full_name, defaultBranch: found.default_branch };
  }

  /**
   * A read token for one repository, or null when the App has no access there. The sandbox then clones
   * without a token, which works for public repositories only.
   */
  async cloneToken(target: { repositoryId: number; repository: string }): Promise<string | null> {
    const path = target.repository.split('/').map(encodeURIComponent).join('/');
    try {
      // An App has at most one installation per account, so the repository decides which one it is.
      const installation = await this.asApp('GET', `/repos/${path}/installation`, {
        on: { 301: 'repository_not_selected', 404: 'repository_not_selected' },
      });
      return await this.token(installation.id, target.repositoryId, 'clone');
    } catch (error) {
      if (!(error instanceof Failure) || ['rate_limited', 'unavailable'].includes(error.reason)) throw error;
      console.warn('no clone token', error.reason);
      return null;
    }
  }

  async call(
    installationId: number,
    repository: number | string,
    scope: Scope,
    method: 'GET' | 'POST',
    path: string,
    options: CallOptions = {},
    // biome-ignore lint/suspicious/noExplicitAny: callers check the few fields they use.
  ): Promise<any> {
    const token = await this.token(installationId, repository, scope);
    try {
      return await this.request(`Bearer ${token}`, method, path, options);
    } catch (error) {
      if (error instanceof Failure && error.reason === 'installation_revoked') this.tokens.clear();
      throw error;
    }
  }

  private async token(installationId: number, repository: number | string, scope: Scope): Promise<string> {
    const key = `${installationId} ${repository} ${scope}`;
    const now = Date.now();
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt - TOKEN_MARGIN_MS > now) return cached.token;
    const selection =
      typeof repository === 'number'
        ? { repository_ids: [repository] }
        : { repositories: [repository.slice(repository.indexOf('/') + 1)] };
    const issued = await this.asApp('POST', `/app/installations/${installationId}/access_tokens`, {
      body: { ...selection, permissions: SCOPES[scope] },
      on: { 404: 'installation_revoked', 422: 'repository_not_selected' },
    });
    const expiresAt = Date.parse(issued.expires_at);
    if (typeof issued.token !== 'string' || Number.isNaN(expiresAt)) throw new Failure('unavailable');
    for (const [name, { expiresAt: end }] of this.tokens) if (end <= now) this.tokens.delete(name);
    if (this.tokens.size >= MAX_CACHED_TOKENS) this.tokens.clear();
    this.tokens.set(key, { token: issued.token, expiresAt });
    return issued.token;
  }

  // biome-ignore lint/suspicious/noExplicitAny: see `call`.
  private async asApp(method: 'GET' | 'POST', path: string, options: CallOptions): Promise<any> {
    if (!this.app) throw new Failure('not_configured');
    this.key ??= importPrivateKey(this.app.privateKey);
    const authorization = `Bearer ${await signAppToken(this.app.appId, await this.key)}`;
    return this.request(authorization, method, path, options, 'not_configured');
  }

  private async request(
    authorization: string,
    method: string,
    path: string,
    { body, raw, on = {} }: CallOptions,
    unauthorized: FailureReason = 'installation_revoked',
    // biome-ignore lint/suspicious/noExplicitAny: see `call`.
  ): Promise<any> {
    let response: Response;
    let content: Uint8Array | null;
    try {
      response = await this.send(
        new Request(API + path, {
          method,
          headers: {
            authorization,
            accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
            'user-agent': 'agentkit-swarm',
            'x-github-api-version': '2022-11-28',
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        }),
      );
      content = response.body ? await readAtMost(response.body, MAX_RESPONSE_BYTES) : new Uint8Array();
    } catch {
      throw new Failure('unavailable');
    }
    if (!content) throw new Failure('unavailable', 'The answer of GitHub is too large');
    if (response.ok && raw) return content;
    const answer = parse(content);
    if (response.ok) {
      if (answer === null || typeof answer !== 'object') throw new Failure('unavailable');
      return answer;
    }
    const message = String((answer as { message?: unknown } | null)?.message ?? '');
    const { status, headers } = response;
    const limited = headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after');
    if (status === 429 || (status === 403 && (limited || /rate limit/i.test(message)))) {
      throw new Failure('rate_limited', undefined, retryTime(headers));
    }
    // Only GitHub's fixed sentences are recognised; none of its text is passed on.
    if (status === 403 && /suspended/i.test(message)) throw new Failure('installation_suspended');
    if (status === 403 && /archived/i.test(message)) throw new Failure('refused');
    if (status === 422 && /permissions requested/i.test(message)) throw new Failure('permission_missing');
    const meaning = on[status];
    if (meaning === null) return null;
    if (meaning) throw new Failure(meaning);
    if (status === 401) throw new Failure(unauthorized);
    if (status === 403) throw new Failure('permission_missing');
    throw new Failure(status >= 400 && status < 500 && status !== 408 ? 'refused' : 'unavailable');
  }
}

function parse(content: Uint8Array): unknown {
  try {
    return JSON.parse(decodeUtf8(content) ?? '');
  } catch {
    return null;
  }
}

function retryTime(headers: Headers): number {
  const seconds = Number(headers.get('retry-after') ?? Number.NaN);
  const reset = Number(headers.get('x-ratelimit-reset') ?? Number.NaN);
  if (Number.isFinite(seconds)) return Date.now() + seconds * 1000;
  // GitHub asks to wait at least a minute when it names no time.
  return headers.get('x-ratelimit-remaining') === '0' && Number.isFinite(reset) ? reset * 1000 : Date.now() + 60_000;
}

async function signAppToken(appId: string, key: CryptoKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => base64Url(new TextEncoder().encode(JSON.stringify(value)));
  // One minute in the past allows for clock drift; GitHub accepts at most ten minutes.
  const content = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 480, iss: appId })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(content));
  return `${content}.${base64Url(new Uint8Array(signature))}`;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

/** GitHub hands out PKCS#1 keys, which WebCrypto cannot read, so those are wrapped as PKCS#8. */
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  try {
    const body = pem.replaceAll('\\n', '\n').replace(/-----[^-]+-----/g, '');
    const der = Uint8Array.from(atob(body.replace(/\s/g, '')), (char) => char.charCodeAt(0));
    const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
    const pkcs8 = pem.includes('BEGIN RSA PRIVATE KEY')
      ? derValue(0x30, [0x02, 0x01, 0x00, ...rsaAlgorithm, ...derValue(0x04, [...der])])
      : der;
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    return await crypto.subtle.importKey('pkcs8', new Uint8Array(pkcs8), algorithm, false, ['sign']);
  } catch {
    throw new Failure('not_configured');
  }
}

function derValue(tag: number, content: number[]): number[] {
  const { length } = content;
  if (length < 0x80) return [tag, length, ...content];
  return length < 0x100 ? [tag, 0x81, length, ...content] : [tag, 0x82, length >> 8, length & 0xff, ...content];
}
