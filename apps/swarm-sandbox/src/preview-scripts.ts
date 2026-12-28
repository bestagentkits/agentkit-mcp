/**
 * The Node programs of the preview server, run in the container with `node -e`. Values arrive as arguments, never
 * as code. A process is read from `/proc/<pid>/stat` after the last closing bracket, because the name before it
 * is chosen by whoever runs in the workspace and may hold spaces, brackets and line ends.
 */

export const NODE = '/usr/local/bin/node';

export const PREVIEW_EXIT = { gone: 44, unstable: 45, woke: 46, deaf: 47 } as const;

/** Real user ids that nothing else has. A control program takes one of its own. */
const APART = { from: 60_000, count: 5_000 } as const;

/**
 * Runs as root before a control program and moves its real user id out of the way. The saved id stays root's. So
 * while the program takes the effective id of the workspace user to signal that user's processes, none of them can
 * signal it (they match neither its real nor its saved id), and its signals reach no process of root or of another
 * control program. Node cannot set the real id alone, Perl can.
 */
export const PERL = '/usr/bin/perl';
export const APART_RUN = `$< = ${APART.from} + $$ % ${APART.count}; $< >= ${APART.from} or exit 126; exec @ARGV; exit 127`;

/** The most the server's output file holds before it starts over. */
export const LOG_BYTES = 1024 * 1024;

const STAT = `
const fs = require('node:fs');
function stat(path) {
  try {
    const text = fs.readFileSync(path, 'latin1');
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return { state: fields[0], group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch {
    return null;
  }
}
const ended = (state) => state === 'Z' || state === 'X';
const pids = () => fs.readdirSync('/proc').filter((name) => /^[0-9]+$/.test(name)).map(Number);
`;

/**
 * Runs as root behind `APART_RUN`, so that no ordinary process of the workspace can stop or end it, and starts no
 * helper that could be. Arguments: mode, session id of the server, its start time, user id of the workspace, and one
 * more for some modes. It only ever signals processes of that user.
 *
 * `freeze` stops everything of the user at once and ends what is not in the server's session, until two looks in a
 * row find every thread of the session at rest and unchanged. It prints a digest of those threads with their
 * context switch counts. `resume` continues the session, unless something of the user ran meanwhile, which also a
 * process shows that woke and stopped again: its counts differ from the digest. `check` only says so. `spare` ends
 * what is not in the session like `freeze`, continues the rest and prints how many it ended. `end` ends the session
 * and continues everything else. `kill` ends everything of the user.
 */
export const CONTROL = `${STAT}${String.raw`
const { createHash } = require('node:crypto');
const [mode, ...args] = process.argv.slice(1);
const [session, since, uid] = [Number(args[0]), args[1], Number(args[2])];
const extra = args[3];
if (process.geteuid() !== 0 || !(uid > 0)) process.exit(126);
const isServer = () => {
  const leader = stat('/proc/' + session + '/stat');
  return leader !== null && leader.session === session && leader.start === since && !ended(leader.state);
};
// The kernel escapes line ends in a process name but nothing else, so only they separate the lines.
const fields = (path) =>
  new Map(
    fs.readFileSync(path, 'latin1').split('\n').map((line) => {
      const at = line.indexOf(':\t');
      return [line.slice(0, at), line.slice(at + 2)];
    }),
  );
