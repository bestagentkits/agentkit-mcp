// The gateway the console smoke test uses for Swarm: the real app, API and console over a scripted
// in-memory runtime, so no provider, repository or payment system is ever reached. Bundled and
// started by console-smoke-swarm.mjs. A line on stdin lets every agent that waits go on.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { loadConsoleAssets } from '@agentkit-mcp/console';
import {
  createGatewayApp,
  createR2ArtifactStorage,
  createSwarmModule,
  DEFAULT_MODULES,
  parseConfig,
} from '@agentkit-mcp/core';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, MemoryArtifactStore, MemoryRunFiles, MemoryRunLive } from '@agentkit-mcp/swarm/testing';
import { SWARM_MODEL_PRESET } from '../packages/core/src/swarm/limits.ts';

function cloudflare(target, init) {
  const [, account, path] = target.pathname.match(/^\/client\/v4\/accounts\/([a-f0-9]{32})\/(.+)$/) ?? [];
  if (!account || new Headers(init?.headers).get('authorization') !== 'Bearer smoke-fixture')
    return new Response(null, { status: 403 });
  if (account === 'c'.repeat(32)) return new Response(null, { status: 503 });
  const workers = account === 'a'.repeat(32) ? ['smoke-one', 'smoke-two'] : ['smoke-only'];
  const result = (value) => Response.json({ success: true, result: value });
  if (path === 'workers/durable_objects/namespaces') {
    const namespaces = [
      ...workers.flatMap((script) => [
        { script, class: 'SwarmRun', id: `${script}-run` },
        { script, class: 'SwarmAgent', id: `${script}-agent` },
      ]),
      { script: 'isolate', class: 'SwarmSandbox', id: 'sandbox-id' },
    ];
    return Response.json({
      success: true,
      result: namespaces,
      result_info: { page: 1, per_page: 1000, count: namespaces.length, total_count: namespaces.length },
    });
  }
  if (path === 'containers/applications') return result([{ durable_objects: { namespace_id: 'sandbox-id' } }]);
  if (workers.some((name) => path === `workers/scripts/${name}/settings`)) {
    return result({
      bindings: [{ name: 'SANDBOX', type: 'service', entrypoint: 'SandboxService', service: 'isolate' }],
    });
  }
  return new Response(null, { status: 404 });
}

// The real save and connection test must never send the fixture to a provider.
const network = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const target = new URL(url instanceof Request ? url.url : url);
  if (target.hostname === 'api.cloudflare.com') return Promise.resolve(cloudflare(target, init));
  if (target.hostname === 'auth.openai.com') {
    if (target.pathname === '/api/accounts/deviceauth/usercode') {
      return Promise.resolve(Response.json({ device_auth_id: 'device-fixture', user_code: 'TEST-1234', interval: 5 }));
    }
    if (target.pathname === '/api/accounts/deviceauth/token') {
      return Promise.resolve(Response.json({ authorization_code: 'approved', code_verifier: 'verifier' }));
    }
    if (target.pathname === '/oauth/token') {
      const claims = { 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } };
      return Promise.resolve(
        Response.json({
          access_token: ['example', btoa(JSON.stringify(claims)), 'signature'].join('.'),
          refresh_token: 'refresh-fixture',
          expires_in: 3600,
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 400 }));
  }
  if (target.hostname === 'opencode.ai') {
    if (
      target.pathname === '/inference/go/v1/usage' &&
      new Headers(init?.headers).get('authorization') === 'Bearer smoke-go-fixture'
    ) {
      return Promise.resolve(Response.json({ usage: { rolling: { status: 'ok', percent: 50 } } }));
    }
    return Promise.resolve(new Response(null, { status: 401 }));
  }
  if (target.hostname === 'api.deepseek.com') {
    if (target.pathname === '/models' && new Headers(init?.headers).get('authorization') === 'Bearer smoke-fixture') {
      return Promise.resolve(Response.json({ data: [{ id: 'deepseek-flash' }] }));
    }
    return Promise.resolve(new Response(null, { status: 401 }));
  }
  return network(url, init);
};

const PATCH = `diff --git a/src/login.ts b/src/login.ts
--- a/src/login.ts
+++ b/src/login.ts
@@ -10,5 +10,5 @@ export function checkSession(session: Session, now: number): SessionState {
   const remaining = session.expiresAt - now;
-  if (remaining < 0) return 'expired';
+  if (remaining <= 0) return 'expired'; // The session ends at its last second, not one second after it, so both checks agree.
   return 'active';
 }`;
