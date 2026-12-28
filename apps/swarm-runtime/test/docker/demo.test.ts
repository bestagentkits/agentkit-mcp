import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRuntimeClient,
  DEEPSEEK_PRICE_VERSION,
  isPurged,
  isTerminalRunState,
  type Result,
  type RunAccess,
  type RunRequest,
  type RunSnapshot,
  type SwarmEvent,
} from '@agentkit-mcp/swarm';
import { exampleAssignment, exampleRun } from '@agentkit-mcp/swarm/testing';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import {
  APP_ID,
  CLIENT_ID,
  CLIENT_SECRET,
  FakeGitHub,
  INSTALLATION,
  REPOSITORY_ID,
  serve,
} from '../../../swarm-github/test/support/fake-github.js';
import { docker, type Stack, searchContainer, startStack, until } from '../../../swarm-sandbox/test/docker/stack.js';
import { FILES } from '../../../swarm-sandbox/test/docker/upstream.js';

const key = randomBytes(48).toString('base64');
const access = {
  as: 'client',
  principal: { owner: 'owner-1', clientId: 'client-1', grantId: 'grant-1' },
} satisfies RunAccess;
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const APP_KEY = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const github = new FakeGitHub(APP_KEY, FILES);
const api = createServer(serve(github));
let stack: Stack;

beforeAll(async () => {
  const classes = ['DemoRun', 'DemoAgent'];
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const caller = {
    main: fileURLToPath(new URL('./runtime-worker.ts', import.meta.url)),
    compatibility_flags: ['nodejs_compat'],
    durable_objects: {
      bindings: ['SWARM_RUN', 'SWARM_AGENT'].map((name, i) => ({ name, class_name: classes[i] })),
    },
    migrations: [{ tag: 'v1', new_sqlite_classes: classes }],
    vars: { SWARM_RUNTIME_KEY: key, DEEPSEEK_API_KEY: ['synthetic', 'provider', 'key'].join('-') },
  };
  stack = await startStack(caller, {
    main: fileURLToPath(new URL('../../../swarm-github/test/support/github-worker.ts', import.meta.url)),
    vars: {
      UPSTREAM: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
      GITHUB_APP_ID: APP_ID,
      GITHUB_APP_PRIVATE_KEY: APP_KEY,
      GITHUB_APP_CLIENT_ID: CLIENT_ID,
      GITHUB_APP_CLIENT_SECRET: CLIENT_SECRET,
    },
    repository: {
      name: github.name,
      directory: github.remote,
      allows: (authorization) =>
        github.issuedTokens.some(
          ({ value, permissions }) => permissions.contents === 'read' && authorization === `Basic ${basic(value)}`,
        ),
    },
  });
});
afterAll(async () => {
  await stack?.close();
  api.closeAllConnections();
  api.close();
  github.close();
});

afterEach(async () => {
  await until(() => stack.workspaces({ stopped: true }).length === 0).catch(() => {
    const left = stack.workspaces({ stopped: true });
    // One failure must not fail the tests after it.
    docker('rm', '-f', ...left);
    throw new Error(`${left.length} container(s) left after the run`);
  });
});

test('an agent finds the failing test, repairs the code and leaves a patch that passes elsewhere', async () => {
  const time = stopwatch('full run');
  const { runId } = await submit();
  const run = await finished(runId);
  time('completed');
  expect(run.assignments[0]).toMatchObject({ attempts: 1, summary: expect.stringContaining('npm test passes') });
  expect(run.spend).toMatchObject({ heldMicros: 0, unknownMicros: 0 });
  expect(run.spend.actualMicros).toBeGreaterThan(0);
  const types = (await events(runId)).map(({ type }) => type);
  expect(types).toEqual(expect.arrayContaining(['attempt.started', 'artifact.saved', 'checkpoint.saved']));
  await expectRepair(run);
  await noWorkspaceLeft();
  time('container gone');
});

