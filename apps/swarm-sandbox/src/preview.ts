/**
 * The one preview server of a workspace. Its record is what the object stored; the processes in the container
 * decide whether it is still true.
 */
import { OutputBuffer } from '@agentkit-mcp/swarm';
import { APART_RUN, CONTROL, NODE, PERL, PREVIEW, PREVIEW_EXIT } from './preview-scripts.js';
import { type PreviewCloseReason, type PreviewState, SandboxError } from './protocol.js';

/** The server's output in the container, outside the workspace so that it is never part of the change. */
export const PREVIEW_LOG = '/tmp/swarm-preview.log';

const USER = 'node';
const USER_ID = 1000;
/**
 * How long a start waits for an answer, and how long nothing may listen on the port of a ready server before the
 * preview is closed. Only tests use shorter ones.
 */
export const PREVIEW_LIMITS = { startMs: 60_000, deafMs: 60_000 };
/** The least a server has to answer again, after what had left its session is gone. */
const AGAIN_MS = 10_000;
/** The fewest looks, all of which found nothing listening, that close a ready server. */
const DEAF_LOOKS = 3;
/** How long, and how often, the port has to be open on loopback only before a start is given up. */
const LOOPBACK = { ms: 5_000, looks: 3 };
const CALL_MS = 15_000;
const OUTPUT_CHARS = 4_000;

interface PreviewRecord {
  state: 'starting' | 'ready' | 'closed';
  port: number;
  /** The session of the server, and when its leader started: together they cannot be mistaken for another one. */
  sid: number;
  since: string;
  startedAt: number;
  /** Set before the session is stopped, so that it is continued also when this object is lost meanwhile. */
  paused: boolean;
  /** Nothing of a closed preview runs any more. */
  gone: boolean;
  /** The server's session was ended; what had left it may still run until the next cleanup. */
  ended?: boolean;
  /** An attempt to end the processes failed. */
  unconfirmed?: boolean;
  reason?: PreviewCloseReason;
  output?: string;
}

/** For the modes of `CONTROL` that act on no particular server. */
const NO_SERVER = { sid: 0, since: '0' };

export interface PreviewStart {
  argv: readonly string[];
  cwd: string;
  env: Record<string, string>;
  port: number;
  /** Why the start must be given up now, or null. */
  interrupted: () => PreviewCloseReason | null;
}

export class PreviewServer {
  private starting = false;
  /** Set for the whole of an `atRest`, during which only that may signal the server. */
  private pausing = false;
  /** How often an `atRest` has begun or ended, so that a look can tell that one did meanwhile. */
  private pauses = 0;
  /** The server on whose port the last looks found nothing: since when, and how many. Kept in memory only. */
  private silent: { server: string; since: number; looks: number } | null = null;
  /** The end of the server's session that runs beside the queue of operations. */
  private ending: Promise<void> = Promise.resolve();
  /** Changes of the record happen one after another. */
  private writing: Promise<unknown> = Promise.resolve();

