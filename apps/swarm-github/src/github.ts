import { holdsSecret } from '@agentkit-mcp/swarm';
import { decodeUtf8, readAtMost } from './bytes.js';
import { blobSha, type TreeEntry } from './git-objects.js';
import { type CloneTarget, Failure, type FailureReason, type ReadPinnedRequest } from './protocol.js';

const API = 'https://api.github.com';
const SITE = 'https://github.com';
const TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Tokens live for an hour; one this close to its end is replaced. */
const TOKEN_MARGIN_MS = 5 * 60_000;
const MAX_CACHED_TOKENS = 500;

/** The least each kind of request needs. Every token is also limited to one repository. */
export const SCOPES = {
  // Names repositories and who may push to them, across an installation.
  list: { metadata: 'read' },
  clone: { contents: 'read' },
  read: { contents: 'read', issues: 'read', pull_requests: 'read' },
  status: { checks: 'read', statuses: 'read', pull_requests: 'read' },
  push: { contents: 'write' },
  propose: { contents: 'read', pull_requests: 'write' },
  // Not among the required permissions: without it no status comment is written and all else works.
  comment: { issues: 'write' },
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
  /** Only for the sign-in of a person. */
  clientId?: string | undefined;
  clientSecret?: string | undefined;
}

/** A GitHub account. The login can change hands, the id cannot. */
export interface Person {
  id: number;
  login: string;
}

export interface Repository {
  id: number;
  /** `owner/name` as GitHub has it now, also after a rename. */
  name: string;
  defaultBranch: string;
}

/** One repository as the settings page lists it. */
export interface ListedRepository {
  repositoryId: number;
  repository: string;
  private: boolean;
  /** False while the installation still lacks a permission that work needs. */
  ready: boolean;
}

/** Bounds for one page of the list, so that no call runs out of time or subrequests. */
const LIST_PAGE = 30;
const LIST_BUDGET = 40;
const LIST_INSTALLATIONS = 10;
/** More than a person belongs to; each page holds 100. */
const SIGN_IN_INSTALLATION_PAGES = 3;
/** A Worker keeps only this many connections open at once. */
const LIST_AT_ONCE = 6;

export interface CallOptions {
  body?: unknown;
  raw?: boolean;
  /** A partial review list could hide a superseding approval. Never follow a link from a response. */
  singlePage?: boolean;
  /** For an address outside the REST API, which knows other media types. */
  accept?: string;
  /** What a status means for this request. Null returns null instead of failing. */
  on?: Record<number, FailureReason | null>;
}

/** GitHub's REST API as the App, or as one installation limited to one repository. */
export class GitHub {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private key: Promise<CryptoKey> | undefined;
  private page: string | undefined;

  constructor(
    private readonly app: AppCredentials | null,
    private readonly send: (request: Request) => Promise<Response> = (request) => fetch(request),
  ) {}

  /**
   * Confirms with GitHub that the installation exists, is active, has its permissions and covers the
   * repository. Called before every write, so that a revoked grant ends the delivery at once.
   */
  async access(
    installationId: number,
    repository: number | string,
    scope: 'clone' | 'read' = 'read',
  ): Promise<Repository> {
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
    const page = await this.call(installationId, repository, scope, 'GET', '/installation/repositories?per_page=100');
    const found = page.repositories?.find(
      (entry: { id: number; full_name: string }) =>
        entry.id === repository || entry.full_name.toLowerCase() === String(repository).toLowerCase(),
    );
    if (!found) throw new Failure('repository_not_selected');
    return { id: found.id, name: found.full_name, defaultBranch: found.default_branch };
  }

