import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, type KeyObject, randomBytes, verify } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CAPTURE } from '../../../swarm-sandbox/src/scripts.js';

export const APP_ID = '4711';
export const CLIENT_ID = 'Iv1.synthetic';
export const CLIENT_SECRET = randomBytes(20).toString('hex');
export const INSTALLATION = 77;
export const REPOSITORY_ID = 1001;

type Json = Record<string, unknown>;
interface Pull {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  state: string;
  merged_at: string | null;
  draft: boolean;
}
interface Issue {
  title: string;
  body: string | null;
  state: string;
  pull_request?: object;
}
/** What happens to one request instead of a normal answer. */
export type Fault = 'dropped' | 'lost' | (() => Response | undefined);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** GitHub's REST API as far as this Worker uses it. Git itself stores the objects and names them. */
export class FakeGitHub {
  readonly directory = mkdtempSync(join(tmpdir(), 'swarm-github-'));
  readonly remote = join(this.directory, 'remote.git');
  name = 'acme/shop';
  baseSha = '';
  installed = true;
  /** The account the installation is on. */
  account = { id: 900, type: 'Organization' };
  archived = false;
  suspended = false;
  selected = true;
  permissions: Record<string, string> = {
    contents: 'write',
    pull_requests: 'write',
    issues: 'read',
    checks: 'read',
    statuses: 'read',
    metadata: 'read',
  };
  /** Accounts by id, with their current login. */
  people = new Map([[501, 'ada']]);
  /** What each account may do here, by id. */
  roles = new Map([[501, 'write']]);
  /** Sign-ins a person finished on github.com, by code. */
  signIns = new Map<string, { userId: number; challenge: string; redirectUri: string }>();
  userTokens = new Map<string, number>();
  issuedUserTokens: string[] = [];
  issues = new Map<number, Issue>([[12, { title: 'Total is wrong', body: 'It adds twice.', state: 'open' }]]);
  pulls: Pull[] = [];
  /** Comments on issues; `app` is the App that wrote one, null for a person. */
  comments: { id: number; issue: number; body: string; app: number | null }[] = [];
  checkRuns: {
    id?: number;
    name: string;
    status: string;
    conclusion: string | null;
    output?: { title?: string | null; summary?: string | null; annotations_count?: number };
  }[] = [];
  annotations: { path: string; start_line: number; message: string }[] = [];
  /** The check runs of the base commit. */
  baseCheckRuns: FakeGitHub['checkRuns'] = [];
  statuses: { context: string; state: string }[] = [];
  /** `POST /repos/{owner}/{repo}/git/refs` and so on, in order. */
  requests: string[] = [];
  issuedTokens: { value: string; repositories: unknown; permissions: Json }[] = [];
  /** Called before every request. */
  fault: (label: string, index: number) => Fault | undefined = () => undefined;
  private readonly publicKey: KeyObject;

  constructor(privateKey: string, files: Record<string, string | Buffer>) {
    this.publicKey = createPublicKey(privateKey);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', this.remote]);
    const work = this.checkout('seed', files);
    this.git(['-C', work, 'add', '-A']);
    this.git(['-C', work, 'commit', '-qm', 'Start']);
    this.git(['-C', work, 'push', '-q', this.remote, 'HEAD:refs/heads/main']);
    this.baseSha = this.git(['-C', work, 'rev-parse', 'HEAD']);
  }

  close() {
    rmSync(this.directory, { recursive: true, force: true });
  }

