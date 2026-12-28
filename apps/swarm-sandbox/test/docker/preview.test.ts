/**
 * A preview server in a real container. Most servers here are hostile: odd process names, double forks, new
 * sessions, fork loops, ignored signals and writes without end.
 */
import type { SandboxSpec } from '@agentkit-mcp/swarm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { PreviewState } from '../../src/client.js';
import { REAP_SPARING } from '../../src/scripts.js';
import type { CallerRequest } from './caller-worker.js';
import { docker, type Stack, startStack, until } from './stack.js';

let stack: Stack;
beforeAll(async () => {
  stack = await startStack();
});
afterAll(async () => {
  await stack?.close();
});

const PORT = 3000;
const SPEC: Omit<SandboxSpec, 'key'> = { target: null, installationId: null, capabilities: ['sandbox.exec'] };

type Preview = Exclude<CallerRequest, { op: 'open' }>;

/** A workspace of its own for one test, with the preview calls the shared helpers do not have. */
async function workspace(key: string) {
  const shared = stack.workspace(key, SPEC);
  const call = async <T>(body: object): Promise<T> => {
    const response = await fetch(stack.url, { method: 'POST', body: JSON.stringify({ ...body, key }) });
    const result = (await response.json()) as { ok: T } | { code: string; message: string };
    if ('code' in result) throw Object.assign(new Error(result.message), { code: result.code });
    return result.ok;
  };
  const before = new Set(stack.workspaces());
  await shared.open();
  const [container = ''] = stack.workspaces().filter((id) => !before.has(id));
  /** As root, outside everything the workspace can reach. */
  const inside = (program: string) => docker('exec', container, 'sh', '-c', program);
  return {
    ...shared,
    container,
    inside,
    start: (argv: string[], port = PORT) =>
      call<PreviewState>({ op: 'startPreview', argv, port } satisfies Partial<Preview>),
    stopPreview: (reason?: 'publishing') => call<PreviewState>({ op: 'stopPreview', reason }),
    status: () => call<PreviewState>({ op: 'previewStatus' }),
    /** The command lines of the workspace user's processes that still run. */
    processes: () =>
      inside(
        // A zombie has no command line. Root cannot follow the `exe` link of another user here.
        'for p in /proc/[0-9]*; do [ "$(stat -c %u $p 2>/dev/null)" = 1000 ] && { tr "\\0\\n" "  " < $p/cmdline 2>/dev/null; echo; }; done; true',
      )
        .split('\n')
        .filter(Boolean),
    /** What the server answers to a command of the workspace. */
    visit: async (port = PORT) =>
      (
        await shared.exec([
          'node',
          '-e',
          `fetch('http://localhost:${port}/',{signal:AbortSignal.timeout(5000)}).then(r=>r.text()).then(t=>console.log(t),()=>console.log('no answer'))`,
        ])
      ).output.trim(),
  };
}

const serve = (host = '0.0.0.0', port = PORT) =>
  `require('node:http').createServer((q, r) => r.end('pid ' + process.pid)).listen(${port}, '${host}');`;
const node = (code: string) => ['node', '-e', code];
/** Writes without end. Each file is replaced in one step, so a half written one can never be seen. */
const writer = (name: string) =>
  `const fs=require('node:fs');let n=0;setInterval(()=>{fs.writeFileSync('/tmp/${name}',String(++n));fs.renameSync('/tmp/${name}','/workspace/${name}')},1)`;