const REPORT = '212 passed\n<b>not markup</b> <img src=x onerror="window.__injected = true">\n';
/** What the coding agent hands over: code changes, text with markup, and one file too large to open. */
const CODE_FILES = [
  { kind: 'patch', mediaType: 'text/x-diff', content: Buffer.from(PATCH) },
  { kind: 'test_report', mediaType: 'text/plain', content: Buffer.from(REPORT) },
  { kind: 'log', mediaType: 'text/plain', content: Buffer.from('A line of the log.\n'.repeat(60_000)) },
];
/** A PDF, which is not text, and a file whose content is not what it claims to be. */
const REPORT_FILES = [
  { kind: 'file', mediaType: 'application/pdf', content: Buffer.from('%PDF-1.7\n\xff\x00\n%%EOF', 'latin1') },
  { kind: 'file', mediaType: 'image/png', content: Buffer.from('not a picture') },
  {
    kind: 'file',
    mediaType: 'application/json; name=sources.json',
    content: Buffer.from(
      JSON.stringify({
        sources: [
          { id: 'S1', url: 'https://example.com/sales', title: '<b>Sales report</b>', isRead: true, isCited: true },
          { id: 'S2', url: 'javascript:window.__injected = true', title: 'Not a web address' },
        ],
      }),
    ),
  },
];
const filesOf = (goal) => (goal.startsWith('Fix') ? CODE_FILES : goal.startsWith('Sum') ? REPORT_FILES : []);
const samples = new MemoryArtifactStore();
const handed = new Map();
for (const file of [...CODE_FILES, ...REPORT_FILES]) {
  handed.set(file, { do: 'artifact', artifact: await samples.put({ runId: 'sample', assignmentId: 'main' }, file) });
}

/**
 * Linked tasks of one run, one of them at work at a time: while the fourth works, others are done,
 * failed, blocked by the failed one, waiting for an answer, for money, for another task or their turn.
 */
const LINKED = [
  {
    id: 'issue-12',
    title: '#12 Show the total before paying',
    steps: [
      { do: 'say', text: 'Moved the total above the pay button.' },
      { do: 'model', worstMicros: 200_000, actualMicros: 120_000 },
      {
        do: 'effect',
        key: 'pr-12',
        capability: 'sandbox.exec',
        kind: 'pull_request',
        target: 'acme/shop',
        receipt: 'https://github.com/acme/shop/pull/21',
      },
      { do: 'finish', summary: 'The total is shown before the pay button.' },
    ],
  },
  {
    id: 'issue-13',
    title: '#13 Import the old price list',
    steps: [
      { do: 'model', worstMicros: 100_000, actualMicros: 80_000 },
      { do: 'fail', code: 'no_progress', message: 'No progress' },
    ],
  },
  {
    id: 'issue-14',
    title: '#14 Remove the unused discount codes',
    steps: [
      { do: 'say', text: 'Found 12 discount codes nobody used this year.' },
      { do: 'approval', requestId: 'codes', action: 'Delete 12 unused discount codes from the example data.' },
      { do: 'finish', summary: 'The unused discount codes are gone.' },
    ],
  },
  {
    id: 'issue-15',
    title: '#15 Rewrite the search',
    steps: [
      { do: 'model', worstMicros: 400_000, actualMicros: 200_000 },
      { do: 'finish', summary: 'Search finds products by any word.' },
    ],
  },
  {
    id: 'issue-16',
    title: '#16 Translate the checkout into Vietnamese and keep the long product names readable on small phones',
    steps: [
      { do: 'model', worstMicros: 50_000, actualMicros: 40_000 },
      { do: 'say', text: `\`\`\`diff\n${PATCH}\n\`\`\`` },
      {
        do: 'send',
        message: { id: 'wording', kind: 'finding', to: 'issue-20', text: 'Call it <b>checkout</b> everywhere.' },
      },
      { do: 'hang' },
      { do: 'finish', summary: 'The checkout is in Vietnamese too.' },
    ],
  },
  { id: 'issue-17', title: '#17 Update the help page', steps: [{ do: 'finish', summary: 'Help is up to date.' }] },
  { id: 'issue-18', title: '#18 Show old prices', dependsOn: ['issue-13'], steps: [] },
  { id: 'issue-19', title: '#19 Compare old and new prices', dependsOn: ['issue-18'], steps: [] },
  {
    id: 'issue-20',
    title: '#20 Announce the new checkout',
    dependsOn: ['issue-16', 'issue-12'],
    steps: [{ do: 'finish', summary: 'The announcement is ready.' }],
  },
];

/** Issues of a request: one is finished with a draft, one works until the person stops it, and one until it goes on. */
const HANDED_OVER = {
  30: [
    { do: 'model', worstMicros: 200_000, actualMicros: 150_000 },
    {
      do: 'effect',
      key: 'pr-30',
      capability: 'sandbox.exec',
      kind: 'pull_request',
      target: 'acme/shop',
      receipt: 'https://github.com/acme/shop/pull/30',
    },
    { do: 'finish', summary: 'The cart keeps its items.' },
  ],
  31: [{ do: 'say', text: 'Reading the receipt code.' }, { do: 'hang' }],
  40: [{ do: 'hang' }, { do: 'finish', summary: 'The address is checked.' }],
};

