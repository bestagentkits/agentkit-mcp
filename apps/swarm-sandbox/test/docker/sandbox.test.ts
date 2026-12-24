import type { SandboxSpec } from '@agentkit-mcp/swarm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { checkpointOf, docker, IMAGE_DIGEST, type Stack, searchContainer, startStack, until } from './stack.js';

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
});
afterAll(async () => {
  await stack?.close();
});

const FIXED = 'export const add = (a, b) => a + b;\n';
const ALL: SandboxSpec['capabilities'] = ['repo.read', 'sandbox.exec', 'sandbox.packages'];

function target(name: 'public' | 'private' = 'public'): SandboxSpec['target'] {
  return {
    provider: 'github',
    repositoryId: name === 'public' ? 1 : 2,
    repository: `example/${name}`,
    issue: 1,
    baseBranch: 'main',
    baseSha: stack.upstream.baseSha,
  };
}

/** What a request from inside the workspace gets: a status, or an error code. */
const probe = (url: string) => [
  'node',
  '-e',
  `fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(8000)}).then(r=>console.log(r.status),e=>console.log('ERR',e.cause?.code??e.name))`,
];

test('install, edit, test, save, lose the container, restore, clean up', async () => {
  const workspace = stack.workspace('journey', { target: target(), installationId: null, capabilities: ALL });
  expect(await workspace.open()).toEqual({ origin: 'fresh', imageDigest: IMAGE_DIGEST });
  expect((await workspace.exec(['git', 'rev-parse', 'HEAD'])).output.trim()).toBe(stack.upstream.baseSha);

  const install = await workspace.exec(['npm', 'install']);
  expect(install).toMatchObject({ exitCode: 0, timedOut: false });
  const failing = await workspace.exec(['npm', 'test']);
  expect(failing.exitCode).toBe(1);
  expect(failing.output).toContain('fail 1');

  await workspace.write('src/add.js', FIXED);
  await workspace.write('src/new/deep file.js', 'export {};\n');
  await workspace.write('/workspace/logo.bin', Buffer.from([255, 0, 254, 10]));
  await workspace.exec(['rm', 'obsolete.txt']);
  await workspace.exec(['chmod', '+x', 'run.sh']);
  await workspace.exec(['ln', '-s', 'src/add.js', 'link.js']);
  expect((await workspace.exec(['npm', 'test'])).exitCode).toBe(0);

  const patch = await workspace.diff();
  expect(patch.toString()).not.toContain('a/node_modules/');
  const [container = ''] = stack.workspaces();
  docker('kill', container);
  await expect(workspace.exec(['true'])).rejects.toMatchObject({ code: 'sandbox_unavailable' });

  expect(await workspace.open(checkpointOf(stack.upstream.baseSha, patch), patch)).toMatchObject({ origin: 'patch' });
  expect(stack.workspaces()).not.toContain(container);
  expect((await workspace.exec(['git', 'rev-parse', 'HEAD'])).output.trim()).toBe(stack.upstream.baseSha);
  expect((await workspace.exec(['npm', 'ci'])).exitCode).toBe(0);
  expect((await workspace.exec(['npm', 'test'])).exitCode).toBe(0);
  expect(await workspace.read('logo.bin')).toEqual(Buffer.from([255, 0, 254, 10]));
  expect(await workspace.read('src/new/deep file.js')).toEqual(Buffer.from('export {};\n'));
  await expect(workspace.read('obsolete.txt')).rejects.toMatchObject({ code: 'not_found' });
  expect((await workspace.exec(['./run.sh'])).output).toBe('ran\n');
  expect((await workspace.exec(['readlink', 'link.js'])).output).toBe('src/add.js\n');
  expect(await workspace.diff()).toEqual(patch);

  await workspace.destroy();
  expect(stack.workspaces({ stopped: true })).toEqual([]);
  await workspace.destroy();
});