test('a server answers, stays over commands, and is the only thing that does', async () => {
  const box = await workspace('plain');
  expect(await box.status()).toEqual({ state: 'none' });
  expect(await box.start(node(serve()))).toMatchObject({ state: 'ready', port: PORT });
  const first = await box.visit();
  expect(first).toMatch(/^pid \d+$/);
  await box.exec(['sh', '-c', 'sleep 7001 & setsid sleep 7002 & (sleep 7003 &); true']);
  await box.write('note.txt', 'note\n');
  expect(await box.visit()).toBe(first);
  expect(box.processes().join('\n')).not.toMatch(/sleep 700/);
  await box.exec(['sh', '-c', 'exec sleep 30'], { timeoutMs: 500 });
  await expect(box.abort(['sleep', '30'], 1_000)).rejects.toMatchObject({ code: 'cancelled' });
  expect(await box.visit()).toBe(first);
  expect(await box.status()).toMatchObject({ state: 'ready' });

  // The cleanup spares the session only while its leader is the very process that was started.
  const [sid = '', since = ''] = box
    .inside(
      'for p in /proc/[0-9]*; do [ "$(stat -c %u $p)" = 1000 ] && tr "\\0" " " < $p/cmdline | grep -q -- "-- serve " && { p=$(basename $p); echo $p $(sed "s/.*) //" /proc/$p/stat | cut -d" " -f20); break; }; done 2>/dev/null',
    )
    .split(' ');
  const reap = (start: string) =>
    docker('exec', '-u', 'node', box.container, 'sh', '-c', REAP_SPARING, 'sh', sid, start);
  reap(since);
  expect(await box.visit()).toBe(first);
  reap(`${since}0`);
  expect(box.processes()).toEqual([]);
  expect(await box.status()).toMatchObject({ state: 'closed', reason: 'exited' });
  expect(await box.start(node(serve()))).toMatchObject({ state: 'ready' });

  expect(await box.stopPreview()).toMatchObject({ state: 'closed', reason: 'stopped' });
  expect(box.processes()).toEqual([]);
  expect(await box.visit()).toBe('no answer');
  await box.destroy();
  expect(await box.status()).toMatchObject({ state: 'closed', reason: 'destroyed' });
});

test('a server that does not work is ended with the reason and the fix', async () => {
  const box = await workspace('broken');
  const token = `ghp_${'a1B2'.repeat(10)}`;
  const crashed = await box.start(node(`console.log('using ${token}');console.error('it broke');process.exit(3)`));
  expect(crashed).toMatchObject({ state: 'closed', reason: 'exited' });
  expect(crashed).toHaveProperty('output', expect.stringContaining('using [secret removed]'));
  expect(crashed).toHaveProperty('output', expect.stringContaining('it broke'));
  expect(crashed).toHaveProperty('output', expect.stringContaining('exit code 3'));

  expect(await box.start(['no-such-program'])).toMatchObject({
    reason: 'exited',
    output: expect.stringContaining('could not be started'),
  });

  // A server that leaves the session of the command is not the preview.
  const escaped = await box.start(['sh', '-c', `setsid node -e "${serve().replaceAll('"', "'")}" > /dev/null 2>&1 &`]);
  expect(escaped).toMatchObject({ state: 'closed' });
  // Which of the two is noticed depends on whether it answered before the command had ended.
  expect(['exited', 'left_session']).toContain(escaped.state === 'closed' && escaped.reason);
  expect(box.processes()).toEqual([]);

  const [local, silent, mute] = [
    await box.start(node(`console.log('local only');${serve('127.0.0.1')}`)),
    await box.start(node('setInterval(()=>{},1000)')),
    await box.start(node(`require('node:net').createServer(s=>s.destroy()).listen(${PORT},'0.0.0.0')`)),
  ];
  expect(local).toMatchObject({ reason: 'loopback_only', output: 'local only\n' });
  expect(local).toHaveProperty('message', expect.stringContaining('--host 0.0.0.0'));
  expect(silent).toMatchObject({ reason: 'no_listener' });
  expect(mute).toMatchObject({ reason: 'no_http' });
  expect(box.processes()).toEqual([]);
  await box.destroy();
});