const apart = (id) => id >= ${APART.from} && id < ${APART.from + APART.count};
// Every thread counts: the first one of a process may have ended while others still write.
function processes() {
  const found = [];
  for (const pid of pids()) {
    let ids;
    let threads;
    try {
      // Real, effective, saved and file system id: whatever has any of them is the user's.
      ids = fields('/proc/' + pid + '/status').get('Uid').split('\t').map(Number);
      threads = fs.readdirSync('/proc/' + pid + '/task').map(Number);
    } catch {
      continue;
    }
    if (!ids.includes(uid) || apart(ids[0])) continue;
    const main = stat('/proc/' + pid + '/stat');
    if (!main) continue;
    const states = threads.map((id) => ({ id, ...stat('/proc/' + pid + '/task/' + id + '/stat') })).filter((t) => t.state);
    found.push({
      pid,
      group: main.group,
      session: main.session,
      threads: states,
      live: states.some((thread) => !ended(thread.state)),
      resting: states.every((thread) => ended(thread.state) || thread.state === 'T' || thread.state === 't'),
    });
  }
  return found;
}
// What the threads of the session have done so far. A stopped thread that is not continued does not change it.
function digest(found) {
  const lines = [];
  for (const one of found) {
    if (one.session !== session) continue;
    for (const thread of one.threads) {
      if (ended(thread.state)) continue;
      try {
        const status = fields('/proc/' + one.pid + '/task/' + thread.id + '/status');
        const counts = [status.get('voluntary_ctxt_switches'), status.get('nonvoluntary_ctxt_switches')];
        if (counts.includes(undefined)) process.exit(${PREVIEW_EXIT.unstable});
        lines.push([thread.id, thread.start, ...counts].join(' '));
      } catch {
        lines.push(thread.id + ' gone');
      }
    }
  }
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}
// A process may be gone by now. Any other failure must not pass unnoticed.
const signal = (pid, name) => {
  try {
    process.kill(pid, name);
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
  }
};
// One system call with the user's id reaches all of the user's processes at once, so none can fork away.
const everything = (name) => {
  process.seteuid(uid);
  try {
    signal(-1, name);
  } finally {
    process.seteuid(0);
  }
};
const pause = (milliseconds = 10) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

// Stops everything and ends the strangers until the session is at rest, which it says with a digest.
function settle() {
  const deadline = Date.now() + 2000;
  const strangers = new Set();
  const known = new Set();
  let calm = 0;
  let before = '';
  let stuck = false;
  while (true) {
    if (!isServer()) return { gone: true, strangers };
    everything('SIGSTOP');
    let settled = true;
    let blocked = false;
    const found = processes();
    for (const one of found) {
      if (one.session !== session) {
        if (!one.live) continue;
        strangers.add(one.pid);
        signal(one.pid, 'SIGKILL');
        settled = false;
        continue;
      }
      if (!known.has(one.pid)) settled = false;
      known.add(one.pid);
      if (one.resting) continue;
      blocked ||= one.threads.some((thread) => thread.state === 'D');
      signal(-one.group, 'SIGSTOP');
      settled = false;
    }
    const now = settled ? digest(found) : '';
    calm = settled ? (now === before ? calm + 1 : 1) : 0;
    before = now;
    if (calm >= 2) return { digest: now, strangers };
    if (Date.now() > deadline) return { strangers };
    // A thread that stays in an uninterruptible wait may wait for a stopped one, as a parent does between vfork
    // and exec. Let the session go on for a moment, then stop everything again.
    if (blocked && stuck) {
      for (const one of found) if (one.session === session) signal(one.pid, 'SIGCONT');
      pause(2);
      blocked = false;
    } else pause();
    stuck = blocked;
  }
}

function listening(port) {
  const hex = Number(port).toString(16).toUpperCase().padStart(4, '0');
  const loopback = (address) =>
    address.length === 8
      ? address.endsWith('7F')
      : address === '00000000000000000000000001000000' || /^0{16}FFFF0000[0-9A-F]{6}7F$/.test(address);
  let found = 'none';
  for (const path of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let lines = [];
    try {
      lines = fs.readFileSync(path, 'latin1').split('\n').slice(1);
    } catch {}
    for (const line of lines) {
      const [, local = '', , state] = line.trim().split(/\s+/);
      const [address, at] = local.split(':');
      if (state !== '0A' || at !== hex) continue;
      if (!loopback(address)) found = 'open';
      else if (found === 'none') found = 'loopback';
    }
  }
  return found;
}

