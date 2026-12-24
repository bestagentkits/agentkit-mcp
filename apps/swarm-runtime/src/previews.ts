/**
 * The previews of one run, kept in its object: which server of which attempt may be visited, the one-time
 * entries and the sessions of the person, and the traffic so far. Addresses and entries are secrets; only
 * hashes of entries and sessions are stored, and none of it is logged.
 *
 * A preview is open only while the attempt that serves it may work: every look asks the run again, so that
 * pausing, waiting, publishing, cancelling and the end of the work show at once. The server itself is then
 * stopped by `sweep`.
 */
import {
  type PreviewCloseCause,
  type PreviewCommand,
  type PreviewEntry,
  type Result,
  type RunAccess,
  refuse,
  type SwarmCoordinator,
} from '@agentkit-mcp/swarm';
import { mintLabel, RANDOM_BYTES } from '@agentkit-mcp/swarm-preview/label';
import { PREVIEW_LIMITS, type PreviewAddress, type PreviewSession } from '@agentkit-mcp/swarm-preview/runtime';
import { type Env, previewStatus, stopPreview } from './env.js';

export const PREVIEW_TIMES = {
  grantMs: 60_000,
  sessionMs: 10 * 60_000,
  /** How long an answer of the sandbox that the server runs is used again. */
  statusMs: 5_000,
  /** Below the time in which the preview Worker gives up on a check. */
  askMs: 2_500,
  stopMs: 10_000,
  retryMs: 5_000,
} as const;
const SESSIONS = 2;
const GRANTS_PER_HOUR = 20;
/** After this many failures the sandbox is left to end the server itself, with the idle workspace. */
const STOP_TRIES = 20;
const PREFIX = 'preview:';
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const MIN_KEY_LENGTH = 32;

/** The attempt that starts a preview. */
export interface PreviewOwner {
  attemptId: string;
  fence: number;
  assignmentId: string;
  runId: string;
  /** Whose run it is, where the dispatch names it. */
  owner?: string;
}

interface PreviewRecord {
  attemptId: string;
  fence: number;
  assignmentId: string;
  ownerHash: string | null;
  runId: string;
  /** New for every start, so an old address never reaches a new server. */
  label: string;
  state: 'starting' | 'ready' | 'closed';
  port: number;
  /** When the sandbox started this very server. */
  since: number;
  grants: { hash: string; domain: string; expiresAt: number }[];
  /** When entries were handed out, for the limit of an hour. */
  issued: number[];
  sessions: { hash: string; domain: string; until: number }[];
  bytes: number;
  /** The server still has to be stopped: why, when to try again and how often it failed. */
  stop?: { reason: 'stopped' | 'publishing'; at: number; tries: number };
}