test('a change is captured from a workspace at rest while a hostile server writes without end', async () => {
  const box = await workspace('hostile');
  await box.exec(['sh', '-c', 'mkdir filler && i=0; while [ $i -lt 4000 ]; do echo $i > filler/$i; i=$((i+1)); done']);
  // The first and the last file of a change, written in turn: at rest they differ by one step at most.
  await box.write(
    'pair.js',
    `const fs=require('node:fs');let n=0;const put=(name)=>{fs.writeFileSync('/tmp/'+name,String(n));fs.renameSync('/tmp/'+name,'/workspace/'+name)};
     setInterval(()=>{n++;put('000-first');put('zzz-last')},1);`,
  );
  await box.write('chain.sh', 'echo $$ > /tmp/chain-alive\nsetsid sh /workspace/chain.sh > /dev/null 2>&1 &\n');
  const hostile = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const run = (command, args, options = {}) => spawn(command, args, { stdio: 'ignore', ...options });
    // Names that look like the end of a process line, also set by the server itself.
    process.title = 'x) S 1 1 (';
    fs.copyFileSync('/bin/sleep', '/tmp/a) R 1 (b c');
    fs.chmodSync('/tmp/a) R 1 (b c', 0o755);
    run('/tmp/a) R 1 (b c', ['7100']);
    fs.copyFileSync('/bin/sleep', '/tmp/n\\n) S 1 1 1');
    fs.chmodSync('/tmp/n\\n) S 1 1 1', 0o755);
    run('/tmp/n\\n) S 1 1 1', ['7102']);
    run('node', ['pair.js']);
    // A double fork: the middle process ends at once and leaves its child to the container.
    run('sh', ['-c', 'node -e "$0" &', ${JSON.stringify(writer('forked'))}]);
    // A process group of its own, deaf to the polite signal.
    run('sh', ['-c', 'trap "" TERM INT HUP; while :; do sleep 7101; done']);
    // Loops that fork without end, one of them leaving its session every time.
    run('sh', ['-c', 'while :; do /bin/true; done']);
    run('sh', ['chain.sh']);
    // New sessions: these are not the server.
    run('node', ['-e', ${JSON.stringify(writer('escaped'))}], { detached: true });
    // Wakes whatever somebody else stopped.
    run('sh', ['-c', 'while :; do kill -CONT -1; done'], { detached: true });
    run('sh', ['-c', 'while :; do kill -CONT 0; done']);
    ${serve()}
  `;
  expect(await box.start(node(hostile))).toMatchObject({ state: 'ready' });
  const answer = await box.visit();
  const value = (patch: string, name: string) =>
    Number(new RegExp(`b/${name}\\n@@[^\\n]*\\n\\+(\\d+)`).exec(patch)?.[1] ?? Number.NaN);

  for (let round = 0; round < 3; round++) {
    const patch = (await box.diff()).toString();
    const gap = value(patch, '000-first') - value(patch, 'zzz-last');
    expect([0, 1], `round ${round}: ${gap}`).toContain(gap);
    // Still the same server afterwards, and it goes on writing.
    expect(await box.status()).toMatchObject({ state: 'ready' });
    expect(await box.visit()).toBe(answer);
    const seen = box.inside('cat /workspace/zzz-last /workspace/forked');
    await until(() => box.inside('cat /workspace/zzz-last /workspace/forked') !== seen, 10_000);
  }
  // Whatever left the session is gone, the loops too. The rest of the server is all there.
  const left = box.processes().map((line) => line.trim());
  expect(left.filter((line) => line.startsWith('node -e const fs') && line.includes('/tmp/escaped'))).toEqual([]);
  expect(left.filter((line) => line.includes('kill -CONT -1') && line.startsWith('sh -c'))).toEqual([]);
  expect(left.filter((line) => /^(setsid )?sh \/?(workspace\/)?chain\.sh/.test(line))).toEqual([]);
  expect(left).toContain('/tmp/a) R 1 (b c 7100');
  expect(left.some((line) => line.endsWith('S 1 1 1 7102'))).toBe(true);
  expect(left).toContain('node pair.js');
  expect(left.some((line) => line.startsWith('node -e const fs') && line.includes('/tmp/forked'))).toBe(true);
  expect(left.some((line) => line.startsWith('sh -c trap'))).toBe(true);

  expect(await box.stopPreview('publishing')).toMatchObject({ state: 'closed', reason: 'publishing' });
  expect(box.processes()).toEqual([]);
  await box.destroy();
});

test('a server that outgrows its output file starts it over, and both survive the end of the object', async () => {
  const box = await workspace('loud');
  const loud = `let n=0;setInterval(()=>process.stdout.write(('line '+(n++)+' ').padEnd(1023,'.')+'\\n'),1);for(let i=0;i<3000;i++)process.stdout.write('x'.repeat(1023)+'\\n');${serve()}`;
  expect(await box.start(node(loud))).toMatchObject({ state: 'ready' });
  const answer = await box.visit();
  const size = () => Number(box.inside('stat -c %s /tmp/swarm-preview.log'));
  const sizes: number[] = [];
  for (let i = 0; i < 20; i++) sizes.push(size());
  expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
  expect(box.inside('grep -c line /tmp/swarm-preview.log')).not.toBe('0');

  await expect(box.exec(['end-the-object'])).rejects.toMatchObject({ code: 'sandbox_unavailable' });
  expect(stack.workspaces()).toContain(box.container);
  expect(await box.status()).toMatchObject({ state: 'ready', port: PORT });
  await box.open();
  expect(await box.visit()).toBe(answer);
  const before = box.inside('tail -c 1024 /tmp/swarm-preview.log');
  await until(() => box.inside('tail -c 1024 /tmp/swarm-preview.log') !== before, 10_000);

  // The server is found to be gone, whatever was stored.
  box.inside('for p in /proc/[0-9]*; do [ "$(stat -c %u $p)" = 1000 ] && kill -9 "$(basename $p)"; done; true');
  expect(await box.status()).toMatchObject({ state: 'closed', reason: 'exited' });
  await box.destroy();
});

test('idle time, paid time, a stop and a lost container each end the server and say why', async () => {
  const idle = await workspace('idle');
  expect(await idle.start(node(serve()))).toMatchObject({ state: 'ready' });
  // Asking is no use of the workspace.
  await until(async () => (await idle.status()).state === 'closed', 30_000);
  expect(await idle.status()).toMatchObject({ reason: 'idle' });
  await idle.destroy();

  const stopped = await workspace('parked');
  await stopped.start(node(serve()));
  await stopped.write('kept.txt', 'kept\n');
  await stopped.stop();
  expect(await stopped.status()).toMatchObject({ reason: 'workspace_stopped' });
  await stopped.open();
  expect(await stopped.read('kept.txt')).toEqual(Buffer.from('kept\n'));

  const lost = await workspace('lost');
  await lost.start(node(serve()));
  docker('kill', lost.container);
  await until(async () => (await lost.status()).state === 'closed');
  expect(await lost.status()).toMatchObject({ reason: 'container_lost' });

  const paid = stack.workspace('paid', SPEC);
  await paid.fund(4 * 60_000 + 15_000);
  const box = await workspace('paid');
  await box.start(node(serve()));
  await until(async () => (await box.status()).state === 'closed', 60_000);
  expect(await box.status()).toMatchObject({ reason: 'paid_time' });

  await stopped.destroy();
  await lost.destroy();
  await box.destroy();
});

/** A second server process for a test: it serves until a file appears, then does what `attack` says. */
const triggered = (attack: string) =>
  `${serve()}const t=setInterval(()=>{if(require('node:fs').existsSync('/tmp/go')){clearInterval(t);${attack}}},20);`;

/** A change of two files that are equal at rest, and `n` steps apart when they are written during a capture. */
const value = (patch: string, name: string) =>
  Number(new RegExp(`b/${name}\\n@@[^\\n]*\\n\\+(\\d+)`).exec(patch)?.[1] ?? Number.NaN);
const gap = (patch: string) => value(patch, '000-first') - value(patch, 'zzz-last');
const FILLER = 'mkdir filler && i=0; while [ $i -lt 4000 ]; do echo $i > filler/$i; i=$((i+1)); done';

test('a server that stops every process it can cannot stall a diff, a status, an open or a stop', async () => {
  const box = await workspace('stopper');
  const stopper = 'while :; do kill -STOP -1; done 2>/dev/null';
  const attack = `require('node:child_process').spawn('sh',['-c',${JSON.stringify(stopper)}],{stdio:'ignore'})`;
  await box.write('note.txt', 'note\n');
  expect(await box.start(node(triggered(attack)))).toMatchObject({ state: 'ready' });
  box.inside('touch /tmp/go');
  await until(() => box.inside('grep -l "^State:.T" /proc/[0-9]*/status 2>/dev/null | wc -l') !== '0');

  expect((await box.diff()).toString()).toContain('+note');
  expect(await box.status()).toMatchObject({ state: 'ready' });
  // A probe the server can stop would pass for a lost container, and the unsaved work would go with it.
  expect(await box.open()).toMatchObject({ origin: 'attached' });
  expect(await box.stopPreview()).toMatchObject({ state: 'closed', reason: 'stopped' });
  expect(box.processes()).toEqual([]);

  const alone = await box.start(['sh', '-c', stopper]);
  expect(alone).toMatchObject({ state: 'closed', reason: 'no_listener' });
  expect(box.processes()).toEqual([]);

  box.inside('rm /tmp/go');
  expect(await box.start(node(triggered(attack)))).toMatchObject({ state: 'ready' });
  box.inside('touch /tmp/go');
  await until(() => box.inside('grep -l "^State:.T" /proc/[0-9]*/status 2>/dev/null | wc -l') !== '0');
  await box.stop();
  expect(await box.status()).toMatchObject({ reason: 'workspace_stopped' });
  await box.destroy();
}, 240_000);

test('a process whose name looks like the owner line of its status is not taken for root', async () => {
  const box = await workspace('disguise');
  await box.exec(['sh', '-c', FILLER]);
  // Perl keeps the name of the file it was started from, which Node does not.
  await box.write(
    'pair.pl',
    `my $n = 0;
     while (1) {
       $n++;
       for my $name ('000-first', 'zzz-last') {
         open my $file, '>', "/tmp/$name" or die;
         print $file $n;
         close $file;
         rename "/tmp/$name", "/workspace/$name" or die;
       }
       select undef, undef, undef, 0.001;
     }`,
  );
  const server = `
    const fs = require('node:fs');
    const name = '/tmp/\\rUid:\\t0';
    fs.copyFileSync('/usr/bin/perl', name);
    fs.chmodSync(name, 0o755);
    require('node:child_process').spawn(name, ['pair.pl'], { stdio: 'ignore' });
    ${serve()}
  `;
  const disguised = () => box.inside('grep -l "^Name:.$(printf "\\rUid")" /proc/[0-9]*/status 2>/dev/null | wc -l');
  expect(await box.start(node(server))).toMatchObject({ state: 'ready' });
  expect(Math.abs(gap((await box.diff()).toString()))).toBeLessThanOrEqual(1);
  // It is part of the server, so it is paused with it and continued with it.
  expect(await box.status()).toMatchObject({ state: 'ready' });
  expect(disguised()).toBe('1');
  const seen = box.inside('cat /workspace/zzz-last');
  await until(() => box.inside('cat /workspace/zzz-last') !== seen, 5_000);
  await box.stopPreview();
  expect(box.processes()).toEqual([]);
  await box.destroy();
});

test('a server that wakes itself by a timer and stops itself again is noticed, and the diff is exact', async () => {
  const box = await workspace('waker');
  await box.exec(['sh', '-c', FILLER]);
  // A POSIX timer that sends SIGCONT, so the process continues although the sandbox stopped it.
  await box.write(
    'waker.pl',
    `$SIG{CONT} = sub {};
     my ($create, $set) = \`uname -m\` =~ /x86_64/ ? (222, 223) : (107, 110);
     my $event = pack('Q l l x48', 0, 18, 0);
     my $id = pack('Q', 0);
     syscall($create, 1, $event, $id) == 0 or die "timer: $!";
     my $spec = pack('q4', 0, 100_000_000, 0, 100_000_000);
     syscall($set, unpack('L', $id), 0, $spec, 0) == 0 or die "timer: $!";
     my $n = 0;
     while (1) {
       $n++;
       for my $name ('000-first', 'zzz-last') {
         open my $file, '>', "/tmp/$name" or die;
         print $file $n;
         close $file;
         rename "/tmp/$name", "/workspace/$name" or die;
       }
       kill 'STOP', $$;
     }`,
  );
  expect(await box.start(['sh', '-c', 'perl waker.pl & exec node -e "$0"', serve()])).toMatchObject({
    state: 'ready',
  });
  const patch = (await box.diff()).toString();
  expect(gap(patch)).toBe(0);
  expect(await box.status()).toMatchObject({ state: 'closed', reason: 'capture' });
  expect(box.processes()).toEqual([]);
  await box.destroy();
});