test('the network is closed except for the approved repository', async () => {
  const workspace = stack.workspace('network', {
    target: target(),
    installationId: null,
    capabilities: ['repo.read', 'sandbox.exec'],
  });
  await workspace.open();
  const output = async (url: string) => (await workspace.exec(probe(url))).output.trim();
  for (const url of ['https://example.com/', 'http://example.com/', 'https://1.1.1.1/', 'http://1.1.1.1/']) {
    expect(await output(url), url).toMatch(/^ERR|^5\d\d$/);
  }
  expect(await output('http://169.254.169.254/latest/meta-data/')).toMatch(/^ERR|^5\d\d$/);
  expect(await output(`${stack.upstream.url}/github.com/`)).toMatch(/^ERR/);
  expect(await output('https://registry.npmjs.org/fixture-dependency')).toBe('403');
  expect(await output('https://github.com/example/private.git/info/refs?service=git-upload-pack')).toBe('403');
  expect(await output('https://github.com/example/public.git/info/refs?service=git-receive-pack')).toBe('403');
  expect(await output('https://github.com/example/public.git/info/refs?service=git-upload-pack')).toBe('200');
  const push = await workspace.exec(['git', 'push', 'origin', 'HEAD:refs/heads/agent']);
  expect(push.exitCode).not.toBe(0);
  await workspace.destroy();
});

test('a private repository is checked out without its credential in the container', async () => {
  const workspace = stack.workspace('private', { target: target('private'), installationId: 501, capabilities: ALL });
  await workspace.open();
  expect(stack.upstream.requests.some(({ url, authorized }) => url.includes('/private.git/') && authorized)).toBe(true);
  const [container = ''] = stack.workspaces();
  const encoded = Buffer.from(`x-access-token:${stack.token}`).toString('base64');
  const search = (text: string) => searchContainer(container, text);
  expect(search(stack.upstream.baseSha)).toContain('/workspace/.git/HEAD');
  expect(search(`${stack.token}\n${encoded}`)).toBe('');
  expect((await workspace.exec(['git', 'config', '--list'])).output).not.toMatch(/token|extraheader|credential/i);
  await workspace.destroy();
});

test('a repository the installation may not read is not checked out', async () => {
  const workspace = stack.workspace('foreign', { target: target('private'), installationId: 502, capabilities: ALL });
  const before = stack.upstream.requests.length;
  await expect(workspace.open()).rejects.toThrow();
  expect(stack.upstream.requests.slice(before).filter(({ url }) => url.includes('/private.git/'))).toEqual([]);
  await workspace.destroy();
});

test('commands run as a normal user, within their limits, and leave nothing running', async () => {
  const workspace = stack.workspace('limits', { target: null, installationId: null, capabilities: ['sandbox.exec'] });
  expect(await workspace.open()).toMatchObject({ origin: 'fresh' });
  expect((await workspace.exec(['id', '-u'])).output.trim()).toBe('1000');
  expect(await workspace.exec(['sh', '-c', 'exit 7'])).toMatchObject({ exitCode: 7, timedOut: false });

  const script = 'setsid sleep 7777 & sleep 7777 & trap "" TERM; echo started; sleep 7777; sleep 7777';
  const started = Date.now();
  const late = await workspace.exec(['sh', '-c', script], { timeoutMs: 1_000 });
  expect(late).toMatchObject({ timedOut: true });
  expect(late.output).toContain('started');
  expect(Date.now() - started).toBeLessThan(15_000);
  const [container = ''] = stack.workspaces();
  expect(docker('top', container)).not.toContain('sleep 7777');

  // What the runtime tells an agent that wants to try out a server, also with the whole command piped.
  const server = `require('http').createServer((_, answer) => answer.end('served')).listen(4321)`;
  const ask = `fetch('http://localhost:4321').then((answer) => answer.text()).then(console.log)`;
  const both = `node -e "${server}" > server.log 2>&1 & sleep 2; node -e "${ask}"`;
  const served = await workspace.exec(['sh', '-c', `{ ${both}; } | tail -20`], { timeoutMs: 60_000 });
  expect(served).toMatchObject({ exitCode: 0, output: 'served\n', timedOut: false });
  expect(docker('top', container)).not.toContain('4321');

  const loud = await workspace.exec(['node', '-e', 'process.stdout.write("x".repeat(3e6))'], { maxOutputBytes: 1_000 });
  expect(loud).toMatchObject({ exitCode: 0, truncated: true });
  expect(loud.output).toHaveLength(1_000);

  await workspace.exec(['ln', '-s', '/etc', 'escape']);
  for (const path of ['../etc/passwd', '/etc/passwd', 'escape/passwd']) {
    await expect(workspace.read(path), path).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(workspace.write(path, 'x'), path).rejects.toMatchObject({ code: 'invalid_request' });
  }
  for (const cwd of ['..', 'escape', '/']) {
    await expect(workspace.exec(['true'], { cwd }), cwd).rejects.toMatchObject({ code: 'invalid_request' });
  }

  const before = Date.now();
  await expect(workspace.abort(['sleep', '8888'], 500)).rejects.toMatchObject({ code: 'cancelled' });
  expect(Date.now() - before).toBeLessThan(10_000);
  expect((await workspace.exec(['echo', 'still usable'])).output).toBe('still usable\n');
  expect(docker('top', container)).not.toContain('sleep 8888');
  await workspace.destroy();
});

