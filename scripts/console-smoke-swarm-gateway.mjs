// The gateway the console smoke test uses for Swarm: the real app, API and console over a scripted
// in-memory runtime, so no provider, repository or payment system is ever reached. Bundled and
// started by console-smoke-swarm.mjs. A line on stdin lets every agent that waits go on.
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
import { createFakeRuntime, MemoryArtifactStore, MemoryRunFiles } from '@agentkit-mcp/swarm/testing';
import { SWARM_MODEL_PRESET } from '../packages/core/src/swarm/limits.ts';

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
];
const filesOf = (goal) => (goal.startsWith('Fix') ? CODE_FILES : goal.startsWith('Sum') ? REPORT_FILES : []);
const samples = new MemoryArtifactStore();
const handed = new Map();
for (const file of [...CODE_FILES, ...REPORT_FILES]) {
  handed.set(file, { do: 'artifact', artifact: await samples.put({ runId: 'sample', assignmentId: 'main' }, file) });
}

/** A coding agent that needs the person twice, one that ends at once, and one that works until it is stopped. */
const script = ({ goal }) =>
  goal.startsWith('Fix')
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
      : [{ do: 'say', text: 'Comparing the first two providers.' }, { do: 'hang' }];

const fake = createFakeRuntime({ sql: openNodeSyncSql(), script });
const outputs = new MemoryArtifactStore();
Object.defineProperty(fake.runtime, 'files', { value: new MemoryRunFiles({ runtime: fake.runtime, outputs }) });
const submit = fake.runtime.submit.bind(fake.runtime);
fake.runtime.submit = async (request) => {
  for (const file of filesOf(request.goal)) await outputs.put({ runId: request.runId, assignmentId: 'main' }, file);
  return submit(request);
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
setInterval(() => void fake.settle(), 100).unref();
createInterface({ input: process.stdin }).on('line', () => fake.executor.resume());

const people = { 'smoke-code': [101, 'smoke-person'], 'smoke-other': [102, 'smoke-other'] };
/** GitHub, for a person with two accounts. Its sign-in page is answered by the browser test. */
const github = {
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
    issue: issue === null ? null : { title: 'Signed in too long', body: 'One second too long.', truncated: false },
  }),
  confirm: async () => ({ ok: true, repository: 'acme/shop', login: 'smoke-person' }),
};

const config = parseConfig(process.env, { version: 'smoke' });
const swarm = createSwarmModule({
  runtime: fake.runtime,
  github,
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