  /** `limits` is asked at each use, because the owner may not be fully built when this is. */
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly limits: () => typeof PREVIEW_LIMITS = () => PREVIEW_LIMITS,
  ) {}

  /** The session that the cleanup around a command leaves alone, or null. */
  async spared(): Promise<{ sid: number; since: string } | null> {
    const record = await this.record();
    return record?.state === 'ready' ? record : null;
  }

  /** Closes and ends what runs: one server per workspace, and nothing else of the user between commands. */
  async clear(): Promise<void> {
    await this.close('stopped');
    await this.kill();
  }

  /** Starts a server where `clear` has made room. */
  async start({ argv, cwd, env, port, interrupted }: PreviewStart): Promise<PreviewState> {
    this.starting = true;
    try {
      const launched = await this.program(PREVIEW, ['launch', PREVIEW_LOG, ...argv], { user: USER, cwd, env });
      const [, sid, since] = /^(\d+) (\d+)$/.exec(launched.text) ?? [];
      if (launched.code !== 0 || !sid || !since) {
        await this.kill();
        throw new SandboxError(
          'sandbox_unavailable',
          'The preview server could not be started. Start it again; if that fails too, stop the workspace and open it again',
        );
      }
      const startedAt = Date.now();
      const record: PreviewRecord = {
        state: 'starting',
        port,
        sid: Number(sid),
        since,
        startedAt,
        paused: false,
        gone: false,
      };
      await this.write(() => this.ctx.storage.put('preview', record));
      const failed =
        (await this.waitForAnswer(record, interrupted, this.limits().startMs)) ??
        (await this.staysInSession(record, interrupted)) ??
        interrupted();
      if (failed === null) {
        // A close that came meanwhile wins: the record then stays closed.
        await this.update(record, { state: 'ready' });
      } else await this.close(failed);
      const now = (await this.record()) ?? { ...record, state: 'closed' as const, reason: failed ?? 'interrupted' };
      if (now.state !== 'closed') return view(now);
      if (this.running()) {
        await this.kill();
        await this.update(record, { output: await this.output() });
      }
      return view((await this.record()) ?? now);
    } finally {
      this.starting = false;
    }
  }

  /** Where a visit goes: the port of the ready server that was started at `startedAt`. Reads only. */
  async visited(startedAt: number): Promise<number | 'paused' | null> {
    const record = await this.record();
    if (record?.state !== 'ready' || record.startedAt !== startedAt || !this.running()) return null;
    return this.pausing || record.paused ? 'paused' : record.port;
  }

  /** Records why the preview ends; the first reason stays. Ending the processes is `stop` or `end`. */
  async close(reason: PreviewCloseReason): Promise<void> {
    await this.write(async () => {
      const record = await this.record();
      if (record && record.state !== 'closed') {
        await this.ctx.storage.put('preview', { ...record, state: 'closed', reason });
      }
    });
  }

  /** Closes the preview and ends everything it started. Throws when that cannot be proven. */
  async stop(reason: PreviewCloseReason): Promise<void> {
    await this.close(reason);
    const record = await this.record();
    if (record && !record.gone && this.running()) await this.kill();
  }

  /**
   * Ends the server's session at once, beside whatever runs, which goes on. Nothing is signalled during an
   * `atRest`, whose own end does this: a process that ends could wake another one and make the result inexact.
   * What had left the session is ended by the command that runs, or by the next operation.
   */
  async end(): Promise<void> {
    const record = await this.record();
    if (this.pausing || record?.state !== 'closed' || record.gone || record.ended || !this.running()) return;
    this.ending = this.control('end', record).then(({ code }) =>
      this.update(record, code === 0 ? { ended: true, unconfirmed: false } : { unconfirmed: true }),
    );
    await this.ending;
  }

  /** The container ended, and everything in it. */
  async lost(): Promise<void> {
    const record = await this.record();
    if (record && !record.gone) await this.update(record, { gone: true, paused: false, unconfirmed: false });
  }

  /** Whether an earlier operation, or an earlier instance of the object, left something undone. */
  async unsettled(): Promise<boolean> {
    const record = await this.record();
    if (!record || !this.running()) return false;
    return record.state === 'closed' ? !record.gone : record.state === 'ready' && record.paused;
  }

  /**
   * Finishes that. It never fails, so that a container that no longer answers can still be replaced; `atRest`
   * and `stop` insist on it where it matters.
   */
  async settle(): Promise<void> {
    if (!(await this.unsettled())) return;
    const record = await this.record();
    if (!record) return;
    await (record.state === 'closed' ? this.kill() : this.resume(record)).catch(() =>
      console.warn('the preview server could not be settled'),
    );
  }

  /**
   * Runs `work` while the server is stopped and nothing else of the user runs. A server that cannot be brought to
   * rest is ended first, and one that ran during `work` is ended and `work` repeated: an exact result wins.
   */
  async atRest<T>(work: () => Promise<T>, { repeat = true } = {}): Promise<T> {
    this.pausing = true;
    this.pauses += 1;
    this.silent = null;
    try {
      await this.ending;
      const record = await this.record();
      if (record?.state !== 'ready') {
        // Also a closed preview must really be gone.
        if (record && !record.gone && this.running()) await this.kill();
        return await work();
      }
      await this.update(record, { paused: true });
      const frozen = await this.control('freeze', record);
      if (frozen.code !== 0) {
        await this.stop(frozen.code === PREVIEW_EXIT.gone ? 'exited' : 'capture');
        if (frozen.code === PREVIEW_EXIT.gone) await this.update(record, { output: await this.output() });
        return await work();
      }
      let result: T;
      try {
        result = await work();
      } catch (error) {
        await this.resume(record, frozen.text);
        throw error;
      }
      if ((await this.resume(record, frozen.text)) || !repeat) return result;
      return await work();
    } finally {
      this.pausing = false;
      this.pauses += 1;
      this.silent = null;
      // A close during all this left the server to it.
      await this.end();
    }
  }

  /**
   * Reads only, apart from recording that a server has ended or has not listened for a minute, which also ends
   * it. A look or two never end a server: one that restarts is not listening for a moment.
   */
  async status(): Promise<PreviewState> {
    const record = await this.record();
    if (!record) return { state: 'none' };
    if (record.state === 'closed') return view(record);
    if (!this.running()) {
      await this.update(record, { state: 'closed', reason: 'container_lost', gone: true });
    } else if (record.state === 'starting') {
      if (this.starting) return view(record);
      await this.update(record, { state: 'closed', reason: 'interrupted' });
    } else if (this.pausing) {
      return view(record);
    } else {
      const { pauses } = this;
      const { code } = await this.control('alive', record, String(record.port));
      if (code === PREVIEW_EXIT.gone) {
        await this.update(record, { state: 'closed', reason: 'exited', output: await this.output() });
        // The leader has ended, but what it started may still run.
        await this.end();
      } else if (code !== PREVIEW_EXIT.deaf) {
        this.silent = null;
        return view(record);
      } else {
        // A pause began or ended during the look, which then says nothing about the server.
        if (pauses !== this.pauses) return view(record);
        const server = `${record.sid} ${record.since}`;
        if (this.silent?.server !== server) this.silent = { server, since: Date.now(), looks: 0 };
        this.silent.looks += 1;
        if (this.silent.looks < DEAF_LOOKS || Date.now() - this.silent.since < this.limits().deafMs) {
          const hint = `The server is not listening on port ${record.port} right now. If that lasts a minute, the preview is closed.`;
          return { state: 'ready', port: record.port, startedAt: record.startedAt, hint };
        }
        await this.update(record, { state: 'closed', reason: 'no_listener', output: await this.output() });
        await this.end();
      }
    }
    return view((await this.record()) ?? record);
  }

  /** Continues a paused server, or ends it when it was closed meanwhile. False when it had run. */
  private async resume(record: PreviewRecord, still = ''): Promise<boolean> {
    const closed = (await this.record())?.state === 'closed';
    const { code } = await this.control(closed ? 'check' : 'resume', record, still);
    if (code !== 0) {
      await this.stop('capture');
      return false;
    }
    await this.update(record, { paused: false });
    if (closed) await this.kill();
    return true;
  }

  /**
   * The cleanup around each command ends what left the session of the server. It runs once before the server
   * counts as started, so that a server which only answers from outside is not promised to anybody.
   */
  private async staysInSession(
    record: PreviewRecord,
    interrupted: PreviewStart['interrupted'],
  ): Promise<PreviewCloseReason | null> {
    const spare = await this.control('spare', record);
    if (spare.code === PREVIEW_EXIT.gone) return 'exited';
    if (spare.code !== 0) return 'capture';
    // Nothing was ended, so the answer the server gave still holds.
    if (Number(spare.text) === 0) return interrupted();
    const rest = Math.max(record.startedAt + this.limits().startMs - Date.now(), AGAIN_MS);
    const failed = await this.waitForAnswer(record, interrupted, rest);
    return failed === null ? null : (interrupted() ?? 'left_session');
  }

  private async waitForAnswer(
    record: PreviewRecord,
    interrupted: PreviewStart['interrupted'],
    milliseconds: number,
  ): Promise<PreviewCloseReason | null> {
    const container = this.ctx.container;
    const abort = new AbortController();
    const until = Date.now() + milliseconds;
    let attempt: Promise<boolean> | undefined;
    let checkedAt = Date.now();
    // The looks in a row that found the port open on loopback only, and when the first of them was.
    let looks = 0;
    let since = 0;
    try {
      while (true) {
        const reason = interrupted();
        if (reason) return reason;
        // Kept while it waits, because a first answer may need long, for example to build the page.
        attempt ??= Promise.resolve(
          container?.getTcpPort(record.port).fetch(`http://localhost:${record.port}/`, {
            redirect: 'manual',
            signal: abort.signal,
          }),
        ).then(
          (response) => {
            void response?.body?.cancel().catch(() => {});
            return response !== undefined;
          },
          () => false,
        );
        const answered = await Promise.race([attempt, sleep(500).then(() => null)]);
        if (answered === true || Date.now() - checkedAt >= 1_000) {
          checkedAt = Date.now();
          const { code } = await this.control('alive', record);
          if (code === PREVIEW_EXIT.gone) return 'exited';
          // A port that stays on loopback will not answer from outside, so the rest of the wait is pointless.
          if (answered !== true) {
            if ((await this.listeners(record.port)) !== 'loopback') looks = 0;
            else {
              if (looks === 0) since = checkedAt;
              looks += 1;
              const long = looks >= LOOPBACK.looks && Date.now() - since >= LOOPBACK.ms;
              if (long && code === 0) return interrupted() ?? 'loopback_only';
            }
          }
        }
        if (answered === true) {
          // An answer alone proves nothing: some ways into a container also reach its loopback address.
          return interrupted() ?? ((await this.listeners(record.port)) === 'loopback' ? 'loopback_only' : null);
        }
        if (Date.now() >= until) break;
        if (answered === false) {
          attempt = undefined;
          await sleep(250);
        }
      }
    } finally {
      abort.abort();
    }
    const found = await this.listeners(record.port);
    if (found === 'loopback') return 'loopback_only';
    return found === 'open' ? 'no_http' : 'no_listener';
  }

  /** `open`, `loopback` or `none`: on which addresses something listens on the port. */
  private async listeners(port: number): Promise<string> {
    return (await this.control('listeners', NO_SERVER, String(port))).text;
  }

  /** The end of what the server printed, cleaned like the output of a command. */
  private async output(): Promise<string> {
    const { bytes } = await this.control('tail', NO_SERVER, PREVIEW_LOG);
    const buffer = new OutputBuffer();
    const now = Date.now();
    buffer.begin(now);
    buffer.write(bytes, now);
    buffer.finish(null, now);
    return buffer.read(null, now).text.slice(-OUTPUT_CHARS);
  }

  private async kill(): Promise<void> {
    const record = await this.record();
    const { code } = await this.control('kill', record ?? NO_SERVER);
    if (code !== 0) {
      if (record) await this.update(record, { unconfirmed: true });
      throw new SandboxError(
        'sandbox_unavailable',
        'The preview server could not be stopped. Call stopPreview again; if that keeps failing, destroy the workspace and open a new one from the last checkpoint',
      );
    }
    if (record) await this.update(record, { gone: true, paused: false, unconfirmed: false });
  }

  /** Runs a mode of `CONTROL` as root, where no ordinary process of the workspace can stop it. */
  private control(mode: string, { sid, since }: { sid: number; since: string }, ...more: string[]) {
    const args = [mode, String(sid), since, String(USER_ID), ...more];
    return this.program(CONTROL, args, { user: 'root', wrapper: [PERL, '-e', APART_RUN] });
  }

  private async program(
    code: string,
    args: string[],
    {
      user,
      cwd = '/',
      env = {},
      wrapper = [],
    }: { user: string; cwd?: string; env?: Record<string, string>; wrapper?: string[] },
  ): Promise<{ code: number | null; bytes: Uint8Array; text: string }> {
    const run = async () => {
      const options = { cwd, user, env, stderr: 'ignore' } as const;
      const process = await this.ctx.container?.exec([...wrapper, NODE, '-e', code, '--', ...args], options);
      if (!process) return null;
      const bytes = new Uint8Array(await new Response(process.stdout).arrayBuffer());
      return { code: await process.exitCode, bytes, text: new TextDecoder().decode(bytes) };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), CALL_MS);
    });
    const answer = await Promise.race([run(), late])
      .catch(() => null)
      .finally(() => clearTimeout(timer));
    return answer ?? { code: null, bytes: new Uint8Array(), text: '' };
  }

  private running(): boolean {
    return this.ctx.container?.running === true;
  }

  private record(): Promise<PreviewRecord | undefined> {
    return this.ctx.storage.get<PreviewRecord>('preview');
  }

  private write<T>(change: () => Promise<T>): Promise<T> {
    const result = this.writing.then(change);
    this.writing = result.catch(() => {});
    return result;
  }

  /** Changes the record of this very server; another one, or none, stays as it is. A closed one stays closed. */
  private async update(of: PreviewRecord, change: Partial<PreviewRecord>): Promise<void> {
    await this.write(async () => {
      const record = await this.record();
      if (record?.sid !== of.sid || record.since !== of.since) return;
      const { state, reason, ...rest } = change;
      const closing = record.state === 'closed' ? {} : { ...(state && { state }), ...(reason && { reason }) };
      await this.ctx.storage.put('preview', { ...record, ...rest, ...closing });
    });
  }
}

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function view(record: PreviewRecord): PreviewState {
  const { state, port, startedAt, reason = 'interrupted', output = '', unconfirmed } = record;
  return state === 'closed' ? closedPreview(reason, port, output, unconfirmed) : { state, port, startedAt };
}