  /** Walk the pinned git tree. The contents API can follow symlinks and does not attest every component. */
  async readPinned({ installationId, target, path }: ReadPinnedRequest): Promise<{ text: string }> {
    const { repository, repositoryId, baseSha } = target;
    const names = path.replace(/^(?:\.\/)+/, '').split('/');
    const invalid = (part: string) => !part || part === '.' || part === '..' || part.toLowerCase() === '.git';
    if (
      repository.split('/').some((part) => /^\.+$/.test(part)) ||
      !Number.isSafeInteger(repositoryId) ||
      names.some(invalid) ||
      names.length > 32 ||
      /[\\\p{Cc}\p{Cs}]/u.test(path)
    ) {
      throw new Failure('invalid_request', 'Expected a relative path to a regular file');
    }
    const root = `/repos/${repository}`;
    if (installationId === null) {
      const found = await this.request(null, 'GET', root, { on: { 404: 'repository_unavailable' } });
      if (
        found.private !== false ||
        found.id !== repositoryId ||
        found.full_name?.toLowerCase() !== repository.toLowerCase()
      )
        throw new Failure('repository_unavailable');
    } else {
      const found = await this.access(installationId, repositoryId, 'clone');
      if (found.name.toLowerCase() !== repository.toLowerCase()) throw new Failure('repository_not_selected');
    }
    const get = (kind: 'commits' | 'trees' | 'blobs', sha: string) => {
      if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) throw new Failure('unavailable');
      const url = `${root}/git/${kind}/${sha}`;
      const options: CallOptions = { raw: kind === 'blobs', on: { 404: 'base_missing' } };
      return installationId === null
        ? this.request(null, 'GET', url, options)
        : this.call(installationId, repositoryId, 'clone', 'GET', url, options);
    };
    const commit = await get('commits', baseSha);
    if (commit.sha !== baseSha) throw new Failure('unavailable');
    let sha = commit.tree?.sha;
    for (const [index, name] of names.entries()) {
      const tree = await get('trees', sha);
      if (tree.sha !== sha || tree.truncated !== false || !Array.isArray(tree.tree)) throw new Failure('unavailable');
      const entry = tree.tree.find((item: TreeEntry) => item.path === name);
      if (!entry) throw new Failure('file_missing');
      if (index + 1 < names.length) {
        if (entry.type !== 'tree' || entry.mode !== '040000') throw new Failure('invalid_request', 'Not a directory');
      } else {
        if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode))
          throw new Failure('invalid_request', 'Not a regular file');
        if (entry.size > MAX_RESPONSE_BYTES) throw new Failure('invalid_request', 'The file is too large');
      }
      sha = entry.sha;
    }
    const bytes: Uint8Array = await get('blobs', sha);
    if ((await blobSha(bytes)) !== sha) throw new Failure('unavailable');
    const text = decodeUtf8(bytes);
    if (text === null || text.includes('\0')) throw new Failure('invalid_request', 'Expected a UTF-8 text file');
    if (holdsSecret(text)) throw new Failure('secret_found', 'The file seems to contain a secret');
    return { text: text.replace(/^\uFEFF/, '') };
  }

  /** The App's own number, which GitHub puts on what the App wrote. */
  get appId(): number {
    return Number(this.app?.appId);
  }

  /** Whether the installation grants what a status comment needs. */
  async mayComment(installationId: number): Promise<boolean> {
    const installation = await this.asApp('GET', `/app/installations/${installationId}`, {
      on: { 404: 'installation_revoked' },
    });
    if (installation.suspended_at) throw new Failure('installation_suspended');
    return installation.permissions?.issues === 'write';
  }

  /** A read token for one repository of one installation. Without access there is none: the caller must stop. */
  async cloneToken({ installationId, repositoryId }: CloneTarget): Promise<string> {
    return this.token(installationId, repositoryId, 'clone');
  }

  /** A cached token alone says nothing about the current grant. Check both the installation and its selection. */
  async mayRestore({ installationId, repositoryId }: CloneTarget, repository: string): Promise<boolean> {
    try {
      const current = await this.access(installationId, repositoryId, 'clone');
      return current.name.toLowerCase() === repository.toLowerCase();
    } catch (error) {
      if (
        error instanceof Failure &&
        ['installation_revoked', 'installation_suspended', 'repository_not_selected', 'permission_missing'].includes(
          error.reason,
        )
      )
        return false;
      throw error;
    }
  }

  /**
   * One page of the repositories this person may push to where the App is installed. Only the
   * installations of this person are read: those GitHub named when they signed in, and the one on
   * their own account as it is now. The cursor names one by position and a page of its repositories;
   * `next` is null at the end.
   */
  async pushable(
    person: Person,
    installations: number[],
    cursor: string | null,
  ): Promise<{ repositories: ListedRepository[]; next: string | null }> {
    let [index = 0, page = 1] = (cursor ?? '0.1').split('.').map(Number);
    const repositories: ListedRepository[] = [];
    // A failing question about one's own account hides nothing else.
    const own = await this.asApp('GET', `/users/${encodeURIComponent(person.login)}/installation`, {
      on: { 404: null, 301: null },
    });
    const ids = [...new Set([...(own?.account?.id === person.id ? [Number(own.id)] : []), ...installations])];
    let login: string | undefined;
    let spent = 1;
    for (let visited = 0; visited < LIST_INSTALLATIONS && spent < LIST_BUDGET; visited += 1) {
      const id = ids[index];
      if (id === undefined) return { repositories, next: null };
      let full = false;
      try {
        const installation = await this.asApp('GET', `/app/installations/${id}`, { on: { 404: null } });
        spent += 1;
        if (installation && !installation.suspended_at) {
          const read = (path: string) => this.call(id, 'all', 'list', 'GET', path, { on: { 404: null, 301: null } });
          const found = await read(`/installation/repositories?per_page=${LIST_PAGE}&page=${page}`);
          // biome-ignore lint/suspicious/noExplicitAny: see `call`.
          const here: any[] = found?.repositories ?? [];
          spent += 2;
          full = here.length === LIST_PAGE;
          // Somebody's own account needs no question per repository: all of it is theirs.
          const theirs = installation.account?.id === person.id && installation.account?.type === 'User';
          if (!theirs && here.length > 0 && login === undefined) {
            const account = await read(`/user/${person.id}`);
            if (account?.id === person.id && typeof account.login === 'string') login = account.login;
          }
          const may = async (name: string): Promise<boolean> => {
            if (theirs) return true;
            if (login === undefined) return false;
            spent += 1;
            try {
              const answer = await read(`/repos/${name}/collaborators/${encodeURIComponent(login)}/permission`);
              return answer?.user?.id === person.id && ['admin', 'write'].includes(answer.permission);
            } catch (error) {
              // GitHub may block a single repository; the others still count.
              if (error instanceof Failure && ['permission_missing', 'refused'].includes(error.reason)) return false;
              throw error;
            }
          };
          const ready = Object.entries(REQUIRED).every(([name, level]) => {
            const granted = installation.permissions?.[name];
            return granted === level || granted === 'write';
          });
          const usable = here.filter((repository) => !repository.archived && !repository.disabled);
          for (let at = 0; at < usable.length; at += LIST_AT_ONCE) {
            const batch = usable.slice(at, at + LIST_AT_ONCE);
            const allowed = await Promise.all(batch.map((repository) => may(repository.full_name)));
            for (const [place, repository] of batch.entries()) {
              if (!allowed[place]) continue;
              repositories.push({
                repositoryId: repository.id,
                repository: repository.full_name,
                private: repository.private === true,
                ready,
              });
            }
          }
        }
      } catch (error) {
        // An installation that went away or refuses us hides only itself.
        const skipped: FailureReason[] = [
          'installation_revoked',
          'installation_suspended',
          'permission_missing',
          'repository_not_selected',
          'refused',
        ];
        if (!(error instanceof Failure) || !skipped.includes(error.reason)) throw error;
        full = false;
      }
      if (full) page += 1;
      else {
        index += 1;
        page = 1;
      }
    }
    return { repositories, next: index < ids.length ? `${index}.${page}` : null };
  }

  /** The installation that covers a repository. An App has at most one per account. */
  async installationOf(repository: string): Promise<number> {
    const path = repository.split('/').map(encodeURIComponent).join('/');
    const installation = await this.asApp('GET', `/repos/${path}/installation`, {
      on: { 301: 'repository_not_selected', 404: 'repository_not_selected' },
    });
    return installation.id;
  }

  /**
   * The person when they may push to this repository now, else null. GitHub answers for a login, so the
   * id in its answer decides: a login that somebody else took over does not count.
   */
  async collaborator(installationId: number, repository: Repository, userId: number): Promise<Person | null> {
    const read = (path: string) =>
      this.call(installationId, repository.id, 'read', 'GET', path, { on: { 404: null, 301: null } });
    const account = await read(`/user/${userId}`);
    if (account?.id !== userId || typeof account.login !== 'string') return null;
    const login = encodeURIComponent(account.login);
    const found = await read(`/repos/${repository.name}/collaborators/${login}/permission`);
    if (found?.user?.id !== userId || !['admin', 'write'].includes(found.permission)) return null;
    return { id: userId, login: found.user.login };
  }

  authorizeUrl(state: string, codeChallenge: string, redirectUri: string): string {
    const url = new URL('/login/oauth/authorize', SITE);
    url.search = new URLSearchParams({
      client_id: this.signIn().clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return url.href;
  }

  /** Trades the code of a sign-in for the person. The token stays in this method and is given back. */
  async identify(
    code: string,
    codeVerifier: string,
    redirectUri: string,
  ): Promise<Person & { installations?: number[] }> {
    const { clientId, clientSecret } = this.signIn();
    const answer = await this.request(null, 'POST', `${SITE}/login/oauth/access_token`, {
      body: {
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      },
      // Without exactly this, GitHub answers with a form instead of JSON.
      accept: 'application/json',
      on: { 404: 'not_configured' },
    });
    if (['incorrect_client_credentials', 'redirect_uri_mismatch'].includes(answer.error)) {
      throw new Failure('not_configured');
    }
    if (typeof answer.access_token !== 'string') throw new Failure('sign_in_failed');
    try {
      const person = await this.request(`Bearer ${answer.access_token}`, 'GET', '/user', {}, 'sign_in_failed');
      if (!Number.isSafeInteger(person.id) || typeof person.login !== 'string') throw new Failure('unavailable');
      const installations = await this.installationsOf(`Bearer ${answer.access_token}`);
      return { id: person.id, login: person.login, ...(installations && { installations }) };
    } finally {
      await this.giveBack(answer.access_token, clientId, clientSecret);
    }
  }

  /** The installations of this App the person has a part in. Only their token can tell; null if it does not. */
  private async installationsOf(authorization: string): Promise<number[] | null> {
    const ids: number[] = [];
    try {
      for (let page = 1; page <= SIGN_IN_INSTALLATION_PAGES; page += 1) {
        const found = await this.request(authorization, 'GET', `/user/installations?per_page=100&page=${page}`, {});
        if (!Array.isArray(found?.installations)) return null;
        for (const { id } of found.installations) if (Number.isSafeInteger(id)) ids.push(id);
        if (found.installations.length < 100) break;
      }
    } catch {
      return null;
    }
    return ids;
  }

  /** Where a person installs the App or adds a repository to it, or null when GitHub does not say. */
  async installUrl(): Promise<string | null> {
    try {
      this.page ??= String((await this.asApp('GET', '/app', {})).html_url);
    } catch {
      return null;
    }
    return /^https:\/\/github\.com\/(apps|github-apps)\/[\w-]+$/.test(this.page)
      ? `${this.page}/installations/new`
      : null;
  }

  private signIn(): { clientId: string; clientSecret: string } {
    const { clientId, clientSecret } = this.app ?? {};
    if (!clientId || !clientSecret) throw new Failure('not_configured');
    return { clientId, clientSecret };
  }

  /** The answer is already known, so a token that GitHub does not take back only runs out by itself. */
  private async giveBack(token: string, clientId: string, clientSecret: string): Promise<void> {
    const authorization = `Basic ${btoa(`${clientId}:${clientSecret}`)}`;
    const path = `/applications/${encodeURIComponent(clientId)}/token`;
    try {
      await this.request(authorization, 'DELETE', path, { body: { access_token: token } });
    } catch {
      console.warn('the sign-in token was not revoked');
    }
  }

  async call(
    installationId: number,
    repository: number | string,
    scope: Scope,
    method: 'GET' | 'POST' | 'PATCH',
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
      repository === 'all' && scope === 'list'
        ? {}
        : typeof repository === 'number'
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
    authorization: string | null,
    method: string,
    path: string,
    { body, raw, accept, singlePage, on = {} }: CallOptions,
    unauthorized: FailureReason = 'installation_revoked',
    // biome-ignore lint/suspicious/noExplicitAny: see `call`.
  ): Promise<any> {
    let response: Response;
    let content: Uint8Array | null;
    try {
      response = await this.send(
        new Request(new URL(path, API), {
          method,
          headers: {
            ...(authorization ? { authorization } : {}),
            accept: accept ?? (raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json'),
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
    if (response.status === 204) return null;
    const answer = parse(content);
    if (response.ok) {
      if (answer === null || typeof answer !== 'object') throw new Failure('unavailable');
      if (singlePage && response.headers.has('link')) return null;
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