  git(args: string[], input?: string | Buffer): string {
    return execFileSync('git', args, { input, env: GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] })
      .toString()
      .trim();
  }

  private store(args: string[], input?: string | Buffer): string {
    return this.git(['-C', this.remote, ...args], input);
  }

  private checkout(name: string, files: Record<string, string | Buffer>): string {
    const work = join(this.directory, name);
    execFileSync('git', ['init', '-q', '-b', 'main', work]);
    write(work, files);
    return work;
  }

  /** Adds a commit to the base branch as another person would. */
  advanceBase(file = 'other.txt'): string {
    const work = join(this.directory, `advance-${randomBytes(4).toString('hex')}`);
    this.git(['clone', '-q', this.remote, work]);
    write(work, { [file]: 'more\n' });
    this.git(['-C', work, 'add', '-A']);
    this.git(['-C', work, 'commit', '-qm', 'More']);
    this.git(['-C', work, 'push', '-q', 'origin', 'HEAD:main']);
    return this.git(['-C', work, 'rev-parse', 'HEAD']);
  }

  rewriteBase(): void {
    const tree = this.store(['rev-parse', `${this.baseSha}^{tree}`]);
    this.store(['update-ref', 'refs/heads/main', this.store(['commit-tree', tree, '-m', 'Rewritten'])]);
  }

  blobSha(content: string): string {
    return this.git(['hash-object', '--stdin'], content);
  }

  /** The patch that the sandbox saves after `edit` changed a checkout, and the tree it stands for. */
  change(edit: (work: string) => void): { patch: Uint8Array; sha256: string; tree: string } {
    const work = join(this.directory, `work-${randomBytes(4).toString('hex')}`);
    this.git(['clone', '-q', this.remote, work]);
    this.git(['-C', work, 'checkout', '-q', this.baseSha]);
    edit(work);
    const output = execFileSync('sh', ['-c', CAPTURE, 'sh', this.baseSha], {
      cwd: work,
      env: GIT_ENV,
      maxBuffer: 64 * 1024 * 1024,
    });
    this.git(['-C', work, 'add', '-A']);
    const patch = new Uint8Array(output);
    return {
      patch,
      sha256: createHash('sha256').update(patch).digest('hex'),
      tree: this.git(['-C', work, 'write-tree']),
    };
  }

  branches(): string[] {
    return this.store(['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n');
  }

  tree(ref: string): string {
    return this.store(['rev-parse', `${ref}^{tree}`]);
  }

  show(...args: string[]): string {
    return this.store(['show', ...args]);
  }

  /** Stands in for `fetch`. */
  send = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const label = `${request.method} ${url.pathname.replace(`/repos/${this.name}`, '')}`;
    this.requests.push(label);
    const fault = this.fault(label, this.requests.length - 1);
    if (fault === 'dropped') throw new TypeError('network');
    if (typeof fault === 'function') {
      const response = fault();
      if (response) return response;
    }
    const response = await this.answer(request, url);
    if (fault === 'lost') throw new TypeError('network');
    return response;
  };

  private async answer(request: Request, url: URL): Promise<Response> {
    try {
      const body = request.method === 'GET' ? {} : ((await request.json()) as Json);
      const accept = request.headers.get('accept');
      if (url.origin === 'https://github.com') {
        const answer = this.exchange(body);
        // The website answers with a form unless it is asked for plain JSON; the API's media types do not count.
        return accept === 'application/json' ? Response.json(answer) : new Response(new URLSearchParams(answer));
      }
      const raw = accept?.includes('raw') === true;
      const result = this.route(request.method, url, body, request.headers.get('authorization') ?? '', raw);
      if (result === null) return new Response(null, { status: 204 });
      if (result instanceof Buffer) return new Response(new Uint8Array(result));
      return Response.json(result, { status: request.method === 'POST' ? 201 : 200 });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return Response.json({ message: error.message }, { status: error.status });
    }
  }

  private route(
    method: string,
    url: URL,
    body: Json,
    authorization: string,
    raw: boolean,
  ): Json | Json[] | Buffer | null {
    const path = url.pathname;
    if (path === `/applications/${CLIENT_ID}/token`) {
      const expected = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
      if (method !== 'DELETE' || authorization !== expected) throw new HttpError(404, 'Not Found');
      if (!this.userTokens.delete(String(body.access_token))) throw new HttpError(422, 'Validation Failed');
      return null;
    }
    if (path === '/user') {
      const id = this.userTokens.get(authorization.replace('Bearer ', ''));
      if (!id) throw new HttpError(401, 'Bad credentials');
      return { id, login: this.people.get(id), email: 'ada@example.com' };
    }
    if (path === '/user/installations') {
      if (!this.userTokens.has(authorization.replace('Bearer ', ''))) throw new HttpError(401, 'Bad credentials');
      return { installations: this.installed ? [{ id: INSTALLATION }] : [] };
    }
    if (path === '/app') {
      this.checkApp(authorization);
      return { html_url: 'https://github.com/apps/agentkit-test' };
    }
    const installation = { id: INSTALLATION, suspended_at: this.suspended ? '2026-12-01T00:00:00Z' : null };
    if (path.startsWith('/app/') || path.endsWith('/installation') || path.startsWith('/users/')) {
      this.checkApp(authorization);
      if (path === `/users/${this.people.get(this.account.id)}/installation`) {
        if (!this.installed || this.account.type !== 'User') throw new HttpError(404, 'Not Found');
        return { ...installation, account: this.account };
      }
      if (path.startsWith('/users/')) throw new HttpError(404, 'Not Found');
      if (path === `/repos/${this.name}/installation`) {
        if (!this.installed || !this.selected) throw new HttpError(404, 'Not Found');
        return installation;
      }
      if (!this.installed || !path.startsWith(`/app/installations/${INSTALLATION}`)) {
        throw new HttpError(404, 'Not Found');
      }
      if (path.endsWith('/access_tokens')) return this.issueToken(body);
      return { ...installation, account: this.account, permissions: this.permissions };
    }
    const token = this.checkToken(authorization);
    const need = (name: string, level: 'read' | 'write') => {
      const granted = token.permissions[name];
      if (granted !== level && granted !== 'write') throw new HttpError(403, 'Resource not accessible by integration');
    };
    const account = /^\/user\/(\d+)$/.exec(path)?.[1];
    if (account) {
      const login = this.people.get(Number(account));
      if (!login) throw new HttpError(404, 'Not Found');
      return { id: Number(account), login };
    }
    const repository = {
      id: REPOSITORY_ID,
      full_name: this.name,
      default_branch: 'main',
      private: true,
      archived: this.archived,
    };
    if (path === '/installation/repositories') return { repositories: this.selected ? [repository] : [] };
    if (!this.selected || !path.startsWith(`/repos/${this.name}/`)) throw new HttpError(404, 'Not Found');
    const route = `${method} ${decodeURIComponent(path.slice(`/repos/${this.name}`.length))}`;
    const match = (pattern: RegExp) => pattern.exec(route)?.[1];

    const login = match(/^GET \/collaborators\/([\w-]+)\/permission$/);
    if (login) {
      const id = [...this.people].find(([, name]) => name.toLowerCase() === login.toLowerCase())?.[0];
      if (!id) throw new HttpError(404, 'Not Found');
      return { permission: this.roles.get(id) ?? 'none', user: { id, login: this.people.get(id) } };
    }
    const view = (comment: (typeof this.comments)[number]) => ({
      id: comment.id,
      body: comment.body,
      performed_via_github_app: comment.app === null ? null : { id: comment.app },
    });
    const listed = match(/^GET \/issues\/(\d+)\/comments$/);
    if (listed) {
      need('issues', 'read');
      if (!this.issues.has(Number(listed))) throw new HttpError(404, 'Not Found');
      const page = Number(url.searchParams.get('page') ?? 1);
      const all = this.comments.filter((comment) => comment.issue === Number(listed));
      return all.slice((page - 1) * 100, page * 100).map(view);
    }
    const written = match(/^POST \/issues\/(\d+)\/comments$/);
    if (written) {
      need('issues', 'write');
      if (!this.issues.has(Number(written))) throw new HttpError(404, 'Not Found');
      const comment = { id: 9000 + this.comments.length, issue: Number(written), body: String(body.body) };
      this.comments.push({ ...comment, app: Number(APP_ID) });
      return view({ ...comment, app: Number(APP_ID) });
    }
    const one = match(/^(?:GET|PATCH) \/issues\/comments\/(\d+)$/);
    if (one) {
      need('issues', method === 'PATCH' ? 'write' : 'read');
      const found = this.comments.find((comment) => comment.id === Number(one));
      if (!found) throw new HttpError(404, 'Not Found');
      if (method === 'PATCH') found.body = String(body.body);
      return view(found);
    }
    const issue = match(/^GET \/issues\/(\d+)$/);
    if (issue) {
      need('issues', 'read');
      const found = this.issues.get(Number(issue));
      if (!found) throw new HttpError(404, 'Not Found');
      return { ...found };
    }
    const annotated = match(/^GET \/check-runs\/(\d+)\/annotations$/);
    if (annotated) {
      need('checks', 'read');
      return this.annotations;
    }
    const checks = match(/^GET \/commits\/(\w+)\/check-runs$/);
    if (checks) {
      need('checks', 'read');
      const runs = checks === this.baseSha ? this.baseCheckRuns : this.checkRuns;
      return { total_count: runs.length, check_runs: runs.slice(0, 100) };
    }
    if (match(/^GET \/commits\/(\w+)\/status$/)) {
      need('statuses', 'read');
      return { total_count: this.statuses.length, statuses: this.statuses.slice(0, 100) };
    }
    if (route === 'GET /pulls') {
      need('pull_requests', 'read');
      const head = url.searchParams.get('head')?.split(':')[1];
      return this.pulls.filter((pull) => pull.head === head).map((pull) => this.pull(pull));
    }
    const number = match(/^GET \/pulls\/(\d+)$/);
    if (number) {
      need('pull_requests', 'read');
      const found = this.pulls.find((pull) => pull.number === Number(number));
      if (!found) throw new HttpError(404, 'Not Found');
      return this.pull(found);
    }
    if (route === 'POST /pulls') {
      need('pull_requests', 'write');
      return this.createPull(body);
    }

    need('contents', method === 'GET' ? 'read' : 'write');
    const object = (type: string, sha: string) => {
      if (!/^[0-9a-f]{40}$/.test(sha) || this.type(sha) !== type) throw new HttpError(404, 'Not Found');
      return sha;
    };
    const ref = match(/^GET \/git\/ref\/heads\/(.+)$/);
    if (ref) {
      if (!this.branches().includes(ref)) throw new HttpError(404, 'Not Found');
      return { ref: `refs/heads/${ref}`, object: { sha: this.store(['rev-parse', `refs/heads/${ref}`]) } };
    }
    const commit = match(/^GET \/git\/commits\/(\w+)$/);
    if (commit) return this.commit(object('commit', commit));
    const tree = match(/^GET \/git\/trees\/(\w+)$/);
    if (tree) {
      const rows = this.store(['ls-tree', '-z', object('tree', tree)]).split('\0');
      return { sha: tree, truncated: false, tree: rows.filter(Boolean).map(treeEntry) };
    }
    const blob = match(/^GET \/git\/blobs\/(\w+)$/);
    if (blob && raw) {
      return execFileSync('git', ['-C', this.remote, 'cat-file', 'blob', object('blob', blob)], {
        maxBuffer: 64 * 1024 * 1024,
      });
    }
    const range = /^GET \/compare\/(\w+)\.\.\.(\w+)$/.exec(route);
    if (range) return { status: this.compare(object('commit', range[1] ?? ''), object('commit', range[2] ?? '')) };
    if (route === 'POST /git/blobs') {
      return { sha: this.store(['hash-object', '-w', '--stdin'], Buffer.from(String(body.content), 'base64')) };
    }
    if (route === 'POST /git/trees') return { sha: this.createTree(body) };
    if (route === 'POST /git/commits') return { sha: this.createCommit(body) };
    const moved = match(/^PATCH \/git\/refs\/heads\/(.+)$/);
    if (moved) {
      need('contents', 'write');
      if (!this.branches().includes(moved)) throw new HttpError(422, 'Reference does not exist');
      const sha = object('commit', String(body.sha));
      const head = this.store(['rev-parse', `refs/heads/${moved}`]);
      if (body.force !== false) throw new Error('A push must never be forced');
      if (this.compare(head, sha) !== 'ahead') throw new HttpError(422, 'Update is not a fast forward');
      this.store(['update-ref', `refs/heads/${moved}`, sha]);
      return { ref: `refs/heads/${moved}`, object: { sha } };
    }
    if (route === 'POST /git/refs') {
      const name = String(body.ref).replace('refs/heads/', '');
      if (this.branches().includes(name)) throw new HttpError(422, 'Reference already exists');
      this.store(['update-ref', String(body.ref), object('commit', String(body.sha))]);
      return { ref: body.ref, object: { sha: body.sha } };
    }
    throw new Error(`The fake does not know ${route}`);
  }

  /** A person signs in on github.com and comes back with a code. */
  signInAs(userId: number, authorizeUrl: string): string {
    const { searchParams } = new URL(authorizeUrl);
    const code = randomBytes(10).toString('hex');
    this.signIns.set(code, {
      userId,
      challenge: searchParams.get('code_challenge') ?? '',
      redirectUri: searchParams.get('redirect_uri') ?? '',
    });
    return code;
  }

  /** GitHub answers 200 for a refused code too. */
  private exchange(body: Json): Record<string, string> {
    if (body.client_id !== CLIENT_ID) throw new HttpError(404, 'Not Found');
    if (body.client_secret !== CLIENT_SECRET) return { error: 'incorrect_client_credentials' };
    const signIn = this.signIns.get(String(body.code));
    this.signIns.delete(String(body.code));
    const challenge = createHash('sha256').update(String(body.code_verifier)).digest('base64url');
    if (!signIn || signIn.challenge !== challenge) return { error: 'bad_verification_code' };
    if (signIn.redirectUri !== body.redirect_uri) return { error: 'redirect_uri_mismatch' };
    const token = `ghu_${randomBytes(18).toString('hex')}`;
    this.userTokens.set(token, signIn.userId);
    this.issuedUserTokens.push(token);
    return { access_token: token, refresh_token: `ghr_${randomBytes(18).toString('hex')}`, expires_in: '28800' };
  }

  private checkApp(authorization: string): void {
    const [header = '', payload = '', signature = ''] = authorization.replace('Bearer ', '').split('.');
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const now = Date.now() / 1000;
    const signed = verify(
      'sha256',
      Buffer.from(`${header}.${payload}`),
      this.publicKey,
      Buffer.from(signature, 'base64url'),
    );
    if (!signed || claims.iss !== APP_ID || claims.iat > now || claims.exp < now || claims.exp - claims.iat > 600) {
      throw new HttpError(401, 'A JSON web token could not be decoded');
    }
  }

  private issueToken(body: Json): Json {
    if (this.suspended) throw new HttpError(403, 'This installation has been suspended');
    const [short] = this.name.split('/').slice(1);
    const wanted = (body.repository_ids as number[])?.[0] ?? (body.repositories as string[])?.[0];
    // Without a selection the token covers the installation; only a list of names may be that wide.
    const wide = wanted === undefined && Object.keys(body.permissions as Json).join() === 'metadata';
    if (!wide && (!this.selected || (wanted !== REPOSITORY_ID && wanted !== short))) {
      throw new HttpError(422, 'There is at least one repository that does not exist or is not accessible');
    }
    const permissions = body.permissions as Json;
    for (const [name, level] of Object.entries(permissions)) {
      if (this.permissions[name] !== level && this.permissions[name] !== 'write') {
        throw new HttpError(422, 'The permissions requested are not granted to this installation.');
      }
    }
    const value = `ghs_${randomBytes(18).toString('hex')}`;
    this.issuedTokens.push({ value, repositories: wanted, permissions });
    return { token: value, expires_at: new Date(Date.now() + 3_600_000).toISOString() };
  }

  private checkToken(authorization: string) {
    const token = this.issuedTokens.find(({ value }) => authorization === `Bearer ${value}`);
    if (!token || !this.installed) throw new HttpError(401, 'Bad credentials');
    if (this.suspended) throw new HttpError(403, 'This installation has been suspended');
    return token;
  }

  private type(sha: string): string | null {
    try {
      return this.store(['cat-file', '-t', sha]);
    } catch {
      return null;
    }
  }

  private commit(sha: string): Json {
    const [tree, parents = '', date] = this.store(['show', '-s', '--format=%T%n%P%n%cI', sha]).split('\n');
    return {
      sha,
      tree: { sha: tree },
      parents: parents
        .split(' ')
        .filter(Boolean)
        .map((parent) => ({ sha: parent })),
      message: this.store(['show', '-s', '--format=%B', sha]),
      committer: { date: new Date(date ?? '').toISOString().replace('.000Z', 'Z') },
    };
  }

  private compare(base: string, head: string): string {
    if (base === head) return 'identical';
    try {
      this.store(['merge-base', '--is-ancestor', base, head]);
      return 'ahead';
    } catch {
      return 'diverged';
    }
  }

  private createTree(body: Json): string {
    const index = join(this.directory, `index-${randomBytes(4).toString('hex')}`);
    const run = (args: string[], input?: string) =>
      execFileSync('git', ['-C', this.remote, ...args], { input, env: { ...GIT_ENV, GIT_INDEX_FILE: index } })
        .toString()
        .trim();
    run(['read-tree', String(body.base_tree)]);
    const entries = body.tree as { path: string; mode: string; sha?: string | null; content?: string }[];
    const rows = entries.map(({ path, mode, sha, content }) => {
      const id = content === undefined ? sha : this.store(['hash-object', '-w', '--stdin'], content);
      return id ? `${mode} ${id}\t${path}\0` : `0 ${'0'.repeat(40)}\t${path}\0`;
    });
    run(['update-index', '-z', '--index-info'], rows.join(''));
    return run(['write-tree']);
  }

  private createCommit(body: Json): string {
    const author = body.author as { name: string; email: string; date: string };
    return execFileSync(
      'git',
      ['-C', this.remote, 'commit-tree', String(body.tree), '-p', String((body.parents as string[])[0])],
      {
        input: String(body.message),
        env: {
          ...GIT_ENV,
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_AUTHOR_DATE: author.date,
          GIT_COMMITTER_NAME: author.name,
          GIT_COMMITTER_EMAIL: author.email,
          GIT_COMMITTER_DATE: author.date,
        },
      },
    )
      .toString()
      .trim();
  }

  private createPull(body: Json): Json {
    const head = String(body.head);
    if (!this.branches().includes(head)) throw new HttpError(422, 'Validation Failed');
    if (this.pulls.some((pull) => pull.head === head && pull.state === 'open')) {
      throw new HttpError(422, 'Validation Failed');
    }
    const pull: Pull = {
      number: 100 + this.pulls.length,
      title: String(body.title),
      body: String(body.body),
      head,
      base: String(body.base),
      state: 'open',
      merged_at: null,
      draft: body.draft === true,
    };
    this.pulls.push(pull);
    return this.pull(pull);
  }

  private pull(pull: Pull): Json {
    const sha = this.store(['rev-parse', `refs/heads/${pull.head}`]);
    return { ...pull, head: { ref: pull.head, sha, repo: { id: REPOSITORY_ID } }, base: { ref: pull.base } };
  }
}