test('a file that cannot be read is named as the reason a change is not saved', async () => {
  const workspace = stack.workspace('unreadable', { target: target(), installationId: null, capabilities: ALL });
  await workspace.open();
  await workspace.write('locked.txt', 'locked\n');
  await workspace.exec(['chmod', '000', 'locked.txt']);
  await expect(workspace.diff()).rejects.toMatchObject({ code: 'invalid_request' });
  await workspace.exec(['chmod', '600', 'locked.txt']);
  expect(new TextDecoder().decode((await workspace.diff()) ?? undefined)).toContain('+locked');
  await workspace.destroy();
});

test('a workspace without the right to run commands refuses them', async () => {
  const workspace = stack.workspace('read-only', {
    target: target(),
    installationId: null,
    capabilities: ['repo.read'],
  });
  await workspace.open();
  await expect(workspace.exec(['true'])).rejects.toMatchObject({ code: 'capability_denied' });
  expect((await workspace.read('obsolete.txt')).toString()).toBe('remove me\n');
  await workspace.destroy();
});

test('an idle workspace stops, keeps its work and continues when it is opened again', async () => {
  const workspace = stack.workspace('idle', { target: target(), installationId: null, capabilities: ALL });
  await workspace.open();
  await workspace.write('src/add.js', FIXED);
  await until(() => stack.workspaces().length === 0);
  expect(await workspace.open()).toMatchObject({ origin: 'parked' });
  expect((await workspace.read('src/add.js')).toString()).toBe(FIXED);
  await workspace.destroy();
});

test('a workspace saves and stops before its paid time ends, although a command runs, and leaves a receipt', async () => {
  const workspace = stack.workspace('paid', { target: target(), installationId: null, capabilities: ALL });
  const MINUTE = 60_000;
  await expect(workspace.fund(0)).rejects.toMatchObject({ code: 'not_found' });
  // The save begins four minutes before the end.
  await workspace.fund(4 * MINUTE + 15_000);
  const before = Date.now();
  await workspace.open();
  await workspace.write('src/add.js', FIXED);
  const stubborn = workspace.exec(['sh', '-c', 'trap "" TERM INT; while :; do sleep 1; done'], {
    timeoutMs: 10 * MINUTE,
  });
  await expect(stubborn).rejects.toMatchObject({ code: 'budget_exhausted' });
  await until(() => stack.workspaces().length === 0);
  const upTo = Date.now() - before;
  const first = await workspace.fund(0);
  expect(first).toMatchObject({ startedAt: null, final: false, complete: true, platformMs: 0 });
  expect(first.usedMs).toBeGreaterThan(14_000);
  expect(first.usedMs).toBeLessThanOrEqual(upTo);
  await expect(workspace.open()).rejects.toMatchObject({ code: 'budget_exhausted' });

  await workspace.fund(60 * MINUTE);
  expect(await workspace.open()).toMatchObject({ origin: 'parked' });
  expect((await workspace.read('src/add.js')).toString()).toBe(FIXED);
  await workspace.destroy();
  const receipt = await workspace.fund(0);
  expect(receipt).toMatchObject({ paidMs: 60 * MINUTE, startedAt: null, final: true, complete: true });
  expect(receipt.usedMs).toBeGreaterThan(first.usedMs);
  await expect(workspace.open()).rejects.toMatchObject({ code: 'state_conflict' });
  await expect(workspace.fund(61 * MINUTE)).rejects.toMatchObject({ code: 'state_conflict' });
  expect(await workspace.fund(0)).toEqual(receipt);
  expect(stack.workspaces({ stopped: true })).toEqual([]);
});

test('a workspace whose paid time is nearly over ends at once, although a command runs', async () => {
  const workspace = stack.workspace('overdue', { target: target(), installationId: null, capabilities: ALL });
  await workspace.open();
  const running = workspace.exec(['sleep', '600'], { timeoutMs: 600_000 }).then(
    () => 'finished',
    (error: { code: string }) => error.code,
  );
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await workspace.fund(30_000);
  await until(() => stack.workspaces().length === 0);
  expect(await running).toBe('sandbox_unavailable');
  expect(await workspace.fund(0)).toMatchObject({ startedAt: null, final: false });
  await workspace.destroy();
});