test('a harmless server that keeps starting short commands survives a hundred pauses', async () => {
  const box = await workspace('spawner');
  const argv = ['sh', '-c', 'node -e "$0" & while :; do /bin/true; done', serve()];
  expect(await box.start(argv)).toMatchObject({ state: 'ready' });
  for (let round = 0; round < 120; round++) {
    await box.diff();
    expect(await box.status(), `round ${round}`).toMatchObject({ state: 'ready' });
  }
  await box.destroy();
}, 300_000);

test('a server has to stay in the session of its command, and one that stops listening is closed', async () => {
  const box = await workspace('leaver');
  const own = serve().replaceAll('"', "'");
  const left = await box.start(['sh', '-c', `setsid node -e "${own}" & wait; sleep 1000`]);
  expect(left).toMatchObject({ state: 'closed', reason: 'left_session' });
  expect(left).toHaveProperty('message', expect.stringContaining('session'));
  expect(box.processes()).toEqual([]);

  const closing = `const s=require('node:http').createServer((q,r)=>r.end('ok'));s.listen(${PORT},'0.0.0.0');setInterval(()=>{if(require('node:fs').existsSync('/tmp/go')){s.close();s.closeAllConnections()}},20)`;
  expect(await box.start(node(closing))).toMatchObject({ state: 'ready' });
  box.inside('touch /tmp/go');
  const asked = Date.now();
  await until(async () => (await box.status()).state === 'closed', 90_000);
  expect(Date.now() - asked).toBeGreaterThanOrEqual(8_000);
  expect(await box.status()).toMatchObject({ reason: 'no_listener' });
  await until(() => box.processes().length === 0, 10_000);
  await box.destroy();
});