/** Answers a Worker of another process, whose requests all come to one server. */
export function serve(github: FakeGitHub): RequestListener {
  return async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const host = incoming.url?.startsWith('/login/') ? 'github.com' : 'api.github.com';
    const response = await github.send(
      new Request(`https://${host}${incoming.url}`, {
        method: incoming.method ?? 'GET',
        headers: incoming.headers as Record<string, string>,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  };
}

const GIT_ENV = {
  PATH: process.env.PATH,
  HOME: tmpdir(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Someone',
  GIT_AUTHOR_EMAIL: 'someone@example.com',
  GIT_COMMITTER_NAME: 'Someone',
  GIT_COMMITTER_EMAIL: 'someone@example.com',
};

function treeEntry(row: string): Json {
  const [info = '', path = ''] = row.split('\t');
  const [mode, type, sha] = info.split(' ');
  return { path, mode, type, sha };
}

/** Writes files; a name that ends with `*` is executable, a value starting with `->` is a link. */
export function write(root: string, files: Record<string, string | Buffer>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name.replace(/\*$/, ''));
    rmSync(path, { force: true });
    mkdirSync(dirname(path), { recursive: true });
    if (typeof content === 'string' && content.startsWith('->')) symlinkSync(content.slice(2), path);
    else writeFileSync(path, content);
    if (name.endsWith('*')) chmodSync(path, 0o755);
  }
}