test('a run goes on without its client, and a new client reads on where the old one stopped', async () => {
  const time = stopwatch('client disconnect');
  const leaving = new AbortController();
  const old = client((request) => fetch(request, { signal: leaving.signal }));
  const { runId } = await submit('', old);
  let seen: SwarmEvent[] = [];
  await until(async () => {
    seen = must(await old.events(access, runId, { after: 0, limit: 200 })).events;
    return stack.workspaces().length > 0;
  });
  const reading = old.events(access, runId, { after: 0, limit: 200 });
  leaving.abort();
  expect(await reading).toMatchObject({ ok: false });
  time('client gone');
  // Nobody asks the runtime for anything until the work is done.
  await noWorkspaceLeft();
  time('container gone');

  const run = await finished(runId);
  const rest = await events(runId, seen.at(-1)?.seq ?? 0);
  expect(seen.length).toBeGreaterThan(0);
  expect(rest.length).toBeGreaterThan(0);
  expect([...seen, ...rest].map(({ seq }) => seq)).toEqual(Array.from({ length: run.lastSeq }, (_, i) => i + 1));
  await expectRepair(run);
});

test('an agent that is reset finds its container again and pays for no answer twice', async () => {
  const time = stopwatch('agent reset');
  const { runId } = await submit('Then run `sleep 20` for 25 seconds at most.');
  const container = await running('sleep 20');
  const opened = origins().length;
  time('reset');
  await demo(runId, 'reset');
  await until(() => origins().length > opened, 60_000);
  time('workspace opened again');
  expect(origins().slice(opened)).toEqual(['attached']);
  expect(stack.workspaces()).toEqual([container]);
  const run = await finished(runId);
  time('completed');
  expect(run.assignments[0]?.attempts).toBe(1);
  expect(run.spend).toMatchObject({ heldMicros: 0, unknownMicros: 0 });
  await expectRepair(run);
});

test('a run continues from its patch after everything was restarted', async () => {
  const time = stopwatch('stack restart');
  const { runId } = await submit('Then run `sleep 20` for 25 seconds at most.');
  const container = await running('sleep 20');
  const opened = origins().length;
  time('restart');
  await stack.restart();
  time('stack up');
  const run = await finished(runId);
  time('completed');
  expect(origins()[opened]).toBe('patch');
  expect(run.assignments[0]?.attempts).toBe(1);
  expect(stack.workspaces({ stopped: true })).not.toContain(container);
  await expectRepair(run);
});

test('cancelling ends a long command and its container', async () => {
  const time = stopwatch('cancel');
  const { runId } = await submit('Then run `sleep 8888` for 600 seconds at most.');
  await running('sleep 8888');
  time('cancel');
  await command(runId, 'cancel');
  const run = await settled(runId);
  time('cancelled');
  expect(run.state).toBe('cancelled');
  await noWorkspaceLeft();
  time('container gone');
  await expectRepair(run);
});

test('a pause stops the container, and a resume brings all files back', async () => {
  const time = stopwatch('pause');
  const { runId } = await submit('Then run `echo unsaved > note.txt; sleep 8888` for 600 seconds at most.');
  await running('sleep 8888');
  const opened = origins().length;
  time('pause');
  await command(runId, 'pause');
  // The run is paused at once; its assignment only when the work is saved and the container is gone.
  await until(async () => (await inspect(runId)).assignments[0]?.state === 'paused', 60_000);
  time('paused');
  expect(stack.workspaces()).toEqual([]);
  await command(runId, 'resume');
  const run = await finished(runId);
  time('completed');
  expect(origins()[opened]).toBe('parked');
  expect(run.assignments[0]?.attempts).toBe(1);
  expect(await patchOf(run)).toContain('+unsaved');
});

test('a pause that is taken back at once does not disturb the work', async () => {
  const time = stopwatch('pause and resume at once');
  const { runId } = await submit('Then run `echo unsaved > note.txt; sleep 8888` for 600 seconds at most.');
  await running('sleep 8888');
  time('pause and resume');
  await command(runId, 'pause');
  await command(runId, 'resume');
  const run = await finished(runId);
  time('completed');
  expect(run.assignments[0]?.attempts).toBe(1);
  expect(await patchOf(run)).toContain('+unsaved');
});