if (mode === 'alive') {
  if (!isServer()) process.exit(${PREVIEW_EXIT.gone});
  // With a port: whether something listens there right now. A server may open it anew, so the caller decides.
  if (extra && listening(extra) === 'none') process.exit(${PREVIEW_EXIT.deaf});
  process.exit(0);
}
if (mode === 'kill') {
  const deadline = Date.now() + 5000;
  while (true) {
    everything('SIGKILL');
    const live = processes().filter((found) => found.live);
    if (live.length === 0) process.exit(0);
    for (const { pid } of live) signal(pid, 'SIGKILL');
    if (Date.now() > deadline) process.exit(${PREVIEW_EXIT.unstable});
    pause();
  }
}
if (mode === 'end') {
  const deadline = Date.now() + 2000;
  let code = 0;
  while (true) {
    const leader = stat('/proc/' + session + '/stat');
    // Another process has the id by now, so nothing of the server is left.
    if (leader && leader.start !== since) break;
    const live = processes().filter((one) => one.session === session && one.live);
    if (live.length === 0) break;
    for (const { pid, group } of live) {
      signal(-group, 'SIGKILL');
      signal(pid, 'SIGKILL');
    }
    if (Date.now() > deadline) {
      code = ${PREVIEW_EXIT.unstable};
      break;
    }
    pause();
  }
  // The server may have stopped the command that runs beside it.
  everything('SIGCONT');
  process.exit(code);
}
if (mode === 'freeze' || mode === 'spare') {
  const result = settle();
  if (mode === 'spare') {
    everything('SIGCONT');
    process.stdout.write(String(result.strangers.size));
  } else if (result.digest) process.stdout.write(result.digest);
  process.exitCode = result.gone ? ${PREVIEW_EXIT.gone} : result.digest ? 0 : ${PREVIEW_EXIT.unstable};
} else if (mode === 'resume' || mode === 'check') {
  const found = processes();
  const ran = found.some((one) => (one.session === session ? !one.resting : one.live));
  if (ran || !isServer() || (extra && digest(found) !== extra)) process.exit(${PREVIEW_EXIT.woke});
  if (mode === 'resume') for (const { pid } of found) signal(pid, 'SIGCONT');
} else if (mode === 'listeners') {
  process.stdout.write(listening(extra));
} else if (mode === 'tail') {
  // The file is the user's to replace, so it is read with the user's rights only.
  process.setgroups([]);
  process.setegid(uid);
  process.seteuid(uid);
  try {
    const file = fs.openSync(extra, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const info = fs.fstatSync(file);
    if (info.isFile()) {
      const bytes = Buffer.alloc(Math.min(info.size, 65536));
      const read = fs.readSync(file, bytes, 0, bytes.length, info.size - bytes.length);
      process.stdout.write(bytes.subarray(0, read));
    }
  } catch {}
} else process.exit(2);
`}`;

/**
 * Runs as the workspace user. `launch log argv…` starts `serve` in a session of its own and prints its process id
 * and start time. `serve` runs the command, keeps its output in the file, and stays as long as anything is left in
 * its session, so that its id stays taken.
 */
export const PREVIEW = `${STAT}${String.raw`
const { spawn } = require('node:child_process');
const [mode, ...args] = process.argv.slice(1);
const LIMIT = ${LOG_BYTES};

if (mode === 'launch') {
  const [log, ...command] = args;
  fs.rmSync(log, { recursive: true, force: true });
  const child = spawn(process.execPath, [...process.execArgv, '--', 'serve', log, ...command], {
    detached: true,
    stdio: 'ignore',
  });
  child.once('spawn', () => {
    const own = stat('/proc/' + child.pid + '/stat');
    if (!own) process.exit(1);
    process.stdout.write(child.pid + ' ' + own.start, () => process.exit(0));
  });
  child.once('error', () => process.exit(1));
}

if (mode === 'serve') {
  const [log, program, ...rest] = args;
  const file = fs.openSync(log, 'wx');
  let size = 0;
  const write = (chunk) => {
    const part = chunk.length > LIMIT ? chunk.subarray(chunk.length - LIMIT) : chunk;
    try {
      if (size + part.length > LIMIT) {
        fs.ftruncateSync(file, 0);
        size = 0;
      }
      size += fs.writeSync(file, part, 0, part.length, size);
    } catch {}
  };
  let running = true;
  const child = spawn(program, rest, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', write);
  child.stderr?.on('data', write);
  child.once('error', (error) => {
    running = false;
    write(Buffer.from('The command could not be started: ' + error.message + '\n'));
  });
  child.once('exit', (code, signal) => {
    running = false;
    write(Buffer.from('[the server command ended with ' + (signal ?? 'exit code ' + code) + ']\n'));
  });
  setInterval(() => {
    if (running) return;
    const others = pids().some((pid) => {
      if (pid === process.pid) return false;
      const other = stat('/proc/' + pid + '/stat');
      return other !== null && other.session === process.pid && !ended(other.state);
    });
    if (!others) process.exit(0);
  }, 200);
}
`}`;
