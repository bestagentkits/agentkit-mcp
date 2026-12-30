import {
  type LiveOutput,
  OutputBuffer,
  type OutputCursor,
  type StoredOutput,
  type WorkspaceJob,
} from '@agentkit-mcp/swarm';
import { type JobCommand, SandboxError } from './protocol.js';

type Start = Extract<JobCommand, { action: 'start-v2' }>;
type Terminal = Exclude<WorkspaceJob['state'], 'running'>;
interface RecordOfJob {
  attempt: string;
  instance: string;
  generation: string;
  digest: string;
  job: WorkspaceJob;
  stopping?: Terminal;
}
interface Host {
  /** Terminates the entire VM. The guest may have become root, so a list of PIDs is not proof. */
  kill(): Promise<void>;
  park(): Promise<void>;
  /** Check live authority, funds and instance identity. */
  alive(instance: string): Promise<boolean>;
  serial<T>(call: () => Promise<T>): Promise<T>;
}
interface Started {
  instance: string;
  deadlineAt: number;
  run: (
    timeoutMs: number,
    log: (chunk: Uint8Array) => void,
    current: () => boolean,
  ) => Promise<{
    timedOut: boolean;
    exitCode: number;
    truncated: boolean;
  }>;
}
const ACTIVE = 'activeJob';
const LOG = 'jobLog';
const MAX_MS = 3_600_000;
const receipt = (id: string) => 'job:' + id;

/**
 * One writer per workspace. Only the controller owns the exit channel. Never accept a guest PID,
 * exit-code file, or guest-supplied callback as proof of completion. The alarm fences a lost
 * controller by destroying its VM before another writer can proceed. All transitions are serialized
 * with workspace operations except destruction, which always wins.
 */