test('closing a preview does not wait for the command that runs', async () => {
  const box = await workspace('closing');
  const stopper = 'while :; do kill -STOP -1; done 2>/dev/null';
  const attack = `require('node:child_process').spawn('sh',['-c',${JSON.stringify(stopper)}],{stdio:'ignore'})`;
  for (const hostile of [false, true]) {
    box.inside('rm -f /tmp/go /workspace/done');
    expect(await box.start(node(triggered(attack)))).toMatchObject({ state: 'ready' });
    const command = box.exec(['sh', '-c', 'sleep 8; echo done']);
    await until(() => box.processes().some((line) => line.startsWith('sleep 8')));
    if (hostile) box.inside('touch /tmp/go');
    const asked = Date.now();
    expect(await box.stopPreview()).toMatchObject({ state: 'closed', reason: 'stopped' });
    expect(Date.now() - asked).toBeLessThan(5_000);
    expect(box.processes().join('\n')).not.toMatch(/createServer|kill -STOP/);
    // The command goes on, also when the server had stopped it.
    expect(await command).toMatchObject({ exitCode: 0, output: 'done\n' });
  }
  await box.destroy();
});

test('a process that hides its entry under /proc is ended like any other', async () => {
  const box = await workspace('unreadable');
  // Without read permission on the program, the kernel gives the entry of the process to root.
  const hide = 'cp /bin/sleep /tmp/hidden-$0; chmod 111 /tmp/hidden-$0; /tmp/hidden-$0 7200 > /dev/null 2>&1 &';
  const hidden = () => box.inside('grep -h "^Name:.hidden-" /proc/[0-9]*/status 2>/dev/null; true');
  expect(await box.start(node(serve()))).toMatchObject({ state: 'ready' });
  await box.exec(['sh', '-c', hide, 'sparing']);
  expect(hidden()).toBe('');
  expect(await box.status()).toMatchObject({ state: 'ready' });
  await box.destroy();
});