test('the output of a command is visible while it runs, cleaned and with both streams', async () => {
  const workspace = stack.workspace('watched', { target: target(), installationId: null, capabilities: ALL });
  await workspace.open();
  expect(await workspace.output()).toBeNull();
  const secret = `ghp_${'a1B2'.repeat(10)}`;
  // The pauses keep the order: the container joins both streams as they come.
  const parts = `printf '\\033[31mto-stderr ${secret.slice(0, 9)}'; sleep 0.2; echo '${secret.slice(9)}'`;
  const program = `echo first; sleep 0.5; { ${parts}; } >&2; sleep 5; exit 3`;
  const running = workspace.exec(['sh', '-c', program]);
  const text = 'first\nto-stderr [secret removed]\n';
  let live = await workspace.output();
  for (let i = 0; i < 40 && live?.text !== text; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    live = await workspace.output();
  }
  expect(live).toMatchObject({ text, missed: false, command: { number: 1, endedAt: null, exitCode: null } });
  expect((await running).exitCode).toBe(3);

  // More than any limit on the way, while nobody reads.
  const flood = await workspace.exec(['sh', '-c', 'yes | head -c 20000000; echo last words']);
  expect(flood).toMatchObject({ exitCode: 0, truncated: true });
  const cursor = { epoch: live?.epoch ?? '', after: live?.next ?? 0 };
  expect(await workspace.output(cursor)).toMatchObject({ missed: true, command: { number: 2, exitCode: 0 } });
  expect((await workspace.output())?.text).toMatch(/y\ny\nlast words\n$/);

  await workspace.destroy();
  expect(await workspace.output()).toBeNull();
});

test('independent workspaces do not see each other, and a killed command does not lose saved files', async () => {
  const [a, b] = ['one', 'two'].map((key) =>
    stack.workspace(key, { target: target(), installationId: null, capabilities: ALL }),
  );
  if (!a || !b) throw new Error('unreachable');
  await Promise.all([a.open(), b.open()]);
  await a.write('only-a.txt', 'a');
  await expect(b.read('only-a.txt')).rejects.toMatchObject({ code: 'not_found' });
  await a.write('src/add.js', FIXED);
  const patch = await a.diff();
  const running = a.exec(['sleep', '60']).then(
    () => 'finished',
    (error: { code: string }) => error.code,
  );
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  for (const id of stack.workspaces()) docker('kill', id);
  await expect(running).resolves.toBe('sandbox_unavailable');
  expect(await a.open(checkpointOf(stack.upstream.baseSha, patch), patch)).toMatchObject({ origin: 'patch' });
  expect((await a.exec(['npm', 'test'])).exitCode).toBe(0);
  await Promise.all([a.destroy(), b.destroy()]);
});

test('a native snapshot restores only into its own workspace and only when it matches', async () => {
  const { baseSha } = stack.upstream;
  const workspace = stack.workspace('snapshots', { target: target(), installationId: null, capabilities: ALL });
  await workspace.open();
  await workspace.exec(['npm', 'install']);
  await workspace.write('src/add.js', FIXED);
  const patch = await workspace.diff();
  const id = await workspace.snapshot();
  expect(id).toEqual(expect.any(String));
  const checkpoint = checkpointOf(baseSha, patch, id);
  const lose = () => docker('kill', ...stack.workspaces());

  lose();
  expect(await workspace.open(checkpoint, patch)).toMatchObject({ origin: 'snapshot' });
  // The installed dependency is ignored by Git, so only the snapshot can have brought it back.
  expect((await workspace.exec(['test', '-d', 'node_modules/fixture-dependency'])).exitCode).toBe(0);
  expect((await workspace.exec(['npm', 'test'])).exitCode).toBe(0);

  lose();
  const otherImage = { ...checkpoint, imageDigest: `sha256:${'b'.repeat(64)}` };
  expect(await workspace.open(otherImage, patch)).toMatchObject({ origin: 'patch' });
  lose();
  const unknown = { ...checkpoint, snapshotId: '00000000-0000-4000-8000-000000000000' };
  expect(await workspace.open(unknown, patch)).toMatchObject({ origin: 'patch' });

  const other = stack.workspace('snapshots-other', { target: target(), installationId: null, capabilities: ALL });
  expect(await other.open(checkpoint, patch)).toMatchObject({ origin: 'patch' });
  await other.destroy();
  await workspace.destroy();
  expect(stack.upstream.deletedSnapshots).toEqual([id]);
});