export class Previews {
  /** Only in memory: that the server answered, and until when this may be believed. */
  private readonly alive = new Map<string, number>();

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: Env,
    private readonly coordinator: SwarmCoordinator,
    private readonly now: () => number = Date.now,
  ) {}

  // ---------------------------------------------------------------- the agent's side

  /** Before the sandbox is asked. An earlier preview of the assignment is closed for good. */
  async starting(owner: PreviewOwner): Promise<Result<object>> {
    const runId = /^swr_([0-9a-f]{32})$/.exec(owner.runId)?.[1];
    const key = this.env.PREVIEW_LABEL_KEY;
    const unavailable = refuse('capability_denied', 'Previews are not available now. Go on without one');
    if (!runId || !key || key.length < MIN_KEY_LENGTH || this.env.PREVIEWS !== 'on') return unavailable;
    const label = await mintLabel(runId, crypto.getRandomValues(new Uint8Array(RANDOM_BYTES)), key);
    const ownerHash = owner.owner === undefined ? null : await hashOf(owner.owner);
    if (this.isBlocked(owner.runId, ownerHash)) return unavailable;
    if (!this.coordinator.mayUse(owner, 'sandbox.preview')) return unavailable;
    this.put({
      attemptId: owner.attemptId,
      fence: owner.fence,
      assignmentId: owner.assignmentId,
      ownerHash,
      runId: owner.runId,
      label,
      state: 'starting',
      port: 0,
      since: 0,
      grants: [],
      issued: [],
      sessions: [],
      bytes: 0,
    });
    this.coordinator.previewChanged(owner.attemptId, { state: 'starting' });
    return { ok: true };
  }

  /** The server answers. Refused when the preview was closed meanwhile, which then stays so. */
  ready(owner: PreviewOwner, server: { port: number; since: number }): Result<object> {
    const record = this.record(owner.assignmentId);
    if (record?.attemptId !== owner.attemptId || record.state !== 'starting' || !this.isUsable(record)) {
      return refuse('state_conflict', 'The preview was closed while the server started');
    }
    this.put({ ...record, state: 'ready', port: server.port, since: server.since });
    this.coordinator.previewChanged(owner.attemptId, { state: 'ready' });
    return { ok: true };
  }

  /** The agent or its sandbox ended the server, or never got one. Nothing is left to stop. */
  ended(owner: PreviewOwner, cause: PreviewCloseCause): void {
    const record = this.record(owner.assignmentId);
    if (record?.attemptId !== owner.attemptId) return;
    if (record.state !== 'closed') this.close(record, cause);
    const closed = this.record(owner.assignmentId);
    if (closed) this.put({ ...closed, stop: undefined });
  }

  // ---------------------------------------------------------------- the person's side

  async act(
    access: RunAccess,
    runId: string,
    assignmentId: string,
    command: PreviewCommand,
  ): Promise<Result<{ entry: PreviewEntry | null }>> {
    const allowed = this.coordinator.workspace(access, runId, assignmentId);
    if (!allowed.ok) return allowed;
    const record = this.record(assignmentId);
    if (command.action === 'close') {
      if (record && record.state !== 'closed') {
        this.close(record, 'stopped');
        await this.stop(assignmentId);
      }
      return { ok: true, entry: null };
    }
    const none = refuse('state_conflict', 'This preview is closed');
    if (record?.state !== 'ready' || !(await this.isOpen(record))) return none;
    if (command.action === 'keep') {
      const current = this.record(assignmentId);
      if (current?.label !== record.label || current.state !== 'ready') return none;
      const until = this.now() + PREVIEW_TIMES.sessionMs;
      const sessions = current.sessions.filter((one) => one.until > this.now()).map((one) => ({ ...one, until }));
      this.put({ ...current, sessions });
      return { ok: true, entry: null };
    }
    const grant = randomToken();
    const hash = await hashOf(grant);
    const current = this.record(assignmentId);
    if (current?.label !== record.label || current.state !== 'ready') return none;
    const now = this.now();
    const issued = current.issued.filter((at) => now - at < 60 * 60_000);
    if (issued.length >= GRANTS_PER_HOUR) {
      return refuse('limit_reached', 'This preview was opened very often. Wait a while and open it again');
    }
    const expiresAt = now + PREVIEW_TIMES.grantMs;
    this.put({
      ...current,
      issued: [...issued, now],
      grants: [...current.grants.filter((one) => one.expiresAt > now), { hash, domain: command.domain, expiresAt }],
    });
    return { ok: true, entry: { label: current.label, grant, expiresAt } };
  }

  // ---------------------------------------------------------------- the preview Worker's side

  async exchange(preview: PreviewAddress, grant: string): Promise<{ session: string } | null> {
    if (!TOKEN.test(grant)) return null;
    const hash = await hashOf(grant);
    const found = this.labelled(preview);
    if (found?.state !== 'ready' || !this.isUsable(found)) return null;
    const index = found.grants.findIndex(
      (one) => one.hash === hash && one.domain === preview.domain && one.expiresAt > this.now(),
    );
    if (index < 0) return null;
    // Taken out in the same turn as it was found, so a second exchange of it finds nothing.
    this.put({ ...found, grants: found.grants.filter((_, at) => at !== index) });
    const session = randomToken();
    const sessionHash = await hashOf(session);
    const record = this.labelled(preview);
    if (record?.state !== 'ready') return null;
    const now = this.now();
    const sessions = [
      ...record.sessions.filter((one) => one.until > now),
      { hash: sessionHash, domain: preview.domain, until: now + PREVIEW_TIMES.sessionMs },
    ].slice(-SESSIONS);
    this.put({ ...record, sessions });
    return { session };
  }

  async check(preview: PreviewAddress, session: string): Promise<PreviewSession | null> {
    if (!TOKEN.test(session)) return null;
    const hash = await hashOf(session);
    const valid = (record: PreviewRecord | undefined) =>
      record?.state === 'ready' &&
      record.sessions.some((one) => one.hash === hash && one.domain === preview.domain && one.until > this.now());
    const record = this.labelled(preview);
    if (!record || !valid(record) || !(await this.isOpen(record))) return null;
    const current = this.labelled(preview);
    if (!current || !valid(current)) return null;
    return { port: current.port, capability: await this.capability(current) };
  }

  async reserve(preview: PreviewAddress, capability: string, bytes: number): Promise<boolean> {
    if (!(Number.isSafeInteger(bytes) && bytes > 0) || !(await this.holds(preview, capability))) return false;
    const record = this.labelled(preview);
    if (record?.state !== 'ready') return false;
    if (record.bytes + bytes > PREVIEW_LIMITS.totalBytes) return false;
    this.put({ ...record, bytes: record.bytes + bytes });
    return true;
  }

  /** Where a visit goes: the workspace, and the server in it. Null unless the capability is the current one. */
  async target(preview: PreviewAddress, capability: string): Promise<{ key: string; since: number } | null> {
    if (!(await this.holds(preview, capability))) return null;
    const record = this.labelled(preview);
    return record?.state === 'ready' ? { key: record.attemptId, since: record.since } : null;
  }

  // ---------------------------------------------------------------- upkeep

  /** Closes what may no longer be open and stops those servers. When to come back, or null. */
  async sweep(): Promise<number | null> {
    let next: number | null = null;
    for (const record of this.records()) {
      if (record.state !== 'closed' && !this.isUsable(record)) this.close(record, 'work_ended');
      const due = this.record(record.assignmentId)?.stop;
      if (due && due.at <= this.now()) await this.stop(record.assignmentId);
      const owed = this.record(record.assignmentId)?.stop;
      if (owed) next = Math.min(next ?? owed.at, owed.at);
    }
    return next;
  }

  clear(): void {
    for (const record of this.records()) this.storage.kv.delete(PREFIX + record.assignmentId);
    this.alive.clear();
  }

  // ----------------------------------------------------------------

  private isUsable(record: PreviewRecord): boolean {
    return (
      this.env.PREVIEWS === 'on' &&
      !this.isBlocked(record.runId, record.ownerHash) &&
      this.coordinator.mayUse(record, 'sandbox.preview')
    );
  }

  /** Whether the server of a ready preview may be visited now. No answer of the sandbox is a no. */
  private async isOpen(record: PreviewRecord): Promise<boolean> {
    if (!this.isUsable(record)) return false;
    if ((this.alive.get(record.label) ?? 0) > this.now()) return true;
    const found = await within(previewStatus(this.env, record.attemptId), PREVIEW_TIMES.askMs);
    const current = this.record(record.assignmentId);
    if (current?.label !== record.label || current.state !== 'ready' || !this.isUsable(current)) return false;
    if (found === null) return false;
    if (found.state === 'ready' && found.startedAt === record.since) {
      this.alive.set(record.label, this.now() + PREVIEW_TIMES.statusMs);
      return true;
    }
    this.close(current, found.state === 'closed' ? causeOf(found.reason) : 'server_ended');
    const closed = this.record(record.assignmentId);
    // The sandbox says that nothing runs, or it is another server, which is not ours to stop.
    if (closed) this.put({ ...closed, stop: undefined });
    return false;
  }

  /** Marks the preview closed and tells the person. Stopping the server is owed from here on. */
  private close(record: PreviewRecord, cause: PreviewCloseCause): void {
    this.alive.delete(record.label);
    this.put({
      ...record,
      state: 'closed',
      grants: [],
      sessions: [],
      stop: { reason: cause === 'publishing' ? 'publishing' : 'stopped', at: this.now(), tries: 0 },
    });
    this.coordinator.previewChanged(record.attemptId, { state: 'closed', reason: cause });
  }

  private async stop(assignmentId: string): Promise<void> {
    const record = this.record(assignmentId);
    if (!record?.stop) return;
    const stopped = await within(stopPreview(this.env, record.attemptId, record.stop.reason), PREVIEW_TIMES.stopMs);
    const current = this.record(assignmentId);
    if (current?.label !== record.label || !current.stop) return;
    const tries = current.stop.tries + 1;
    if (stopped === null) console.warn('swarm run: a preview server could not be stopped');
    this.put({
      ...current,
      stop:
        stopped !== null || tries >= STOP_TRIES
          ? undefined
          : { ...current.stop, tries, at: this.now() + PREVIEW_TIMES.retryMs },
    });
    // The alarm has to come back for it.
    if (stopped === null) await this.storage.setAlarm(this.now() + PREVIEW_TIMES.retryMs);
  }

  private async holds(preview: PreviewAddress, capability: string): Promise<boolean> {
    const record = this.labelled(preview);
    if (record?.state !== 'ready') return false;
    if (capability !== (await this.capability(record))) return false;
    return this.isOpen(record);
  }

  /** Follows from the address and the key, so nothing more is stored. */
  private async capability(record: PreviewRecord): Promise<string> {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(this.env.PREVIEW_LABEL_KEY ?? ''),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(`swarm-preview-capability:v1\n${record.label}`));
    return base64url(new Uint8Array(mac));
  }

  private isBlocked(runId: string, ownerHash: string | null): boolean {
    const blocked = (this.env.PREVIEW_BLOCKED ?? '').split(/[\s,]+/);
    return blocked.includes(runId) || (ownerHash !== null && blocked.includes(ownerHash));
  }

  private labelled(preview: PreviewAddress): PreviewRecord | undefined {
    return this.records().find((record) => record.label === preview.label && record.runId === `swr_${preview.runId}`);
  }

  private records(): PreviewRecord[] {
    return [...this.storage.kv.list<PreviewRecord>({ prefix: PREFIX })].map(([, record]) => record);
  }

  private record(assignmentId: string): PreviewRecord | undefined {
    return this.storage.kv.get<PreviewRecord>(PREFIX + assignmentId);
  }

  private put(record: PreviewRecord): void {
    this.storage.kv.put(PREFIX + record.assignmentId, record);
  }
}

/** What the reason of a sandbox means for the person. */
export function causeOf(reason: string): PreviewCloseCause {
  if (reason === 'stopped' || reason === 'publishing') return reason;
  return reason === 'paid_time' ? 'time_ended' : 'server_ended';
}

async function within<T>(call: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, ms, null);
  });
  try {
    return await Promise.race([call, late]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

export async function hashOf(text: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