test('a server that restarts for a few seconds stays', async () => {
  const box = await workspace('restart');
  const restarting = `const http=require('node:http'),fs=require('node:fs');
    const serve=()=>{const s=http.createServer((q,r)=>r.end('ok'));s.listen(${PORT},'0.0.0.0');return s};
    let s=serve();const t=setInterval(()=>{if(!fs.existsSync('/tmp/go'))return;clearInterval(t);
    s.close();s.closeAllConnections();setTimeout(()=>{s=serve()},4000)},20);`;
  expect(await box.start(node(restarting))).toMatchObject({ state: 'ready' });
  box.inside('touch /tmp/go');
  const end = Date.now() + 10_000;
  const seen: PreviewState[] = [];
  while (Date.now() < end) seen.push(await box.status());
  expect(seen.filter(({ state }) => state !== 'ready')).toEqual([]);
  expect(seen.some((preview) => 'hint' in preview)).toBe(true);
  expect(await box.visit()).toBe('ok');
  await box.destroy();
});

test('ending a server whose leader has ended ends its children, and the container keeps its own process', async () => {
  const box = await workspace('orphans');
  // The entrypoint itself is process 1, which no signal of a container reaches; its sleep is an ordinary root process.
  const sleeper = () =>
    box.inside(
      'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline | grep -qx "sleep 3600 " && basename $p; done 2>/dev/null; true',
    );
  const own = sleeper();
  expect(own).toMatch(/^\d+$/);

  expect(await box.start(node(serve()))).toMatchObject({ state: 'ready' });
  box.inside(
    'for p in /proc/[0-9]*; do tr "\\0" " " < $p/cmdline | grep -q -- "-- serv[e] " && kill -9 $(basename $p); done 2>/dev/null; true',
  );
  expect(box.processes()).not.toEqual([]);
  expect(await box.status()).toMatchObject({ state: 'closed', reason: 'exited' });
  await until(() => box.processes().length === 0, 10_000);

  expect(await box.start(node(serve()))).toMatchObject({ state: 'ready' });
  expect(await box.stopPreview()).toMatchObject({ state: 'closed', reason: 'stopped' });
  expect(sleeper()).toBe(own);
  await box.destroy();
});