export function closedPreview(
  reason: PreviewCloseReason,
  port: number | null,
  output = '',
  unconfirmed = false,
): PreviewState {
  const pending = unconfirmed
    ? ' Its processes are not confirmed to have ended: call stopPreview again, or destroy the workspace.'
    : '';
  return { state: 'closed', port, reason, message: MESSAGES[reason](port ?? 0) + pending, output };
}

const MESSAGES: Record<PreviewCloseReason, (port: number) => string> = {
  stopped: () => 'The preview was closed. Start the server again when you need it.',
  publishing: () =>
    'The preview was closed because the work is being published. Start the server again if the work goes on.',
  exited: () =>
    'The server command ended. Read the end of its output, then start a command that keeps the server running in the foreground.',
  no_listener: (port) =>
    `Nothing listens on port ${port}. Start a command that serves this port and stays in the foreground, and read the end of its output.`,
  loopback_only: (port) =>
    `The server on port ${port} listens only on 127.0.0.1. Start it so that it listens on 0.0.0.0, for example with --host 0.0.0.0.`,
  no_http: (port) =>
    `Port ${port} is open but gave no HTTP answer within a minute. Start a server that speaks plain HTTP on this port.`,
  left_session: (port) =>
    `The server on port ${port} did not answer again after the processes outside the session of its command were ended. If the server or something it needs runs there, start it in the foreground, without setsid, a daemon mode or detached processes; else start it again.`,
  capture: () =>
    'The server could not be kept still, which saving the work needs, so it was closed. Start it again; if this repeats, start one that does not keep writing files or waking itself.',
  workspace_stopped: () => 'The workspace was stopped. Open it and start the server again.',
  idle: () => 'The workspace stopped after a time without work. Open it and start the server again.',
  paid_time: () => 'The paid time of the workspace ran out. Pay for more time, open it and start the server again.',
  destroyed: () => 'The workspace was removed. Open a new one to run a server.',
  container_lost: () => 'The container of the workspace ended. Open the workspace and start the server again.',
  interrupted: () => 'The start was interrupted. Start the server again.',
};