/** A coding agent that needs the person twice, one that ends at once, and one that works until it is stopped. */
const script = ({ goal, assignment }) =>
  LINKED.find(({ id }) => id === assignment.id)?.steps ??
  HANDED_OVER[assignment.target?.issue] ??
  (assignment.id === 'review' ? [{ do: 'finish', summary: 'The cart fix is sound.' }] : null) ??
  (goal.startsWith('Fix')
    ? [
        { do: 'say', text: 'Read the issue and the login code.' },
        { do: 'say', text: '<img src=x onerror="window.__injected = true"> <b>not markup</b>' },
        { do: 'model', worstMicros: 400_000, actualMicros: 250_000 },
        {
          do: 'checkpoint',
          checkpoint: {
            id: 'cp-1',
            baseSha: 'b'.repeat(40),
            imageDigest: null,
            patch: null,
            snapshotId: null,
            summary: 'The fix works locally.',
            createdAt: Date.now(),
          },
        },
        ...CODE_FILES.map((file) => handed.get(file)),
        { do: 'say', text: `\`\`\`diff\n${PATCH}\n\`\`\`` },
        { do: 'approval', requestId: 'publish', action: 'Open a draft pull request with this fix in acme/shop.' },
        { do: 'model', worstMicros: 900_000, actualMicros: 300_000 },
        { do: 'hang' },
        {
          do: 'effect',
          key: 'pr',
          // The capabilities a run gets do not include publishing yet; the link only needs the receipt.
          capability: 'sandbox.exec',
          kind: 'pull_request',
          target: 'acme/shop',
          receipt: 'https://github.com/acme/shop/pull/7',
        },
        {
          do: 'finish',
          summary: `Sessions now end at their last second. All 212 tests pass.\n\n\`\`\`diff\n${PATCH}\n\`\`\``,
        },
      ]
    : goal.startsWith('Sum')
      ? [...REPORT_FILES.map((file) => handed.get(file)), { do: 'finish', summary: 'Sales grew by 4 percent.' }]
      : [{ do: 'say', text: 'Comparing the first two providers.' }, { do: 'hang' }]);

const fake = createFakeRuntime({ sql: openNodeSyncSql(), script });
const outputs = new MemoryArtifactStore();
Object.defineProperty(fake.runtime, 'files', { value: new MemoryRunFiles({ runtime: fake.runtime, outputs }) });
const submit = fake.runtime.submit.bind(fake.runtime);
fake.runtime.submit = async (request) => {
  for (const file of filesOf(request.goal)) await outputs.put({ runId: request.runId, assignmentId: 'main' }, file);
  if (!request.goal.startsWith('Work through')) return submit(request);
  // More states at once than real requests reach, so that the page shows each of them.
  const [first] = request.assignments;
  const assignments = LINKED.map(({ id, title, dependsOn = [] }) => ({ ...first, id, title, dependsOn }));
  return submit({ ...request, assignments });
};
const objects = new Map();
const artifactStorage = createR2ArtifactStorage({
  put: async (key, value) => objects.set(key, new Uint8Array(value).slice()),
  get: async (key) => {
    const bytes = objects.get(key);
    return bytes
      ? { size: bytes.byteLength, body: new Response(bytes).body, arrayBuffer: async () => bytes.slice().buffer }
      : null;
  },
  delete: async (keys) => {
    for (const key of [keys].flat()) objects.delete(key);
  },
});
/** What the commands of an agent print: enough to scroll on the first read, and a line with every other. */
const live = new MemoryRunLive({ runtime: fake.runtime });
const readOutput = live.output.bind(live);
const printed = new Map();
live.output = (access, runId, assignmentId, cursor) => {
  const found = fake.runtime.workspace(access, runId, assignmentId);
  if (found.ok && found.key) {
    const buffer = live.workspace(found.key);
    const lines = printed.get(found.key);
    if (lines === undefined) buffer.begin(Date.now());
    const text =
      lines === undefined
        ? `<b>not markup</b> <img src=x onerror="window.__injected = true">\n${'checked one more file\n'.repeat(60)}`
        : `step ${lines}\n`;
    buffer.write(Buffer.from(text), Date.now());
    printed.set(found.key, (lines ?? 0) + 1);
  }
  return readOutput(access, runId, assignmentId, cursor);
};
Object.defineProperty(fake.runtime, 'live', { value: live });
setInterval(() => void fake.settle(), 100).unref();
/** What the person does with a preview; the agent's side of it is the line "preview" on stdin. */
const previewed = new Map();
Object.defineProperty(fake.runtime, 'previews', {
  value: {
    act: async (_access, runId, assignmentId, { action }) => {
      const attemptId = previewed.get(`${runId} ${assignmentId}`);
      if (!attemptId) return { ok: false, error: { code: 'state_conflict', message: 'This preview is closed' } };
      if (action === 'close') {
        previewed.delete(`${runId} ${assignmentId}`);
        fake.runtime.previewChanged(attemptId, { state: 'closed', reason: 'stopped' });
      }
      const entry = { label: 'smoke-label', grant: randomBytes(32).toString('hex'), expiresAt: Date.now() + 60_000 };
      return { ok: true, entry: action === 'open' ? entry : null };
    },
  },
});
createInterface({ input: process.stdin }).on('line', (line) => {
  if (line !== 'preview') return fake.executor.resume();
  for (const { dispatch } of fake.executor.attempts.values()) {
    if (!dispatch.goal.startsWith('Fix')) continue;
    previewed.set(`${dispatch.runId} ${dispatch.assignment.id}`, dispatch.attemptId);
    fake.runtime.previewChanged(dispatch.attemptId, { state: 'ready' });
  }
});