export class Jobs {
  private observer: { generation: string; output: OutputBuffer } | undefined;
  private last: OutputBuffer | undefined;
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly host: Host,
  ) {}

  private async active() {
    const item = await this.ctx.storage.get<RecordOfJob>(ACTIVE);
    return item?.job.state === 'running' ? item : undefined;
  }

  async idle() {
    if (await this.active())
      throw new SandboxError('state_conflict', 'A build is running. Check its status or cancel it first.');
  }

  async handle(action: JobCommand, prepare: (request: Start) => Promise<Started>): Promise<WorkspaceJob> {
    const { id } = action;
    if (action.action !== 'start-v2' && action.action !== 'status' && action.action !== 'cancel')
      throw new SandboxError('capability_denied', 'The build requires a current authority grant');
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new SandboxError('invalid_request', 'Invalid job id');
    const known = await this.ctx.storage.get<RecordOfJob>(receipt(id));
    // A delayed start must not survive an earlier cancellation. Keep tombstones until destruction.
    const count = known ? 0 : ((await this.ctx.storage.get<number>('jobCount')) ?? 0);
    if (!known && action.action === 'start-v2' && count >= 100)
      throw new SandboxError('limit_reached', 'The build receipt limit was reached');
    if (!known && action.action === 'cancel') {
      const job: WorkspaceJob = { id, state: 'cancelled', deadlineAt: Date.now(), exitCode: null, truncated: false };
      // No receipt is ever evicted. A full table itself fences all unknown IDs until destruction.
      if (count >= 100) return { ...job, deadlineAt: 0 };
      await this.ctx.storage.put({ jobCount: count + 1, [receipt(id)]: { job, digest: '' } });
      return job;
    }
    if (action.action === 'start-v2') {
      const digest = Array.from(
        new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(action.command)))),
        (b) => b.toString(16).padStart(2, '0'),
      ).join('');
      if (known) {
        if (known.digest !== digest) throw new SandboxError('state_conflict', 'This job id has already been used');
        if (known.job.state === 'running') await this.check();
        return (await this.ctx.storage.get<RecordOfJob>(receipt(id)))?.job ?? known.job;
      }
      // A replay returns its first receipt, even if the owner has since renewed authority.
      if (!Number.isSafeInteger(action.authorityUntil) || action.authorityUntil <= Date.now())
        throw new SandboxError('authority_lapsed', 'The build needs an active grant');
      await this.idle();
      const { timeoutMs, maxOutputBytes, argv } = action.command;
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > MAX_MS ||
        !Number.isSafeInteger(maxOutputBytes) ||
        maxOutputBytes < 1 ||
        maxOutputBytes > 96_000 ||
        !argv.length ||
        argv.some((arg) => arg.includes('\0')) ||
        JSON.stringify(argv).length > 128_000
      )
        throw new SandboxError('invalid_request', 'Invalid command or job limits');
      const start = await prepare(action);
      const now = Date.now();
      if (action.authorityUntil <= now) throw new SandboxError('authority_lapsed', 'The build grant expired');
      const deadlineAt = Math.min(start.deadlineAt, action.authorityUntil, now + timeoutMs);
      if (deadlineAt <= now) throw new SandboxError('budget_exhausted', 'The job has no time left');
      const generation = crypto.randomUUID();
      const record: RecordOfJob = {
        attempt: this.ctx.id.name ?? this.ctx.id.toString(),
        instance: start.instance,
        generation,
        digest,
        job: { id, state: 'running', deadlineAt, exitCode: null, truncated: false },
      };
      const output = new OutputBuffer();
      output.begin(now);
      await this.ctx.storage.setAlarm(
        Math.min(deadlineAt, now + 30_000, (await this.ctx.storage.getAlarm()) ?? Infinity),
      );
      await this.ctx.storage.put({
        jobCount: count + 1,
        [receipt(id)]: record,
        [ACTIVE]: record,
        [LOG]: { id, stored: output.toStore() },
      });
      await this.ctx.storage.sync();
      this.observer = { generation, output };
      this.last = output;
      const current = () => this.observer?.generation === generation;
      const watch = async () => {
        if (!(await this.host.alive(record.instance))) return this.host.serial(() => this.end(record, 'interrupted'));
        const left = deadlineAt - Date.now();
        if (left <= 0) return this.host.serial(() => this.end(record, 'timed_out'));
        const result = await start.run(
          left,
          (bytes) => {
            if (current()) output.write(bytes, Date.now());
          },
          current,
        );
        await this.host.serial(() =>
          this.end(record, result.timedOut || Date.now() >= deadlineAt ? 'timed_out' : 'completed', result),
        );
      };
      const work = watch()
        .catch(() => this.host.serial(() => this.end(record, 'interrupted')))
        .catch(() => {
          // The alarm already owns cleanup. Never expose an exception or report an uncertain success.
        });
      this.ctx.waitUntil?.(work);
      return record.job;
    }
    if (!known) throw new SandboxError('not_found', 'No such job');
    if (known.job.state !== 'running') return known.job;
    if (action.action === 'cancel') await this.end(known, 'cancelled');
    else await this.check();
    return (await this.ctx.storage.get<RecordOfJob>(receipt(id)))?.job ?? known.job;
  }

  async logs(id: string, cursor: OutputCursor | null): Promise<LiveOutput> {
    const last = await this.ctx.storage.get<{ id: string; stored: StoredOutput }>(LOG);
    if (last?.id !== id) throw new SandboxError('not_found', 'This job has no retained output');
    this.last ??= new OutputBuffer(last.stored);
    return this.last.read(cursor, Date.now());
  }

  /** Returns the next supervision deadline. No next command is issued on a lost start response. */
  async check(cancel = false): Promise<number | undefined> {
    const active = await this.active();
    if (!active) return;
    if (
      cancel ||
      active.stopping ||
      active.generation !== this.observer?.generation ||
      !(await this.host.alive(active.instance))
    ) {
      await this.end(active, cancel ? 'cancelled' : 'interrupted');
    } else if (Date.now() >= active.job.deadlineAt) await this.end(active, 'timed_out');
    else {
      await this.ctx.storage.put(LOG, { id: active.job.id, stored: this.observer.output.toStore() });
      return Math.min(active.job.deadlineAt, Date.now() + 30_000);
    }
  }

  private async end(record: RecordOfJob, reason: Terminal, result?: { exitCode: number; truncated: boolean }) {
    const active = await this.active();
    if (!active || active.generation !== record.generation || (await this.ctx.storage.get('destroying'))) return;
    const observer = this.observer;
    const id = record.job.id;
    const completed =
      reason === 'completed' && active.generation === observer?.generation && (await this.host.alive(active.instance));
    const state = active.stopping ?? (completed ? 'completed' : reason === 'completed' ? 'interrupted' : reason);
    this.observer = undefined;
    if (state === 'completed') {
      // Capture an authorized patch and end the VM, including children outside the original process group.
      await this.host.park();
    } else {
      // If termination fails or the DO restarts, the writer remains fenced until the alarm confirms it.
      await this.ctx.storage.put(ACTIVE, { ...active, stopping: state });
      await this.host.kill();
    }
    if ((await this.ctx.storage.get('destroying')) || (await this.active())?.generation !== record.generation) return;
    const exitCode = state === 'completed' ? (result?.exitCode ?? null) : null;
    observer?.output.finish(exitCode, Date.now());
    const finished: RecordOfJob = {
      ...record,
      job: { ...record.job, state, exitCode, truncated: result?.truncated ?? true },
    };
    await this.ctx.storage.put({
      [ACTIVE]: finished,
      [receipt(id)]: finished,
      ...(observer && { [LOG]: { id, stored: observer.output.toStore() } }),
    });
  }
}