test('an agent uses an attached file, its patch is fetched, and a deletion leaves nothing to read', async () => {
  const time = stopwatch('files and deletion');
  const { files } = client();
  if (!files) throw new Error('unreachable');
  const words = `Notice ${randomUUID()}`;
  const content = Buffer.from(`${words}\n`);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const input = { id: 'notice', name: 'notice.txt', mediaType: 'text/plain', bytes: content.byteLength, sha256 };
  const runId = `swr_${randomUUID()}`;
  must(await files.putInput(access.principal, runId, input, content));
  await submit('', client(), { runId, inputs: [input] });
  const run = await finished(runId);
  time('completed');
  expect(await patchOf(run)).toContain(`+${words}`);
  await expectRepair(run);
  expect(JSON.stringify(await events(runId))).not.toContain(words);
  const attemptId = await (await demo(runId, 'attempt')).text();
  const stored = async () => (await demo(runId, `stored/${attemptId}`)).text();
  expect(await stored()).toContain(words);

  let evidence = must(await files.purge(access, runId)).evidence;
  await until(async () => {
    evidence = must(await files.purge(access, runId)).evidence;
    return isPurged(evidence);
  }, 120_000);
  time('deleted');
  const deleted = { state: 'deleted' };
  expect(evidence.areas).toMatchObject({ workspace: deleted, snapshots: deleted, files: deleted, history: deleted });
  // The runtime says so only once it is true.
  expect(stack.workspaces({ stopped: true })).toEqual([]);
  const patch = run.assignments[0]?.checkpoint?.patch?.id ?? '';
  expect(await files.readFile(access, runId, patch)).toMatchObject({ ok: false, error: { code: 'not_found' } });
  expect(await client().inspect(access, runId)).toMatchObject({ ok: false, error: { code: 'expired' } });
  const left = await stored();
  for (const text of [words, 'notice.txt', 'src/add.js', 'Make the failing test pass'])
    expect(left).not.toContain(text);
  expect(stack.log()).not.toContain(words);
});

test('an approved request ends as one draft pull request, and no credential gets near the agent', async () => {
  const time = stopwatch('draft pull request');
  const assignment = exampleAssignment('issue-12');
  if (!assignment.target) throw new Error('unreachable');
  const { runId } = await submit('', client(), {
    capabilities: ['sandbox.exec', 'repo.read', 'repo.publish_draft'],
    github: { installationId: INSTALLATION, userId: 501 },
    assignments: [
      {
        ...assignment,
        instructions: 'Make the failing test pass. Then run `sleep 15` for 20 seconds at most.',
        target: {
          ...assignment.target,
          repositoryId: REPOSITORY_ID,
          repository: github.name,
          issue: 12,
          baseBranch: 'main',
          baseSha: github.baseSha,
        },
      },
    ],
  });
  const container = await running('sleep 15');
  const reading = github.issuedTokens.map(({ value }) => value);
  expect(reading.length).toBeGreaterThan(0);
  expect(github.requests.some((request) => request.startsWith('POST /git/'))).toBe(false);
  expect(searchContainer(container, github.baseSha)).toContain('/workspace/.git/HEAD');
  expect(searchContainer(container, reading.flatMap((token) => [token, basic(token)]).join('\n'))).toBe('');
  time('credentials looked for');

  const run = await finished(runId);
  time('completed');
  expect(run.assignments[0]?.effects).toEqual([
    expect.objectContaining({
      kind: 'pull_request',
      state: 'applied',
      receipt: `https://github.com/${github.name}/pull/100`,
    }),
  ]);
  expect(github.pulls).toEqual([expect.objectContaining({ number: 100, state: 'open', draft: true, base: 'main' })]);
  const [pull] = github.pulls;
  if (!pull) throw new Error('unreachable');
  for (const part of ['npm test passes', 'npm test: passed', 'Only small numbers were tried', '## Cost']) {
    expect(pull.body).toContain(part);
  }
  expect(github.branches()).toEqual([pull.head, 'main']);
  expect(github.show('--format=', '--name-only', pull.head)).toBe('src/add.js');
  expect(github.show(`${pull.head}:src/add.js`)).toContain('a + b');
  await noWorkspaceLeft();

  const attemptId = await (await demo(runId, 'attempt')).text();
  const seen = [
    JSON.stringify([run, await events(runId)]),
    await (await demo(runId, `stored/${attemptId}`)).text(),
    stack.log(),
  ];
  const secrets = [CLIENT_SECRET, ...github.issuedTokens.flatMap(({ value }) => [value, basic(value)])];
  secrets.push(...APP_KEY.split('\n').filter((line) => line.length > 40));
  for (const secret of secrets) for (const text of seen) expect(text.includes(secret)).toBe(false);
  expect(seen[0]).not.toMatch(/nstallation|"userId"/);
});

/** What Git sends for a token. */
function basic(token: string): string {
  return Buffer.from(`x-access-token:${token}`).toString('base64');
}

function client(send: (request: Request) => Promise<Response> = fetch) {
  return createRuntimeClient({ url: stack.url, key, fetch: send });
}

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result as T;
}