const people = { 'smoke-code': [101, 'smoke-person'], 'smoke-other': [102, 'smoke-other'] };
const ISSUE_TITLES = {
  30: 'The cart forgets its items',
  31: 'The receipt shows the wrong day <b>not markup</b> for every customer who paid shortly before midnight',
  32: 'Print the receipt',
  40: 'Check the address',
  41: 'Show the delivery date',
  42: 'Remember the last address',
  43: 'Explain the delivery date',
};
/** GitHub, for a person with two accounts. Its sign-in page is answered by the browser test. */
const github = {
  installUrl: async () => 'https://github.com/apps/swarm-fixture/installations/new',
  // Two pages, with enough names for the filter and one that has to wrap on a phone.
  repositories: async ({ cursor }) => {
    const name = (id) =>
      id === 1
        ? 'smoke-organization/a-repository-with-a-very-long-name-that-has-to-wrap-on-a-phone'
        : `smoke-person/project-${id}`;
    const ids = cursor ? [12, 13] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    return {
      ok: true,
      repositories: ids.map((id) => ({
        repositoryId: id,
        repository: name(id),
        private: id % 2 === 0,
        ready: id !== 2,
      })),
      next: cursor ? null : '1.1',
    };
  },
  authorizeUrl: async ({ state }) => ({ ok: true, url: `https://github.com/login/oauth/authorize?state=${state}` }),
  identify: async ({ code }) => {
    const [userId, login] = people[code] ?? [];
    return login ? { ok: true, userId, login } : { ok: false, reason: 'sign_in_failed', error: { message: 'Refused' } };
  },
  resolve: async ({ repository, issue, baseBranch }) => ({
    ok: true,
    installationId: 5,
    target: {
      provider: 'github',
      repositoryId: 7,
      repository,
      issue,
      baseBranch: baseBranch ?? 'main',
      baseSha: 'b'.repeat(40),
    },
    issue:
      issue === null
        ? null
        : { title: ISSUE_TITLES[issue] ?? 'Signed in too long', body: 'One second too long.', truncated: false },
  }),
  confirm: async () => ({ ok: true, repository: 'acme/shop', login: 'smoke-person' }),
};

/** The App as it is today: it may read issues, not comment on them. */
const githubStatus = {
  permitted: async () => ({ ok: true, permitted: false }),
  comment: async () => ({ ok: false, reason: 'permission_missing', error: { message: 'No' } }),
};

const config = parseConfig(process.env, { version: 'smoke' });
const swarm = createSwarmModule({
  runtime: fake.runtime,
  github,
  githubStatus,
  // No shipped model is approved for private work; the scripted one sends nothing anywhere.
  preset: { ...SWARM_MODEL_PRESET, approvedForPrivate: true },
});
const app = createGatewayApp({
  config,
  db: openNodeSqlite(':memory:'),
  modules: DEFAULT_MODULES.map((module) => (module.id === swarm.id ? swarm : module)),
  artifactStorage,
  consoleAssets: await loadConsoleAssets(),
});

createServer(async (request, response) => {
  const { method = 'GET', headers, url } = request;
  const body = method === 'GET' || method === 'HEAD' ? undefined : Readable.toWeb(request);
  const answer = await app.fetch(
    new Request(`http://${headers.host}${url}`, { method, headers, body, duplex: 'half' }),
  );
  response.writeHead(answer.status, [...answer.headers].flat());
  if (answer.body) Readable.fromWeb(answer.body).pipe(response);
  else response.end();
}).listen(Number(process.env.PORT), '127.0.0.1');
