// The gateway the console smoke test uses for Swarm: the real app, API and console over a scripted
// in-memory runtime, so no provider, repository or payment system is ever reached. Bundled and
// started by console-smoke-swarm.mjs. A line on stdin lets every agent that waits go on.
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { loadConsoleAssets } from '@agentkit-mcp/console';
import { createGatewayApp, createSwarmModule, DEFAULT_MODULES, parseConfig } from '@agentkit-mcp/core';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime } from '@agentkit-mcp/swarm/testing';

const PATCH = `diff --git a/src/login.ts b/src/login.ts
--- a/src/login.ts
+++ b/src/login.ts
@@ -10,5 +10,5 @@ export function checkSession(session: Session, now: number): SessionState {
   const remaining = session.expiresAt - now;
-  if (remaining < 0) return 'expired';
+  if (remaining <= 0) return 'expired'; // The session ends at its last second, not one second after it, so both checks agree.
   return 'active';
 }`;
const artifact = (id, kind, bytes) => ({
  do: 'artifact',
  artifact: { id, kind, mediaType: 'text/plain', bytes, sha256: 'a'.repeat(64) },
});

/** A coding agent that needs the person twice, and a research agent that works until it is stopped. */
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
        artifact('patch-1', 'patch', PATCH.length),
        artifact('tests-1', 'test_report', 18_400),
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
    : [{ do: 'say', text: 'Comparing the first two providers.' }, { do: 'hang' }];

const fake = createFakeRuntime({ sql: openNodeSyncSql(), script });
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
const swarm = createSwarmModule({ runtime: fake.runtime, github });
const app = createGatewayApp({
  config,
  db: openNodeSqlite(':memory:'),
  modules: DEFAULT_MODULES.map((module) => (module.id === swarm.id ? swarm : module)),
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