async function submit(extra = '', by = client(), change: Partial<RunRequest> = {}): Promise<RunSnapshot> {
  const assignment = exampleAssignment('issue-1');
  if (!assignment.target) throw new Error('unreachable');
  const { baseSha } = stack.upstream;
  const run = exampleRun({
    createdAt: Date.now(),
    runId: `swr_${randomUUID()}`,
    capabilities: ['sandbox.exec', 'repo.read'],
    assignments: [
      {
        ...assignment,
        instructions: `Make the failing test pass. ${extra}`,
        target: { ...assignment.target, repository: 'example/public', baseSha },
      },
    ],
    ...change,
  });
  run.budget.priceVersion = DEEPSEEK_PRICE_VERSION;
  return must(await by.submit(run)).run;
}

const inspect = async (runId: string) => must(await client().inspect(access, runId)).run;

async function events(runId: string, after = 0): Promise<SwarmEvent[]> {
  return must(await client().events(access, runId, { after, limit: 200 })).events;
}

async function command(runId: string, kind: 'pause' | 'resume' | 'cancel'): Promise<void> {
  must(await client().command(access, runId, { commandId: randomUUID(), kind }));
}

async function settled(runId: string): Promise<RunSnapshot> {
  let run = await inspect(runId);
  await until(async () => {
    run = await inspect(runId);
    return isTerminalRunState(run.state);
  }, 180_000).catch(() => {
    throw new Error(`The run did not end: ${run.state}\n${stack.log().slice(-3_000)}`);
  });
  return run;
}

async function finished(runId: string): Promise<RunSnapshot> {
  const run = await settled(runId);
  expect(run, JSON.stringify(run.assignments)).toMatchObject({ state: 'completed' });
  return run;
}

const demo = (runId: string, action: string) => fetch(`${stack.url}/demo/${runId}/${action}`);

/** Where every workspace opened so far came from. */
const origins = () => [...stack.log().matchAll(/\[workspace [^\]]+\] (\w+)/g)].map((match) => match[1]);

/** Waits for the command in the only container, and returns that container. */
async function running(process: string): Promise<string> {
  let container = '';
  await until(() => {
    container = stack.workspaces()[0] ?? '';
    return container !== '' && docker('top', container).includes(process);
  }, 60_000);
  return container;
}

const noWorkspaceLeft = () => until(() => stack.workspaces({ stopped: true }).length === 0, 120_000);

/** The stored patch, fetched the way the gateway does it, as the run's snapshot describes it. */
async function patchOf(run: RunSnapshot): Promise<string> {
  const [assignment] = run.assignments;
  const id = assignment?.checkpoint?.patch?.id ?? '';
  const read = await client().files?.readFile(access, run.runId, id);
  if (!read) throw new Error('unreachable');
  const patch = Buffer.from(must(read).content);
  const sha256 = createHash('sha256').update(patch).digest('hex');
  expect(assignment?.checkpoint).toMatchObject({ baseSha: stack.upstream.baseSha, patch: { sha256 } });
  expect(assignment?.artifacts).toContainEqual(expect.objectContaining({ kind: 'patch', sha256 }));
  return patch.toString();
}

/** Applies the stored patch to a checkout the agent never saw, where the test failed before. */
async function expectRepair(run: RunSnapshot): Promise<void> {
  const patch = await patchOf(run);
  const checkout = mkdtempSync(join(tmpdir(), 'swarm-checkout-'));
  // Not synchronous, because this very process serves the repository.
  const sh = (file: string, args: string[], input = '') =>
    new Promise<void>((resolve, reject) => {
      const child = execFile(file, args, { cwd: checkout, timeout: 30_000 }, (error) =>
        error ? reject(error) : resolve(),
      );
      child.stdin?.end(input);
    });
  try {
    await sh('git', ['clone', '-q', `${stack.upstream.url}/github.com/example/public.git`, '.']);
    await sh('git', ['checkout', '-q', stack.upstream.baseSha]);
    await expect(sh('node', ['--test'])).rejects.toMatchObject({ code: 1 });
    await sh('git', ['apply', '-'], patch);
    expect(readFileSync(join(checkout, 'src/add.js'), 'utf8')).toContain('a + b');
    await sh('node', ['--test']);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

/** Prints how long the steps of a case really took. */
function stopwatch(name: string) {
  let last = Date.now();
  return (step: string) => {
    const now = Date.now();
    console.log(`${name}: ${step} after ${((now - last) / 1000).toFixed(1)} s`);
    last = now;
  };
}
