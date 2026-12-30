import type { infer as Infer } from 'zod/v4';
import {
  type ActivityTag,
  ActivityTagSchema,
  type ArtifactRef,
  ArtifactRefSchema,
  type AssignmentRequest,
  type AssignmentState,
  type AssignmentView,
  type AttemptUsage,
  type Capability,
  type Checkpoint,
  CheckpointSchema,
  CONTRACT_LIMITS,
  EffectKindSchema,
  type EVENT_TYPES,
  EXTENDED_READS,
  IdSchema,
  isTerminalAssignmentState,
  isTerminalRunState,
  type MessageDraft,
  MessageDraftSchema,
  type Overlap,
  type PiObservation,
  PiObservationSchema,
  type PreviewView,
  type RepositoryTarget,
  type RunAccess,
  type RunCommand,
  RunCommandSchema,
  type RunInput,
  type RunMessages,
  type RunRequest,
  RunRequestSchema,
  type RunSnapshot,
  type RunState,
  type Spend,
  type SwarmEvent,
  type Usage,
  type WorkspaceState,
} from './contracts.js';
import { STAGE_SCHEMA, type StageSample, timing } from './diagnostics.js';
import { describeIssues, type Result, refuse, type SwarmError, swarmError } from './errors.js';
import { linkedGroup, Mailbox, MESSAGE_SCHEMA, type Member, type Question } from './messages.js';
import { isMicros, type Micros } from './money.js';
import { type Edit, type PatchFile, sharedEdit } from './patch-paths.js';
import type {
  AttemptDispatch,
  AttemptExecutor,
  AttemptRef,
  OwnerWord,
  PeerMessage,
  RunMail,
  SendResult,
  SwarmRuntime,
  SyncSql,
  WorkResult,
} from './ports.js';
import { workspaceProfile, workspaceSliceMicros } from './prices.js';
import { withoutJoinedSecrets } from './secrets.js';
import { TRANSCRIPT_LIMITS, type TranscriptDraft, TranscriptDraftSchema, type TranscriptRead } from './transcript.js';
import { TRANSCRIPT_SCHEMA, TranscriptLog } from './transcript-log.js';
import { type TrialAuthority, TrialPool } from './trial.js';
import { WORKSPACE_SLICE_MS, type WorkspaceMeter, WorkspaceMeterSchema, workspaceSliceId } from './workspace-meter.js';

/**
 * The durable state machine of a run. It is the only writer of run state and the only place that
 * grants spending, external effects and new attempts; agents ask it and never decide for it.
 *
 * Every public method is one storage transaction. Work for the executor (start, stop, destroy) is
 * written to an outbox in the same transaction and delivered by {@link SwarmCoordinator.tick}, so a
 * crash between the two loses nothing.
 */

/** Notices, in percent of the cap, sent once each. */
export const BUDGET_NOTICES = [50, 80, 95] as const;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** How long a tick waits for its deliveries. Slower ones go on beside later ticks. */
const PATIENCE_MS = 1_000;
/** How soon to look again while a delivery is open, in case the process that waits for it dies. */
const RECHECK_MS = 5_000;
/**
 * How long work that still runs has to save and end once the review time began. Then the review starts
 * without it. In a short review time it has half of it at most.
 */
const LATEST_REVIEW_MS = 10 * 60_000;
/** How many agents may wait for each other's replies in a row, so that no wait depends on many others. */
const MAX_WAIT_CHAIN = 2;

/** Per attempt, including reconnects and every tool in a parallel round. */
const MAX_OBSERVATIONS = 256;
/** How long an assignment may be ready or wait for money before the owner is told what it waits for. */
const STARVED_MS = 30 * 60_000;
/** Overlapping files that a run shows. */
const MAX_OVERLAPS = 100;
/** Files of one patch that are compared. More than a pull request can hold. */
const MAX_PATCH_PATHS = 1_000;
const PUBLISH: Capability = 'repo.publish_draft';
const UPDATE: Capability = 'repo.update_draft';

const SCHEMA = [
  STAGE_SCHEMA,
  'CREATE TABLE IF NOT EXISTS swarm_tool_start(run_id TEXT,attempt TEXT,task INTEGER,at INTEGER,PRIMARY KEY(run_id,attempt,task))',
  `CREATE TABLE IF NOT EXISTS swarm_run (
     run_id TEXT PRIMARY KEY, owner TEXT NOT NULL, client_id TEXT NOT NULL, grant_id TEXT,
     request TEXT NOT NULL, state TEXT NOT NULL, reason TEXT, revision INTEGER NOT NULL, last_seq INTEGER NOT NULL,
     fence INTEGER NOT NULL, cap INTEGER, notice INTEGER NOT NULL, paused INTEGER NOT NULL, ending TEXT,
     authority_until INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
     deadline_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, purged INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS swarm_assignment (
     run_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL, state TEXT NOT NULL,
     attempts INTEGER NOT NULL, losses INTEGER NOT NULL, turns INTEGER NOT NULL, reason TEXT, summary TEXT,
     checkpoint TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (run_id, id))`,
  `CREATE TABLE IF NOT EXISTS swarm_attempt (
     attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, assignment_id TEXT NOT NULL, fence INTEGER NOT NULL,
     state TEXT NOT NULL, finished INTEGER NOT NULL, lost INTEGER NOT NULL, due_at INTEGER,
     wait TEXT, wait_need INTEGER, wait_until INTEGER, wait_request TEXT)`,
  'CREATE INDEX IF NOT EXISTS swarm_attempt_run ON swarm_attempt (run_id, assignment_id, fence)',
  `CREATE TABLE IF NOT EXISTS swarm_event (
     run_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, type TEXT NOT NULL,
     assignment_id TEXT, attempt_id TEXT, text TEXT, data TEXT NOT NULL, PRIMARY KEY (run_id, seq))`,
  `CREATE TABLE IF NOT EXISTS swarm_observation (
     run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, task_id INTEGER NOT NULL, stage TEXT NOT NULL,
     PRIMARY KEY (run_id, attempt_id, task_id, stage))`,
  `CREATE TABLE IF NOT EXISTS swarm_call (
     run_id TEXT NOT NULL, call_id TEXT NOT NULL, attempt_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
     kind TEXT NOT NULL, state TEXT NOT NULL, reserved INTEGER NOT NULL, actual INTEGER NOT NULL, usage TEXT,
     at INTEGER NOT NULL, PRIMARY KEY (run_id, call_id))`,
  'CREATE INDEX IF NOT EXISTS swarm_call_attempt ON swarm_call (attempt_id)',
  'CREATE TABLE IF NOT EXISTS swarm_call_end(run_id TEXT NOT NULL,call_id TEXT NOT NULL,ended INTEGER NOT NULL,limited INTEGER NOT NULL,PRIMARY KEY(run_id,call_id))',
  `CREATE TABLE IF NOT EXISTS swarm_effect (
     run_id TEXT NOT NULL, effect_key TEXT NOT NULL, attempt_id TEXT NOT NULL, assignment_id TEXT NOT NULL,
     kind TEXT NOT NULL, target TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL, receipt TEXT,
     at INTEGER NOT NULL, PRIMARY KEY (run_id, effect_key))`,
  `CREATE TABLE IF NOT EXISTS swarm_artifact (
     run_id TEXT NOT NULL, id TEXT NOT NULL, assignment_id TEXT NOT NULL, ref TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY (run_id, id))`,
  `CREATE TABLE IF NOT EXISTS swarm_approval (
     run_id TEXT NOT NULL, request_id TEXT NOT NULL, assignment_id TEXT NOT NULL, action TEXT NOT NULL,
     state TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run_id, request_id))`,
  `CREATE TABLE IF NOT EXISTS swarm_command (
     run_id TEXT NOT NULL, command_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (run_id, command_id))`,
  `CREATE TABLE IF NOT EXISTS swarm_outbox (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, fence INTEGER NOT NULL, kind TEXT NOT NULL,
     wake TEXT, tries INTEGER NOT NULL, due_at INTEGER NOT NULL, ordinal INTEGER NOT NULL)`,
  // What the owner said that needs no more delivery: an agent read it, or the owner knows none will.
  `CREATE TABLE IF NOT EXISTS swarm_heard (
     run_id TEXT NOT NULL, word_id TEXT NOT NULL, PRIMARY KEY (run_id, word_id))`,
  // Model requests that ended without an answer and that the work repeats. Those that a restart or the loss
  // of the agent cut off are counted, those that a pause stopped are not.
  `CREATE TABLE IF NOT EXISTS swarm_cut_off (
     run_id TEXT NOT NULL, call_id TEXT NOT NULL, assignment_id TEXT NOT NULL, counted INTEGER NOT NULL,
     PRIMARY KEY (run_id, call_id))`,
  // The most tokens each model call could use, for runs with a token limit.
  `CREATE TABLE IF NOT EXISTS swarm_call_tokens (
     run_id TEXT NOT NULL, call_id TEXT NOT NULL, reserved INTEGER NOT NULL, PRIMARY KEY (run_id, call_id))`,
  // The tool calls of runs that limit them. A call that is repeated keeps its id, so it is one row.
  `CREATE TABLE IF NOT EXISTS swarm_tool_call (
     run_id TEXT NOT NULL, assignment_id TEXT NOT NULL, call_id TEXT NOT NULL,
     PRIMARY KEY (run_id, assignment_id, call_id))`,
  // Since when an assignment waits, or since when a woken one has money promised to it and how much.
  `CREATE TABLE IF NOT EXISTS swarm_assignment_control (
     run_id TEXT NOT NULL, assignment_id TEXT NOT NULL, at INTEGER NOT NULL, promised INTEGER,
     PRIMARY KEY (run_id, assignment_id))`,
  // That an assignment has to end before the run does, with the first reason, and since when its finished
  // work is being published.
  `CREATE TABLE IF NOT EXISTS swarm_assignment_end (
     run_id TEXT NOT NULL, assignment_id TEXT NOT NULL, ending TEXT, reason TEXT, at INTEGER NOT NULL,
     delivering_at INTEGER, PRIMARY KEY (run_id, assignment_id))`,
  // Finished work whose draft is open and whose checks are followed: what of that is under way.
  `CREATE TABLE IF NOT EXISTS swarm_following (
     run_id TEXT NOT NULL, assignment_id TEXT NOT NULL, phase TEXT NOT NULL,
     PRIMARY KEY (run_id, assignment_id))`,
  // What a person may be told about the preview of an assignment. Its address and its secrets are not here.
  `CREATE TABLE IF NOT EXISTS swarm_preview (
     run_id TEXT NOT NULL, assignment_id TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
     PRIMARY KEY (run_id, assignment_id))`,
  // Since when an assignment could work but does not, and whether the owner was told of it.
  `CREATE TABLE IF NOT EXISTS swarm_starved (
     run_id TEXT NOT NULL, assignment_id TEXT NOT NULL, since INTEGER, told INTEGER NOT NULL,
     PRIMARY KEY (run_id, assignment_id))`,
  `CREATE TABLE IF NOT EXISTS swarm_patch_path (
     run_id TEXT NOT NULL, artifact_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (run_id, artifact_id, path))`,
  // Old checkpoints have paths but no coordinates. Both indexes are removed along with the artifacts.
  `CREATE TABLE IF NOT EXISTS swarm_patch_edit (
     run_id TEXT NOT NULL, artifact_id TEXT NOT NULL, path TEXT NOT NULL, edits TEXT NOT NULL,
     PRIMARY KEY (run_id, artifact_id, path))`,
  ...MESSAGE_SCHEMA,
  ...TRANSCRIPT_SCHEMA,
];

interface RunRow {
  run_id: string;
  owner: string;
  client_id: string;
  grant_id: string | null;
  request: string;
  state: RunState;
  reason: string | null;
  revision: number;
  last_seq: number;
  fence: number;
  /** Null for a run without a cap. */
  cap: number | null;
  notice: number;
  paused: number;
  /** Why the run is being wound down; null while it may still start work. */
  ending: 'cancel' | 'revoke' | 'deadline' | null;
  authority_until: number;
  created_at: number;
  updated_at: number;
  deadline_at: number;
  expires_at: number;
  purged: number;
}
interface AssignmentRow {
  id: string;
  ordinal: number;
  state: AssignmentState;
  attempts: number;
  losses: number;
  turns: number;
  reason: string | null;
  summary: string | null;
  checkpoint: string | null;
  updated_at: number;
}
/**
 * `running` works; `stopping` was asked to stop; `parked` stopped on its own terms and can continue;
 * `terminating` lost its authority and its compute is being destroyed; `ended` is over.
 */
type AttemptState = 'running' | 'stopping' | 'parked' | 'terminating' | 'ended';
type WaitKind = 'stop' | 'approval' | 'budget' | 'timer' | 'reply' | 'tokens';
interface AttemptRow {
  attempt_id: string;
  run_id: string;
  assignment_id: string;
  fence: number;
  state: AttemptState;
  finished: number;
  lost: number;
  /** Lease end while running, null until the agent is first contacted; forced stop while stopping. */
  due_at: number | null;
  wait: WaitKind | null;
  wait_need: number | null;
  wait_until: number | null;
  wait_request: string | null;
}
interface EndRow {
  assignment_id: string;
  /** `stop` by a command, `time` when the review time began; null while only a delivery is recorded. */
  ending: 'stop' | 'time' | null;
  reason: string | null;
  delivering_at: number | null;
}
interface Review {
  id: string;
  reserveMicros: Micros;
  /** From then on other work may only save, end and publish. */
  startsAt: number;
  /** From then on the review waits for nothing. */
  latestAt: number;
}
interface OutboxRow {
  id: string;
  run_id: string;
  attempt_id: string;
  fence: number;
  kind: 'dispatch' | 'stop' | 'terminate' | 'steer';
  wake: AttemptDispatch['wake'];
  tries: number;
  due_at: number;
}
interface CallRow {
  usage: string | null;
  call_id: string;
  attempt_id: string;
  kind: string;
  state: 'held' | 'settled' | 'released' | 'unknown';
  reserved: number;
  actual: number;
}
interface EffectRow {
  effect_key: string;
  attempt_id: string;
  kind: string;
  target: string;
  digest: string;
  state: 'started' | 'applied' | 'unknown';
  receipt: string | null;
}

export type Park =
  | { for: 'stop' }
  | { for: 'approval'; requestId: string }
  /** Others hold the rest of the token limit; `needTokens` is what the refused call would reserve. */
  | { for: 'tokens'; needTokens: number }
  /** `needMicros` is the reservation that was refused. */
  | { for: 'budget'; needMicros: Micros }
  | { for: 'timer'; until: number }
  /** The answer to a question that this work asked, as long as it can be answered. */
  | { for: 'reply'; questionId: string };

export type EffectGrant =
  /** Perform the effect now, once, and report it. */
  | { effect: 'proceed' }
  | { effect: 'applied'; receipt: string | null }
  /** It may have happened. Look at the target, then report what is there with `settleEffect`. */
  | { effect: 'unknown' };

/** What publishing finished work needs to know. The run decides it, never the agent. */
export interface PublishTerms {
  runId: string;
  assignmentId: string;
  title: string;
  target: RepositoryTarget;
  github: NonNullable<RunRequest['github']>;
  /** What this assignment cost, without the rest of the run. */
  actualMicros: Micros;
  /** False while a cost is unknown, or workspace time is not settled or not fully counted: it may be higher. */
  isCostKnown: boolean;
  deadlineAt: number;
  /** When this work has to be over, which with a closing review is before the run ends. */
  workEndsAt: number;
  /** Failing checks of the open draft may be fixed and pushed to it. */
  mayUpdate: boolean;
  /** Other work waits for this result, so it does not wait for the checks of the draft. */
  isAwaited: boolean;
  /** The run has a closing review that has not succeeded so far. */
  isUnreviewed: boolean;
  /** Other finished work that changes some of the same files. */
  overlaps: { title: string; paths: string[]; sameLocation?: true }[];
}

/**
 * How often an assignment may repeat model requests that were cut off. Each may be paid twice, so the
 * number is fixed, and neither a wait nor another attempt starts the count again.
 */
const CUT_OFF_REPEATS = 3;

const BUSY = 'Another agent is performing this effect right now';
const DONE: Result<object> = { ok: true };
/** Attempts in these states take no more messages. */
const GONE: readonly AttemptState[] = ['terminating', 'ended'];
const WITHOUT_REPLY = 'Go on without the answer: decide it yourself and say so in your summary';
const REVIEW_TIME = 'The time for this work is over, because the rest of the run is for its review';
const STALE = 'This attempt no longer owns the assignment';

export class SwarmCoordinator implements SwarmRuntime {
  private parsed: { text: string; request: RunRequest } | null = null;
  private readonly sql: SyncSql;
  private readonly executor: AttemptExecutor;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onWork: () => void;
  private readonly mailbox: Mailbox;
  private readonly transcriptLog: TranscriptLog;
  private readonly trial?: TrialPool;
  /** Attempts with a delivery under way in this process. */
  private readonly delivering = new Set<string>();

  constructor(options: {
    sql: SyncSql;
    executor: AttemptExecutor;
    /** Isolated staging coordinator only. No request can opt itself into this mode. */
    trial?: TrialAuthority;
    now?: () => number;
    newId?: () => string;
    /** Called after any change; arrange for `tick()` to run soon. */
    onWork?: () => void;
  }) {
    this.sql = options.sql;
    this.executor = options.executor;
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.onWork = options.onWork ?? (() => {});
    for (const statement of SCHEMA) this.sql.all(statement);
    this.mailbox = new Mailbox(this.sql);
    this.transcriptLog = new TranscriptLog(this.sql, this.now);
    if (options.trial) this.trial = new TrialPool(this.sql, options.trial);
    else if (this.sql.all("SELECT 1 FROM sqlite_master WHERE name='trial_profile'").length)
      throw new Error('Reopen a trial database with its pinned profile');
  }

  /** Revoke admission, dispatch and spending without discarding pending settlements. */
  stopTrial(): void {
    if (!this.trial) throw new Error('Not a staging trial');
    this.change(() => {
      this.trial?.stop();
      this.advanceAll();
    });
  }

  // ---------------------------------------------------------------- gateway side

  async submit(input: RunRequest): Promise<Result<{ run: RunSnapshot; created: boolean }>> {
    const parsed = RunRequestSchema.safeParse(input);
    if (!parsed.success) return refuse('invalid_request', describeIssues(parsed.error));
    const request = parsed.data;
    const body = JSON.stringify(request);
    // A waiting ticket needs only a commitment to the request. Never persist the prompt twice.
    const digest = this.trial
      ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join('')
      : '';
    return this.change(() => {
      const now = this.now();
      const found = this.run(request.runId);
      if (found) {
        const access: RunAccess = { as: 'client', principal: request.principal };
        if (!permits(access, found)) return refuse('idempotency_conflict', 'This run id is already in use');
        if (this.isExpired(found)) return refuse('expired', 'This run has expired');
        if (found.request !== body) return refuse('idempotency_conflict', 'This run id was used for another request');
        return { ok: true, run: this.snapshot(found), created: false };
      }
      if (request.deadlineAt <= now) return refuse('deadline_exceeded', 'The run deadline has passed');
      const admitted = this.trial?.admit(request, now, digest);
      if (admitted && !admitted.ok) return admitted;
      this.sql.all(
        `INSERT INTO swarm_run VALUES (?, ?, ?, ?, ?, 'planning', NULL, 0, 0, 0, ?, 0, 0, NULL, ?, ?, ?, ?, ?, 0)`,
        request.runId,
        request.principal.owner,
        request.principal.clientId,
        request.principal.grantId,
        body,
        request.budget.capMicros,
        request.authorityUntil,
        now,
        now,
        request.deadlineAt,
        request.expiresAt,
      );
      request.assignments.forEach((assignment, ordinal) => {
        this.sql.all(
          `INSERT INTO swarm_assignment VALUES (?, ?, ?, 'pending', 0, 0, 0, NULL, NULL, ?, ?)`,
          request.runId,
          assignment.id,
          ordinal,
          assignment.checkpoint ? JSON.stringify(assignment.checkpoint) : null,
          now,
        );
      });
      this.emit(request.runId, 'run.state', { data: { state: 'planning', reason: null } });
      this.advance(request.runId);
      return { ok: true, run: this.snapshot(this.mustRun(request.runId)), created: true };
    });
  }

  async inspect(access: RunAccess, runId: string): Promise<Result<{ run: RunSnapshot }>> {
    return this.sql.transaction(() => {
      const found = this.readable(access, runId);
      return found.ok ? { ok: true, run: this.snapshot(found.row) } : found;
    });
  }

  /**
   * The workspace that an assignment has now, for who may read the run. Its key is the id of the attempt and stays
   * inside the runtime. Changes nothing.
   */
  workspace(
    access: RunAccess,
    runId: string,
    assignmentId: string,
  ): Result<{ state: WorkspaceState; key: string | null }> {
    return this.sql.transaction((): Result<{ state: WorkspaceState; key: string | null }> => {
      const found = this.readable(access, runId);
      if (!found.ok) return found;
      const work = this.assignments(runId).find(({ id }) => id === assignmentId);
      if (!work) return refuse('not_found', 'No such assignment');
      if (this.request(found.row).profile !== 'coding' || work.attempts === 0) {
        return { ok: true, state: 'none', key: null };
      }
      const attempt = this.liveAttempt(runId, assignmentId);
      if (attempt && !GONE.includes(attempt.state)) {
        return { ok: true, state: attempt.state === 'parked' ? 'waiting' : 'running', key: attempt.attempt_id };
      }
      const isOver =
        found.row.ending !== null ||
        isTerminalAssignmentState(work.state) ||
        (this.endOf(runId, assignmentId)?.ending ?? null) !== null;
      return { ok: true, state: isOver ? 'ended' : 'waiting', key: null };
    });
  }

  async events(
    access: RunAccess,
    runId: string,
    page: { after: number; limit: number },
  ): Promise<Result<{ events: SwarmEvent[]; lastSeq: number }>> {
    return this.sql.transaction(() => {
      const found = this.readable(access, runId);
      if (!found.ok) return found;
      const rows = this.sql.all<{
        seq: number;
        at: number;
        type: SwarmEvent['type'];
        assignment_id: string | null;
        attempt_id: string | null;
        text: string | null;
        data: string;
      }>(
        // Owner messages stay in the existing command store and share its deletion lifecycle.
        // Never return the operator's instructions to the calling agent or a delegated client.
        access.as === 'owner'
          ? `SELECT e.seq,e.at,e.type,e.assignment_id,e.attempt_id,e.data,
             CASE WHEN e.type = 'steer.accepted' THEN json_extract(c.body,'$.text') ELSE e.text END AS text
             FROM swarm_event e LEFT JOIN swarm_command c ON e.type='steer.accepted' AND c.run_id=e.run_id
               AND c.command_id=json_extract(e.data,'$.commandId')
             WHERE e.run_id = ? AND e.seq > ? ORDER BY e.seq LIMIT ?`
          : 'SELECT * FROM swarm_event WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?',
        runId,
        page.after,
        Math.min(Math.max(1, page.limit), CONTRACT_LIMITS.eventsPerPage),
      );
      const events = rows.map((row) => ({
        seq: row.seq,
        at: row.at,
        type: row.type,
        assignmentId: row.assignment_id,
        attemptId: row.attempt_id,
        text:
          row.text && row.text.length > CONTRACT_LIMITS.eventTextChars
            ? `${row.text.slice(0, CONTRACT_LIMITS.eventTextChars - 1)}…`
            : row.text,
        data: JSON.parse(row.data) as SwarmEvent['data'],
      }));
      return { ok: true, events, lastSeq: found.row.last_seq };
    });
  }

  async command(access: RunAccess, runId: string, input: RunCommand): Promise<Result<{ run: RunSnapshot }>> {
    const parsed = RunCommandSchema.safeParse(input);
    if (!parsed.success) return refuse('invalid_request', describeIssues(parsed.error));
    const command = parsed.data;
    const body = JSON.stringify(command);
    return this.change(() => {
      const found = this.readable(access, runId);
      if (!found.ok) return found;
      const [seen] = this.sql.all<{ body: string }>(
        'SELECT body FROM swarm_command WHERE run_id = ? AND command_id = ?',
        runId,
        command.commandId,
      );
      if (seen) {
        if (seen.body !== body) return refuse('idempotency_conflict', 'This command id was used for another command');
        return { ok: true, run: this.snapshot(found.row) };
      }
      const applied = this.apply(access, found.row, command);
      if (!applied.ok) return applied;
      this.sql.all('INSERT INTO swarm_command VALUES (?, ?, ?)', runId, command.commandId, body);
      this.touch(runId);
      this.advance(runId);
      return { ok: true, run: this.snapshot(this.mustRun(runId)) };
    });
  }

  private apply(access: RunAccess, run: RunRow, command: RunCommand): Result<object> {
    const over = isTerminalRunState(run.state) || run.ending !== null;
    if (command.kind === 'cancel' || command.kind === 'revoke') {
      if (isTerminalRunState(run.state) || run.ending === 'revoke' || run.ending === command.kind) return DONE;
      this.sql.all('UPDATE swarm_run SET ending = ? WHERE run_id = ?', command.kind, run.run_id);
      return DONE;
    }
    if (over) return refuse('state_conflict', 'The run has ended or is ending');
    if (
      this.trial &&
      (command.kind === 'raise_cap' || command.kind === 'renew_authority' || !this.trial.allowed(this.now()))
    )
      return refuse('capability_denied', 'Trial authority cannot be extended');
    if (command.kind === 'pause' || command.kind === 'resume') {
      this.sql.all('UPDATE swarm_run SET paused = ? WHERE run_id = ?', command.kind === 'pause' ? 1 : 0, run.run_id);
      return DONE;
    }
    if (command.kind === 'steer') {
      const attempt = this.liveAttempt(run.run_id, command.assignmentId);
      const isStopped = this.endOf(run.run_id, command.assignmentId)?.ending;
      if (!attempt || attempt.state === 'terminating' || isStopped) {
        return refuse('state_conflict', 'No agent is working on this assignment right now');
      }
      this.post(attempt, 'steer', { id: messageId(run.run_id, command.commandId) });
      this.emit(run.run_id, 'steer.accepted', { attempt, data: { commandId: command.commandId } });
      return DONE;
    }
    if (command.kind === 'stop_assignment') {
      const { assignmentId } = command;
      if (this.trial && this.request(run).closing?.assignmentId === assignmentId)
        return refuse('capability_denied', 'Cancel the entire trial run to stop its closing review');
      const assignment = this.assignment(run.run_id, assignmentId);
      if (!assignment) return refuse('not_found', 'No such assignment');
      if (this.endOf(run.run_id, assignmentId)?.ending) return DONE;
      if (isTerminalAssignmentState(assignment.state)) return refuse('state_conflict', 'This work has already ended');
      const reason = swarmError('cancelled', 'This work was stopped. What was saved is kept.');
      this.recordEnd(run.run_id, assignmentId, 'stop', reason);
      return DONE;
    }
    if (command.kind === 'move_assignment') return this.move(run, command.assignmentId, command.before);
    // The rest widens or renews what the run may do. A client token may belong to an agent, so only
    // the owner surface, where the gateway has checked the decision itself, may send these.
    if (access.as !== 'owner') return refuse('capability_denied', 'Only the owner can decide this');
    if (command.kind === 'renew_authority') {
      this.sql.all(
        'UPDATE swarm_run SET authority_until = MAX(authority_until, MIN(?, expires_at)) WHERE run_id = ?',
        command.until,
        run.run_id,
      );
      return DONE;
    }
    if (command.kind === 'raise_cap') {
      if (run.cap === null) return refuse('invalid_request', 'This run has no cap to raise');
      if (command.capMicros <= run.cap) return refuse('invalid_request', 'The new cap must be above the current one');
      this.sql.all('UPDATE swarm_run SET cap = ? WHERE run_id = ?', command.capMicros, run.run_id);
      this.emit(run.run_id, 'budget.cap_raised', {
        data: { capMicros: command.capMicros, approvalId: command.approvalId },
      });
      return DONE;
    }
    const [request] = this.sql.all<{ state: string; assignment_id: string }>(
      'SELECT state, assignment_id FROM swarm_approval WHERE run_id = ? AND request_id = ?',
      run.run_id,
      command.requestId,
    );
    if (!request) return refuse('not_found', 'No such approval request');
    if (request.state !== 'pending') {
      return request.state === command.decision ? DONE : refuse('state_conflict', 'This request was already decided');
    }
    this.sql.all(
      'UPDATE swarm_approval SET state = ? WHERE run_id = ? AND request_id = ?',
      command.decision,
      run.run_id,
      command.requestId,
    );
    this.emit(run.run_id, 'approval.resolved', {
      assignmentId: request.assignment_id,
      data: { requestId: command.requestId, decision: command.decision },
    });
    // An agent that waits is woken with the decision. One that works already has to be told.
    const attempt = this.liveAttempt(run.run_id, request.assignment_id);
    if (attempt?.state === 'running') {
      this.post(attempt, 'steer', { id: wordKey(run.run_id, { kind: 'decision', id: command.requestId }) });
    }
    if (isTerminalAssignmentState(this.assignment(run.run_id, request.assignment_id).state)) {
      this.reportUnheard(run.run_id, request.assignment_id);
    }
    return DONE;
  }

  // ---------------------------------------------------------------- agent side

  /**
   * Keep the attempt's lease alive, and learn whether it should stop and when its work has to be over. With
   * `seen`, the highest number of a message it has, also what linked assignments wrote since.
   */
  heartbeat(ref: AttemptRef, seen?: number): Result<{ stop: boolean; deadlineAt: number; messages?: PeerMessage[] }> {
    return this.asWriter(ref, (run, attempt) => {
      const stop = !this.mayWork(run, attempt).ok;
      const messages = stop || seen === undefined ? [] : this.mailbox.unread(this.member(run, attempt), seen);
      return {
        ok: true,
        stop,
        deadlineAt: this.workEndsAt(run, attempt.assignment_id),
        ...(messages.length > 0 && { messages }),
      };
    });
  }

  /**
   * Store a message for linked assignments. It is stored when this returns ok, and the same id with the
   * same content is stored once. It starts no work: whoever still works gets it with a heartbeat, and
   * whoever starts later at the start. Only a reply wakes the one that parked for it.
   */
  sendMessage(ref: AttemptRef, draft: MessageDraft): SendResult {
    const parsed = MessageDraftSchema.safeParse(draft);
    if (!parsed.success) return refuse('invalid_request', describeIssues(parsed.error));
    let current: PeerMessage | undefined;
    const result = this.asWorker<{ version: number | null }>(ref, null, (run, attempt) => {
      const { kind } = parsed.data;
      const member = this.member(run, attempt);
      const sent = this.mailbox.send(member, parsed.data, this.now(), {
        hasEnded: (id) => this.readsNoMore(run.run_id, id),
        readFile: (file) => this.readableFile(run, attempt, file) !== null,
        workEndsAt: this.workEndsAt(run, attempt.assignment_id),
      });
      if (!sent.ok) {
        current = sent.current;
        return sent;
      }
      if (sent.isNew) {
        const { to } = sent;
        const reader = to === null ? 'all linked tasks' : `"${this.title(run, to)}"`;
        const text = `Sent a ${kind} to ${reader}`;
        this.emit(run.run_id, 'activity', { attempt, text, data: { phase: 'message' } });
      }
      return { ok: true, version: sent.version };
    });
    return result.ok || !current ? result : { ...result, current };
  }

  /** See {@link RunMail}. */
  readonly mail: RunMail = {
    messages: async (access, runId, assignmentId, after) =>
      this.sql.transaction((): Result<RunMessages> => {
        const found = this.readable(access, runId);
        if (!found.ok) return found;
        const { assignments } = this.request(found.row);
        if (!assignments.some(({ id }) => id === assignmentId)) return refuse('not_found', 'No such assignment');
        const member = { runId, id: assignmentId, group: linkedGroup(assignments, assignmentId) };
        return { ok: true, ...this.mailbox.page(member, after) };
      }),
  };

  /** All of one message, or the short form of every one that the attempt may read, its own included. */
  readMessages(ref: AttemptRef, id?: string): Result<{ messages: PeerMessage[] }> {
    return this.asWorker<{ messages: PeerMessage[] }>(ref, null, (run, attempt) => {
      const member = this.member(run, attempt);
      if (id === undefined) return { ok: true, messages: this.mailbox.list(member) };
      const found = this.mailbox.find(member, id);
      return found ? { ok: true, messages: [found] } : refuse('not_found', 'There is no message of that id');
    });
  }

  /** Whether the attempt may use this capability right now. Ask before every tool run. */
  authorize(ref: AttemptRef, capability: Capability): Result<{ authorityUntil?: number }> {
    return this.asWorker<{ authorityUntil?: number }>(ref, capability, (run) =>
      capability === 'sandbox.exec' && workspaceProfile(this.request(run).budget.priceVersion)
        ? { ok: true, authorityUntil: run.authority_until }
        : DONE,
    );
  }

  /** Whether the attempt may read the attached file of this name now, and which file that is. */
  authorizeInput(ref: AttemptRef, name: string): Result<{ input: RunInput }> {
    return this.asWorker<{ input: RunInput }>(ref, null, (run) => {
      const input = this.request(run).inputs?.find((file) => file.name === name);
      return input ? { ok: true, input } : refuse('capability_denied', 'This run was given no file of that name');
    });
  }

  /**
   * Whether the attempt may read this result file now: its own, one of work it waited for, one that a
   * message to it names, or any of the run for the closing review. One that exists but is not for it gets
   * the same answer as none.
   */
  authorizeResult(ref: AttemptRef, artifactId: string): Result<{ file: ArtifactRef }> {
    return this.asWorker<{ file: ArtifactRef }>(ref, null, (run, attempt) => {
      const file = this.readableFile(run, attempt, artifactId);
      return file ? { ok: true, file } : refuse('capability_denied', 'This work was given no result file of that name');
    });
  }

  private readableFile(run: RunRow, attempt: AttemptRow, artifactId: string): ArtifactRef | null {
    const [row] = this.sql.all<{ assignment_id: string; ref: string }>(
      'SELECT assignment_id, ref FROM swarm_artifact WHERE run_id = ? AND id = ?',
      run.run_id,
      artifactId,
    );
    if (!row) return null;
    const isGiven = [attempt.assignment_id, ...this.sources(run, attempt.assignment_id)].includes(row.assignment_id);
    if (!isGiven && !this.mailbox.names(this.member(run, attempt), artifactId)) return null;
    return JSON.parse(row.ref) as ArtifactRef;
  }

  /**
   * Record that the agent's end was accepted and that what is left is publishing it. Such work goes on in
   * the review time, until the end of the run.
   */
  markDelivering(ref: AttemptRef): Result<object> {
    return this.asWorker(ref, PUBLISH, (run, { assignment_id }) => {
      this.sql.all(
        `INSERT INTO swarm_assignment_end VALUES (?, ?, NULL, NULL, ?, ?)
         ON CONFLICT (run_id, assignment_id) DO UPDATE SET delivering_at = COALESCE(delivering_at, excluded.delivering_at)`,
        run.run_id,
        assignment_id,
        this.now(),
        this.now(),
      );
      this.touch(run.run_id);
      return DONE;
    });
  }

  /**
   * Record that the draft of finished work is open and what of its checks is under way. From here on the
   * work is done: a cancel, a stop, the time or a lost agent ends it as succeeded, with `summary`, which
   * says what is left to do if nothing more happens.
   */
  followDraft(ref: AttemptRef, phase: 'waiting' | 'fixing' | 'done', summary: string): Result<object> {
    return this.asWriter(ref, (run, { assignment_id }) => {
      this.recordFollowing(run.run_id, assignment_id, phase, summary);
      return DONE;
    });
  }

  /**
   * The same for a draft that was only now found to be open, perhaps after the attempt that opened it was
   * replaced. So it asks for no writer, only for the attempt that began the effect of `key`, once that
   * effect is applied. It starts following and never changes what was recorded already, so nothing that a
   * later attempt said is overwritten.
   */
  followFoundDraft(ref: AttemptRef, key: string, summary: string): Result<object> {
    return this.change(() => {
      const attempt = this.attempt(ref.attemptId);
      const run = attempt && this.run(attempt.run_id);
      if (!attempt || !run || this.isExpired(run) || attempt.fence !== ref.fence) {
        return refuse('stale_writer', STALE);
      }
      const effect = this.effect(run.run_id, key);
      const isOwn = effect?.attempt_id === attempt.attempt_id && effect.kind === 'pull_request';
      if (!isOwn || effect.state !== 'applied') return refuse('not_found', 'No such effect');
      const { assignment_id: id } = attempt;
      if (!this.capabilities(run, id).includes(UPDATE) || this.isAwaited(run, id)) {
        return refuse('capability_denied', 'The checks of this draft are not followed');
      }
      const isOver = run.ending === 'revoke' || isTerminalAssignmentState(this.assignment(run.run_id, id).state);
      if (isOver || this.following(run.run_id, id)) return refuse('state_conflict', 'Nothing is left to record');
      this.recordFollowing(run.run_id, id, 'waiting', summary);
      return DONE;
    });
  }

  private recordFollowing(runId: string, assignmentId: string, phase: string, summary: string): void {
    this.sql.all(
      `INSERT INTO swarm_following VALUES (?, ?, ?)
       ON CONFLICT (run_id, assignment_id) DO UPDATE SET phase = excluded.phase`,
      runId,
      assignmentId,
      phase,
    );
    this.sql.all(
      'UPDATE swarm_assignment SET summary = ?, updated_at = ? WHERE run_id = ? AND id = ?',
      summary.slice(0, CONTRACT_LIMITS.summaryChars),
      this.now(),
      runId,
      assignmentId,
    );
    this.touch(runId);
  }

  /** Other work needs this result. The closing review reads whatever there is, so it does not count. */
  private isAwaited(run: RunRow, assignmentId: string): boolean {
    const review = this.review(run)?.id;
    return this.request(run).assignments.some((other) => other.id !== review && other.dependsOn.includes(assignmentId));
  }

  activity(ref: AttemptRef, text: string, tag?: ActivityTag): Result<object> {
    return this.asWriter(ref, (run, attempt) => {
      // A tag that does not fit is left out; the text still reaches the reader.
      const data = ActivityTagSchema.safeParse(tag).data;
      this.emit(run.run_id, 'activity', { attempt, text, ...(data && { data }) });
      return DONE;
    });
  }

  recordStage(ref: AttemptRef, sample: Infer<typeof StageSample>): void {
    this.sql.transaction(() => {
      const attempt = this.attempt(ref.attemptId);
      if (!attempt || attempt.fence !== ref.fence || GONE.includes(attempt.state)) return;
      timing(this.sql, attempt.run_id, attempt.attempt_id, sample);
    });
  }

  /**
   * Keep what the agent said and did, for the owner to read. It is no progress of the run: no lease is
   * renewed, nothing is scheduled, and the run does not change. `watched` while the owner reads it. `kept` is
   * there for a private run, and another value of it means that what was written before is gone.
   */
  transcript(ref: AttemptRef, drafts: readonly TranscriptDraft[]): Result<{ watched: boolean; kept?: number }> {
    const parsed = TranscriptDraftSchema.array().max(TRANSCRIPT_LIMITS.batch).safeParse(drafts);
    if (!parsed.success) return refuse('invalid_request', describeIssues(parsed.error));
    return this.sql.transaction((): Result<{ watched: boolean; kept?: number }> => {
      const attempt = this.attempt(ref.attemptId);
      const run = attempt && this.run(attempt.run_id);
      if (!attempt || !run || this.isExpired(run)) return refuse('stale_writer', STALE);
      const lapsed = attempt.due_at !== null && attempt.due_at <= this.now();
      if (attempt.fence !== ref.fence || GONE.includes(attempt.state) || lapsed) return refuse('stale_writer', STALE);
      const writer = { assignmentId: attempt.assignment_id, attemptId: attempt.attempt_id };
      const isPrivate = this.request(run).privacy === 'private';
      return { ok: true, ...this.transcriptLog.write(run.run_id, writer, parsed.data, isPrivate) };
    });
  }

  /** The transcript after a `seq`, for the owner alone. */
  readTranscript(access: RunAccess, runId: string, after: number): Result<TranscriptRead> {
    return this.sql.transaction((): Result<TranscriptRead> => {
      const found = this.readable(access, runId);
      if (!found.ok) return found;
      if (access.as !== 'owner') return refuse('not_found', 'No such run');
      const isPrivate = this.request(found.row).privacy === 'private';
      return { ok: true, ...this.transcriptLog.read(runId, after, isPrivate) };
    });
  }

  /** Optional telemetry never renews a lease or books costs. False when the observer should detach. */
  observe(ref: AttemptRef, observation: PiObservation): boolean {
    const value = PiObservationSchema.safeParse(observation).data;
    if (!value) return false;
    return this.sql.transaction(() => {
      const attempt = this.attempt(ref.attemptId);
      const run = attempt && this.run(attempt.run_id);
      if (!attempt || !run || this.isExpired(run) || attempt.fence !== ref.fence) return false;
      if (attempt.due_at !== null && attempt.due_at <= this.now()) return false;
      if (!this.mayWork(run, attempt).ok) return false;
      const { taskId, status } = value;
      const keys = [run.run_id, attempt.attempt_id] as const;
      const [count] = this.sql.all<{ n: number }>(
        'SELECT COUNT(*) AS n FROM swarm_observation WHERE run_id = ? AND attempt_id = ?',
        ...keys,
      );
      const n = count?.n ?? 0;
      if (n >= MAX_OBSERVATIONS) return false;
      // A late start cannot reopen a completed task. A replay cannot change its outcome.
      const stage = status === 'generating' ? 'model' : status === 'started' ? 'start' : 'end';
      const seen = this.sql.all<{ stage: string }>(
        'SELECT stage FROM swarm_observation WHERE run_id = ? AND attempt_id = ? AND task_id = ?',
        ...keys,
        taskId,
      );
      if (seen.some((row) => row.stage === stage || (stage === 'start' && row.stage === 'end'))) return true;
      this.sql.all('INSERT INTO swarm_observation VALUES (?, ?, ?, ?)', ...keys, taskId, stage);
      if (stage === 'start')
        this.sql.all('INSERT OR IGNORE INTO swarm_tool_start VALUES(?,?,?,?)', ...keys, taskId, this.now());
      if (stage === 'end') {
        const [start] = this.sql.all<{ at: number }>(
          'SELECT at FROM swarm_tool_start WHERE run_id=? AND attempt=? AND task=?',
          ...keys,
          taskId,
        );
        if (start)
          timing(this.sql, run.run_id, attempt.attempt_id, {
            stage: 'tool',
            ms: this.now() - start.at,
            key: String(taskId),
          });
      }
      if (value.status === 'generating') {
        this.emit(run.run_id, 'activity', { attempt, text: 'Generating a response', data: { phase: 'model', status } });
      } else {
        const { tool } = value;
        const text =
          status === 'started' ? `Using ${tool}` : status === 'completed' ? `Completed ${tool}` : `Failed ${tool}`;
        this.emit(run.run_id, 'activity', { attempt, text, data: { phase: 'tool', tool, status } });
      }
      return n + 1 < MAX_OBSERVATIONS;
    });
  }

  /**
   * Whether this attempt may use a capability right now. Unlike {@link authorize} it renews no lease and
   * changes nothing, so that looking at what an agent serves neither counts as its work nor keeps it alive.
   * An attempt that is publishing, or that stopped to wait, may not.
   */
  mayUse(ref: AttemptRef, capability: Capability): boolean {
    return this.sql.transaction(() => {
      const attempt = this.attempt(ref.attemptId);
      const run = attempt && this.run(attempt.run_id);
      if (!attempt || !run || this.isExpired(run) || attempt.fence !== ref.fence) return false;
      if (attempt.due_at !== null && attempt.due_at <= this.now()) return false;
      if (this.isDelivering(run.run_id, attempt.assignment_id)) return false;
      return this.mayWork(run, attempt).ok && this.capabilities(run, attempt.assignment_id).includes(capability);
    });
  }

  /**
   * Record what became of the preview of an attempt, and tell the person when it got ready or closed.
   * The attempt may be over. Nothing happens once the content of the run is deleted.
   */
  previewChanged(attemptId: string, preview: PreviewView): void {
    this.change(() => {
      const attempt = this.attempt(attemptId);
      const run = attempt && this.run(attempt.run_id);
      if (!attempt || !run || run.purged === 1) return;
      const reason = preview.state === 'closed' ? preview.reason : null;
      const [seen] = this.sql.all<{ state: string; reason: string | null }>(
        'SELECT state, reason FROM swarm_preview WHERE run_id = ? AND assignment_id = ?',
        run.run_id,
        attempt.assignment_id,
      );
      if (seen?.state === preview.state && seen.reason === reason) return;
      this.sql.all(
        `INSERT INTO swarm_preview VALUES (?, ?, ?, ?)
         ON CONFLICT (run_id, assignment_id) DO UPDATE SET state = excluded.state, reason = excluded.reason`,
        run.run_id,
        attempt.assignment_id,
        preview.state,
        reason,
      );
      const text =
        preview.state === 'ready'
          ? 'The preview is ready'
          : preview.state === 'closed' && seen?.state === 'ready'
            ? 'The preview was closed'
            : null;
      if (text) this.emit(run.run_id, 'activity', { attempt, text, data: { phase: 'preview' } });
      else this.touch(run.run_id);
    });
  }

  private preview(runId: string, assignmentId: string): PreviewView | null {
    const [row] = this.sql.all<{ state: PreviewView['state']; reason: string | null }>(
      'SELECT state, reason FROM swarm_preview WHERE run_id = ? AND assignment_id = ?',
      runId,
      assignmentId,
    );
    if (!row) return null;
    return row.state === 'closed' ? ({ state: row.state, reason: row.reason } as PreviewView) : { state: row.state };
  }

  /**
   * Record that the agent was shown these words of the owner in a model request that was answered.
   * Until then a word counts as not arrived, and the owner is told so when the assignment ends. Like
   * {@link settleCall}, a replaced attempt may report late.
   */
  heard(ref: AttemptRef, wordIds: readonly string[]): Result<object> {
    return this.change(() => {
      const attempt = this.attempt(ref.attemptId);
      if (!attempt || attempt.fence !== ref.fence) return refuse('not_found', 'No such attempt');
      for (const word of this.fromOwner(attempt.run_id, attempt.assignment_id)) {
        if (wordIds.includes(word.id)) this.closeWord(attempt.run_id, word);
      }
      return DONE;
    });
  }

  /**
   * Reserve the worst case of one paid call. Send the call only after this returns ok, and at most
   * once: a repeated call id is refused, because the first one may already have been sent.
   *
   * `compute` buys the next slice of workspace time. It costs exactly the price of the run's price list,
   * and slices follow each other without a gap, so that all time used falls into one of them. For a slice
   * the refusal of a repeated id means that it is already bought. {@link settleWorkspace} settles it, and
   * after the final meter there is no next slice.
   *
   * In the review time other work gets nothing more, except slices for which the agent says that it `ended`
   * the work: they only pay for saving it, which is allowed until the review starts at the latest.
   */
  beginCall(
    ref: AttemptRef,
    call: {
      callId: string;
      kind: 'model' | 'tool' | 'compute';
      worstMicros: Micros;
      capability?: Capability;
      ended?: boolean;
      /** For a model call: the most tokens it can use. A run with a token limit needs it. */
      worstTokens?: number;
    },
  ): Result<object> | { ok: false; error: SwarmError; needTokens: number } {
    return this.asWorker<object>(ref, call.capability ?? null, (run, attempt) => {
      if (!isMicros(call.worstMicros)) return refuse('invalid_request', 'worstMicros must be whole micro-USD');
      if (this.call(run.run_id, call.callId)) return refuse('state_conflict', 'This call was already reserved');
      if (call.kind === 'compute') {
        const price = workspaceSliceMicros(this.request(run).budget.priceVersion);
        if (price === null) return refuse('invalid_request', 'The price list of this run does not count the workspace');
        const bought = this.slices(attempt.attempt_id);
        // Only the final meter settles the last slice. If it came again it would charge a new one for old time.
        const last = bought.at(-1);
        if (last && last.state !== 'held') {
          return refuse('invalid_request', 'The workspace of this attempt is gone');
        }
        const next = workspaceSliceId(attempt.attempt_id, bought.length + 1);
        if (call.callId !== next || call.worstMicros !== price) {
          return refuse('invalid_request', `The next slice of workspace time is ${next} for ${price} micro-USD`);
        }
      }
      const assignment = this.assignment(run.run_id, attempt.assignment_id);
      const { limits } = this.request(run);
      if (call.kind === 'model' && assignment.turns >= limits.maxTurns) {
        return refuse('no_progress', `The assignment used all ${limits.maxTurns} model turns`);
      }
      if (call.kind === 'model' && this.cutOffs(run.run_id, attempt.assignment_id) > CUT_OFF_REPEATS) {
        const message = 'Restarts cut off too many model requests, and each repeat may be paid twice';
        return refuse('outcome_unknown', message);
      }
      const authorized = this.trial?.reserve(this.now(), call.worstMicros);
      if (authorized && !authorized.ok) return authorized;
      const isSave = call.kind === 'compute' && call.ended === true;
      if (!isSave && this.isReviewTime(run, attempt.assignment_id)) return refuse('deadline_exceeded', REVIEW_TIME);
      const maxTokens = call.kind === 'model' ? limits.maxTokens : undefined;
      if (maxTokens !== undefined) {
        const need = call.worstTokens;
        if (need === undefined || !Number.isSafeInteger(need) || need < 0) {
          return refuse('invalid_request', 'A run with a token limit needs the worstTokens of each model call');
        }
        const { used, held } = this.tokens(run.run_id);
        if (used + need > maxTokens) {
          if (used - held + need > maxTokens) return refuse('token_limit_reached', tokensReached(maxTokens));
          const busy = refuse('limit_reached', 'Other agents hold the rest of the token limit right now');
          const waiting = { ...busy, needTokens: need };
          return waiting;
        }
      }
      const { free, returning } = this.allowance(run, attempt.assignment_id);
      if (call.worstMicros > free) {
        return call.worstMicros <= free + returning
          ? refuse('limit_reached', 'Other agents hold the rest of the budget right now')
          : refuse('budget_exhausted', 'The run budget cannot cover this call');
      }
      // The content may expire before the final receipt arrives. Keep the public rate binding
      // on the compute ledger together with the reservation, never in an agent-supplied field.
      const rate =
        call.kind === 'compute' ? workspaceProfile(this.request(run).budget.priceVersion)?.version : undefined;
      this.sql.all(
        `INSERT INTO swarm_call VALUES (?, ?, ?, ?, ?, 'held', ?, 0, ?, ?)`,
        run.run_id,
        call.callId,
        attempt.attempt_id,
        attempt.assignment_id,
        call.kind,
        call.worstMicros,
        rate ? JSON.stringify({ priceVersion: rate }) : null,
        this.now(),
      );
      if (maxTokens !== undefined) {
        this.sql.all('INSERT INTO swarm_call_tokens VALUES (?, ?, ?)', run.run_id, call.callId, call.worstTokens ?? 0);
      }
      // A slice is not what a woken agent waited to pay, so the money promised to it stays its own.
      if (call.kind !== 'compute') this.clearControl(attempt);
      if (call.kind === 'model') {
        this.sql.all(
          'UPDATE swarm_assignment SET turns = turns + 1 WHERE run_id = ? AND id = ?',
          run.run_id,
          attempt.assignment_id,
        );
      }
      this.touch(run.run_id);
      return DONE;
    });
  }

  /** A separate run-wide limit. All aliases share the same counter, including retries. */
  countConnectedRead(ref: AttemptRef): Result<object> {
    return this.asWorker(ref, 'tools.read', (run) => {
      const limit = this.request(run).toolPolicy ? EXTENDED_READS.toolCalls : CONTRACT_LIMITS.toolCalls;
      const seen =
        this.sql.all<{ n: number }>(
          "SELECT COUNT(*) AS n FROM swarm_tool_call WHERE run_id=? AND assignment_id='@connected'",
          run.run_id,
        )[0]?.n ?? 0;
      if (seen >= limit) return refuse('tool_call_limit_reached', 'The run reached its connected read limit');
      this.sql.all(
        "INSERT INTO swarm_tool_call (run_id,assignment_id,call_id) VALUES (?, '@connected',?)",
        run.run_id,
        String(seen),
      );
      return DONE;
    });
  }

  /**
   * Count one tool call before it runs. Run the tool only after this returns ok. The same call id is
   * counted once, so a call that is repeated after a restart is let through again.
   */
  countToolCall(ref: AttemptRef, callId: string): Result<object> {
    return this.asWorker(ref, null, (run, attempt) => {
      const max = this.request(run).limits.maxToolCalls;
      if (max === undefined) return DONE;
      const [known] = this.sql.all(
        'SELECT 1 FROM swarm_tool_call WHERE run_id = ? AND assignment_id = ? AND call_id = ?',
        run.run_id,
        attempt.assignment_id,
        callId,
      );
      if (known) return DONE;
      if (this.toolCalls(run.run_id) >= max) return refuse('tool_call_limit_reached', toolCallsReached(max));
      this.sql.all('INSERT INTO swarm_tool_call VALUES (?, ?, ?)', run.run_id, attempt.assignment_id, callId);
      this.touch(run.run_id);
      return DONE;
    });
  }

  /**
   * Record how a reserved call ended. Accepted from an attempt that has since been replaced: this is
   * accounting for money already spent, not authority to spend more. `unknown` keeps the reservation
   * until a later `settled` or `unsent` reconciles it; `cutOff` adds that a restart took the answer, so
   * that the agent will ask again. A model call that proves `unsent` also gives its
   * turn back. A cost above the reservation is recorded as it
   * is and announced; it can take the run over its cap, and then nothing more is granted.
   */
  settleCall(
    ref: AttemptRef,
    callId: string,
    outcome:
      | { status: 'settled'; actualMicros: Micros; usage?: Usage }
      | { status: 'unsent'; http429?: true }
      | { status: 'unknown'; cutOff?: true },
  ): Result<object> {
    return this.change(() => {
      const attempt = this.attempt(ref.attemptId);
      const call = attempt && this.call(attempt.run_id, callId);
      if (!attempt || attempt.fence !== ref.fence || call?.attempt_id !== ref.attemptId) {
        return refuse('not_found', 'No such call');
      }
      if (call.kind === 'compute') return refuse('invalid_request', 'Only the meter settles workspace time');
      if (outcome.status === 'settled' && !isMicros(outcome.actualMicros)) {
        return refuse('invalid_request', 'actualMicros must be whole micro-USD');
      }
      const state = outcome.status === 'unsent' ? 'released' : outcome.status;
      const actual = outcome.status === 'settled' ? outcome.actualMicros : 0;
      if (call.state === 'settled' || call.state === 'released') {
        const same = call.state === state && call.actual === actual;
        return same || state === 'unknown' ? DONE : refuse('state_conflict', 'This call is already settled');
      }
      this.sql.all(
        'UPDATE swarm_call SET state = ?, actual = ?, usage = ? WHERE run_id = ? AND call_id = ?',
        state,
        actual,
        outcome.status === 'settled' && outcome.usage ? JSON.stringify(outcome.usage) : null,
        attempt.run_id,
        callId,
      );
      this.sql.all(
        `INSERT INTO swarm_call_end VALUES (?,?,?,?) ON CONFLICT(run_id,call_id) DO UPDATE SET ended=excluded.ended, limited=excluded.limited WHERE ? = 0`,
        attempt.run_id,
        callId,
        this.now(),
        outcome.status === 'unsent' && outcome.http429 ? 1 : 0,
        call.state === 'unknown' && state === 'unknown' ? 1 : 0,
      );
      if (state === 'released' && call.kind === 'model') {
        this.sql.all(
          'UPDATE swarm_assignment SET turns = turns - 1 WHERE run_id = ? AND id = ?',
          attempt.run_id,
          attempt.assignment_id,
        );
      }
      if (outcome.status === 'unknown') {
        if (outcome.cutOff) this.noteCutOff(attempt, call, true);
        else if (this.isHalted(attempt)) this.noteCutOff(attempt, call, false);
      }
      this.touch(attempt.run_id);
      if (actual > call.reserved) this.noteOverrun(attempt, call, actual);
      this.noticeSpend(attempt.run_id);
      this.advance(attempt.run_id);
      return DONE;
    });
  }

  /**
   * Settle the slices of an attempt's workspace by what the sandbox counted. Nothing else writes their
   * cost. Like {@link settleCall} it is accepted late, here even after the run's content was deleted, and
   * an older or repeated meter changes nothing.
   *
   * Slices that are used up settle at once. The last one stays open until the meter is `final`: it then
   * costs its used part, rounded up, or more than its reservation when the container outlived the bought
   * time, and what was not used is given back. A final meter that is not `complete` gives nothing back:
   * the slices that were counted in full are charged, and every other one becomes `unknown`, because it
   * may have been used and nobody can say so.
   */
  settleWorkspace(ref: AttemptRef, meter: WorkspaceMeter): Result<object> {
    const parsed = WorkspaceMeterSchema.safeParse(meter);
    if (!parsed.success) return refuse('invalid_request', describeIssues(parsed.error));
    const { final, complete } = parsed.data;
    return this.change(() => {
      // Absent once the content was deleted. Then only the ledger names it, and there is no fence to compare.
      const attempt = this.attempt(ref.attemptId);
      if (attempt && attempt.fence !== ref.fence) return refuse('not_found', 'No such attempt');
      const slices = this.slices(ref.attemptId);
      const first = slices[0];
      const priceVersion: string | undefined = first?.usage ? JSON.parse(first.usage).priceVersion : undefined;
      // Receipts are cumulative, including on baseline workspaces without an image binding.
      // A lost or out-of-order meter cannot undo time observed before a restart or a purge.
      let observedMs = 0;
      let platformMs = parsed.data.platformMs;
      let uncertain = false;
      for (const slice of slices) {
        if (!slice.usage) continue;
        const observed = JSON.parse(slice.usage);
        observedMs = Math.max(observedMs, observed.usedMs ?? 0);
        platformMs = Math.max(platformMs, observed.platformMs ?? 0);
        if (observed.complete === false) uncertain = true;
      }
      const usedMs = Math.max(parsed.data.usedMs, observedMs);
      const hasOpen = slices.some((s) => s.state === 'held' || s.state === 'unknown');
      if (final && complete && parsed.data.usedMs < observedMs && hasOpen)
        return refuse('state_conflict', 'The final workspace meter cannot decrease observed time');
      // Only a failed allocation can legitimately have no meter identity and zero time.
      const neverStarted =
        parsed.data.priceVersion === undefined &&
        !uncertain &&
        usedMs === 0 &&
        platformMs === 0 &&
        final &&
        complete &&
        slices.every((s) => s.state !== 'settled');
      if (first && parsed.data.priceVersion !== priceVersion && !neverStarted)
        return refuse('state_conflict', 'The meter is not for the approved workspace');
      const overruns: { call: CallRow; actual: number }[] = [];
      let runId: string | null = null;
      // A complete final count covers earlier full slices too. Confirm their time without charging
      // them again. Once all slices are closed only the exact charged duration can be confirmed.
      if (first && uncertain && final && complete && (hasOpen || parsed.data.usedMs === observedMs)) {
        this.sql.all(
          `UPDATE swarm_call SET usage = json_set(usage, '$.complete', json('true'))
           WHERE attempt_id = ? AND kind = 'compute' AND state = 'settled' AND json_extract(usage, '$.complete') = 0`,
          ref.attemptId,
        );
        runId = first.run_id;
      }
      for (const [index, slice] of slices.entries()) {
        if (slice.state === 'settled' || slice.state === 'released') continue;
        const isLast = index === slices.length - 1;
        const left = Math.max(0, usedMs - index * WORKSPACE_SLICE_MS);
        const isFull = left >= WORKSPACE_SLICE_MS;
        let state: CallRow['state'];
        if (!final && (isLast || !isFull)) state = slice.state;
        else if (!isFull && !complete) state = 'unknown';
        else state = left > 0 ? 'settled' : 'released';
        // Keep the latest partial count on the last open slice without charging it.
        if (state === slice.state) {
          if (!isLast) continue;
          const prior = slice.usage ? JSON.parse(slice.usage) : null;
          if (
            usedMs <= (prior?.usedMs ?? 0) &&
            platformMs <= (prior?.platformMs ?? 0) &&
            (complete || prior?.complete === false)
          )
            continue;
        }
        const used = isLast ? left : Math.min(left, WORKSPACE_SLICE_MS);
        const actual = state === 'settled' ? Math.ceil((slice.reserved * used) / WORKSPACE_SLICE_MS) : 0;
        this.sql.all(
          'UPDATE swarm_call SET state = ?, actual = ?, usage = ? WHERE run_id = ? AND call_id = ?',
          state,
          actual,
          JSON.stringify({ usedMs, platformMs, complete: complete && state !== 'unknown', priceVersion }),
          slice.run_id,
          slice.call_id,
        );
        if (actual > slice.reserved) overruns.push({ call: slice, actual });
        runId = slice.run_id;
      }
      if (runId === null) return DONE;
      this.touch(runId);
      if (!attempt) return DONE;
      for (const { call, actual } of overruns) this.noteOverrun(attempt, call, actual);
      this.noticeSpend(runId);
      this.advance(runId);
      return DONE;
    });
  }

  private noteOverrun(attempt: AttemptRow, call: CallRow, actualMicros: Micros): void {
    this.emit(attempt.run_id, 'budget.overrun', {
      attempt,
      data: { callId: call.call_id.slice(0, 500), kind: call.kind, reservedMicros: call.reserved, actualMicros },
    });
  }

  /**
   * Ask to change something outside the run. `key` names the effect itself, not the try: a later
   * attempt that uses the same key gets the first receipt instead of doing it twice. While another
   * attempt is performing it the answer is `limit_reached`: wait a moment, then ask again.
   */
  beginEffect(
    ref: AttemptRef,
    effect: { key: string; capability: Capability; kind: string; target: string; digest: string },
  ): Result<EffectGrant> {
    const kind = EffectKindSchema.safeParse(effect.kind);
    if (!kind.success) return refuse('invalid_request', 'Name the kind of effect in 1 to 128 characters');
    return this.asWorker<EffectGrant>(ref, effect.capability, (run, attempt) => {
      const found = this.effect(run.run_id, effect.key);
      if (found) {
        if (found.digest !== effect.digest || found.target !== effect.target || found.kind !== effect.kind) {
          return refuse('idempotency_conflict', 'This effect key was used for another change');
        }
        // Work that ends leaves no effect `started`, so whoever started this one is still at it.
        if (found.state === 'started' && found.attempt_id !== attempt.attempt_id) return refuse('limit_reached', BUSY);
        return found.state === 'applied'
          ? { ok: true, effect: 'applied', receipt: found.receipt }
          : { ok: true, effect: 'unknown' };
      }
      this.sql.all(
        `INSERT INTO swarm_effect VALUES (?, ?, ?, ?, ?, ?, ?, 'started', NULL, ?)`,
        run.run_id,
        effect.key,
        attempt.attempt_id,
        attempt.assignment_id,
        effect.kind,
        effect.target,
        effect.digest,
        this.now(),
      );
      return { ok: true, effect: 'proceed' };
    });
  }

  /**
   * Record an effect's result. Like {@link settleCall}, the attempt that started it may report late.
   * `absent` states that it did not happen; only then may it be tried again. Another attempt can say
   * that only once the one that started it has ended, because until then it may still happen.
   */
  settleEffect(
    ref: AttemptRef,
    key: string,
    outcome: { status: 'applied'; receipt: string | null } | { status: 'absent' } | { status: 'unknown' },
  ): Result<object> {
    return this.change(() => {
      const attempt = this.attempt(ref.attemptId);
      const effect = attempt && this.effect(attempt.run_id, key);
      if (!attempt || attempt.fence !== ref.fence || !effect) return refuse('not_found', 'No such effect');
      const live = this.liveAttempt(attempt.run_id, attempt.assignment_id);
      const current = live?.attempt_id === attempt.attempt_id && live.state !== 'terminating';
      const own = effect.attempt_id === attempt.attempt_id;
      if (!own && !current) return refuse('stale_writer', STALE);
      if (!own && effect.state === 'started') return refuse('limit_reached', BUSY);
      if (effect.state === 'applied') {
        return outcome.status === 'absent' ? refuse('state_conflict', 'This effect was already applied') : DONE;
      }
      if (outcome.status === 'absent') {
        // A replaced attempt cannot reopen an effect that its successor may be checking.
        if (!current) return refuse('stale_writer', STALE);
        if (!own && this.attempt(effect.attempt_id)?.state !== 'ended') return refuse('limit_reached', BUSY);
        this.sql.all('DELETE FROM swarm_effect WHERE run_id = ? AND effect_key = ?', attempt.run_id, key);
        return DONE;
      }
      if (outcome.status === 'unknown' && effect.state === 'unknown') return DONE;
      this.sql.all(
        'UPDATE swarm_effect SET state = ?, receipt = ? WHERE run_id = ? AND effect_key = ?',
        outcome.status,
        outcome.status === 'applied' ? outcome.receipt : null,
        attempt.run_id,
        key,
      );
      this.emit(attempt.run_id, outcome.status === 'applied' ? 'effect.applied' : 'effect.unknown', {
        attempt,
        data: { kind: effect.kind, target: effect.target.slice(0, 500) },
      });
      return DONE;
    });
  }

  /** Where the attempt's work may be published, also while the attempt is stopping. */
  publishTerms(ref: AttemptRef): Result<PublishTerms> {
    return this.asWriter<PublishTerms>(ref, (run, attempt) => {
      const { github, assignments } = this.request(run);
      const assignment = assignments.find(({ id }) => id === attempt.assignment_id);
      if (!github || !assignment?.target) return refuse('capability_denied', 'This run has nowhere to publish');
      const { actualMicros, unknownMicros } = this.spend(run, assignment.id);
      const { files, peers } = this.overlaps(run, assignment.id);
      const shared = files.filter((o) => o.assignmentIds.includes(assignment.id));
      return {
        ok: true,
        runId: run.run_id,
        assignmentId: assignment.id,
        title: assignment.title,
        target: assignment.target,
        github,
        actualMicros,
        isCostKnown: unknownMicros === 0 && this.isWorkspaceTimeKnown(run.run_id, assignment.id),
        deadlineAt: run.deadline_at,
        workEndsAt: this.workEndsAt(run, assignment.id),
        mayUpdate: this.capabilities(run, assignment.id).includes(UPDATE),
        isAwaited: this.isAwaited(run, assignment.id),
        isUnreviewed: this.isUnreviewed(run),
        overlaps: assignments
          .filter((other) => other !== assignment)
          .map(({ id, title }) => {
            const paths = shared.filter((o) => o.assignmentIds.includes(id)).map((o) => o.path);
            const first = peers.get(assignment.id)?.get(id);
            // A short draft can show only the first few paths. Keep this pair's strongest evidence first.
            return first
              ? {
                  title,
                  paths: [first, ...paths.filter((path) => path !== first)].slice(0, MAX_OVERLAPS),
                  sameLocation: true as const,
                }
              : { title, paths };
          })
          .filter(({ paths }) => paths.length > 0),
      };
    });
  }

  /** `changedPaths` are the files that a patch changes. */
  saveArtifact(
    ref: AttemptRef,
    artifact: ArtifactRef,
    changedPaths: readonly (string | PatchFile)[] = [],
  ): Result<object> {
    const parsed = ArtifactRefSchema.safeParse(artifact);
    if (!parsed.success) return refuse('invalid_request', describeIssues(parsed.error));
    return this.asWriter(ref, (run, attempt) => {
      const { id, kind, bytes } = parsed.data;
      const body = JSON.stringify(parsed.data);
      const [known] = this.sql.all<{ ref: string }>(
        'SELECT ref FROM swarm_artifact WHERE run_id = ? AND id = ?',
        run.run_id,
        id,
      );
      if (known) {
        return known.ref === body ? DONE : refuse('idempotency_conflict', 'This artifact id names other content');
      }
      this.sql.all(
        'INSERT INTO swarm_artifact VALUES (?, ?, ?, ?, ?)',
        run.run_id,
        id,
        attempt.assignment_id,
        body,
        this.now(),
      );
      for (const change of changedPaths.slice(0, MAX_PATCH_PATHS)) {
        const path = typeof change === 'string' ? change : change.path;
        if (kind !== 'patch' || !shareablePath(path)) continue;
        this.sql.all('INSERT OR IGNORE INTO swarm_patch_path VALUES (?, ?, ?)', run.run_id, id, path);
        if (typeof change !== 'string' && change.edits.length)
          this.sql.all(
            'INSERT OR IGNORE INTO swarm_patch_edit VALUES (?, ?, ?, ?)',
            run.run_id,
            id,
            path,
            JSON.stringify(change.edits),
          );
      }
      this.emit(run.run_id, 'artifact.saved', { attempt, data: { artifactId: id, kind, bytes } });
      return DONE;
    });
  }

  /**
   * Once this returns ok, a later attempt starts from this checkpoint. One that holds older work than
   * the stored one is refused, because a save can be overtaken on its way here.
   */
  saveCheckpoint(ref: AttemptRef, checkpoint: Checkpoint): Result<object> {
    const parsed = CheckpointSchema.safeParse(checkpoint);
    if (!parsed.success) return refuse('checkpoint_invalid', describeIssues(parsed.error));
    return this.asWriter(ref, (run, attempt) => {
      const base = this.target(run, attempt.assignment_id)?.baseSha ?? null;
      if (parsed.data.baseSha !== base) return refuse('checkpoint_invalid', 'The checkpoint has another base commit');
      const stored = this.assignment(run.run_id, attempt.assignment_id).checkpoint;
      if (stored && (JSON.parse(stored) as Checkpoint).createdAt > parsed.data.createdAt) {
        return refuse('state_conflict', 'A checkpoint with newer work is already saved');
      }
      this.sql.all(
        'UPDATE swarm_assignment SET checkpoint = ?, updated_at = ? WHERE run_id = ? AND id = ?',
        JSON.stringify(parsed.data),
        this.now(),
        run.run_id,
        attempt.assignment_id,
      );
      this.emit(run.run_id, 'checkpoint.saved', { attempt, data: { checkpointId: parsed.data.id } });
      return DONE;
    });
  }

  /** Ask the owner to decide one exact action. While it is pending, park until woken. */
  requestApproval(
    ref: AttemptRef,
    request: { requestId: string; action: string },
  ): Result<{ decision: 'pending' | 'approved' | 'denied' }> {
    // The owner answers with this id, so it has to be one that a command accepts.
    const id = IdSchema.safeParse(request.requestId);
    if (!id.success) return refuse('invalid_request', `requestId: ${id.error.issues[0]?.message}`);
    return this.asWorker<{ decision: 'pending' | 'approved' | 'denied' }>(ref, null, (run, attempt) => {
      const [found] = this.sql.all<{ state: 'pending' | 'approved' | 'denied'; action: string; assignment_id: string }>(
        'SELECT state, action, assignment_id FROM swarm_approval WHERE run_id = ? AND request_id = ?',
        run.run_id,
        request.requestId,
      );
      if (found) {
        if (found.action !== request.action || found.assignment_id !== attempt.assignment_id) {
          return refuse('idempotency_conflict', 'This request id was used for another action');
        }
        return { ok: true, decision: found.state };
      }
      if (this.isReviewTime(run, attempt.assignment_id)) return refuse('deadline_exceeded', REVIEW_TIME);
      // The owner decides on the whole action, so it must fit in the event that shows it.
      if (request.action.length === 0 || request.action.length > CONTRACT_LIMITS.eventTextChars) {
        return refuse('invalid_request', 'Describe the action in 1 to 2,000 characters');
      }
      this.sql.all(
        `INSERT INTO swarm_approval VALUES (?, ?, ?, ?, 'pending', ?)`,
        run.run_id,
        request.requestId,
        attempt.assignment_id,
        request.action,
        this.now(),
      );
      this.emit(run.run_id, 'approval.requested', {
        attempt,
        text: request.action,
        data: { requestId: request.requestId },
      });
      return { ok: true, decision: 'pending' };
    });
  }

  /**
   * The attempt has stopped at a safe point and holds no work in flight. It is woken by a new
   * dispatch when what it waits for arrives, at once if that already happened. A wait for a reply is
   * refused when it could hold up the one that has to answer; the attempt then goes on without it.
   */
  park(ref: AttemptRef, park: Park): Result<object> {
    return this.asWriter(ref, (run, attempt) => {
      if (attempt.state === 'parked') return DONE;
      const question = park.for === 'reply' ? this.mailbox.question(run.run_id, park.questionId) : undefined;
      if (park.for === 'reply') {
        if (question?.sender !== attempt.assignment_id) return refuse('not_found', 'This work asked no such question');
        const problem = this.whyNotWait(run, question);
        if (problem) return refuse('state_conflict', `${problem}. ${WITHOUT_REPLY}`);
      }
      this.closeWork(attempt);
      this.sql.all(
        `UPDATE swarm_attempt SET state = 'parked', due_at = NULL, wait = ?, wait_need = ?, wait_until = ?,
           wait_request = ? WHERE attempt_id = ?`,
        park.for,
        park.for === 'budget' ? park.needMicros : park.for === 'tokens' ? park.needTokens : null,
        park.for === 'timer' ? park.until : (question?.answerBy ?? null),
        park.for === 'approval' ? park.requestId : (question?.id ?? null),
        attempt.attempt_id,
      );
      this.setControl(attempt, null);
      const waiting: Record<WaitKind, AssignmentState> = {
        stop: 'paused',
        approval: 'waiting_approval',
        budget: 'waiting_budget',
        timer: 'sleeping',
        reply: 'sleeping',
        tokens: 'sleeping',
      };
      const reason =
        park.for === 'budget'
          ? swarmError('budget_exhausted', 'The rest of the budget does not cover the next step')
          : null;
      this.setAssignment(run.run_id, attempt.assignment_id, waiting[park.for], reason, attempt, {
        wait: park.for,
        ...(question && { dependencyId: question.recipient }),
      });
      this.advance(run.run_id);
      return DONE;
    });
  }

  /** End the attempt. Lost infrastructure may lead to another attempt; any other failure is final. */
  finish(
    ref: AttemptRef,
    outcome: { status: 'succeeded'; summary: string } | { status: 'failed'; error: SwarmError; summary?: string },
  ): Result<object> {
    return this.change(() => {
      const before = this.attempt(ref.attemptId);
      if (before?.fence === ref.fence && before.finished) return DONE;
      return this.write(ref, (run, attempt) => {
        this.closeWork(attempt);
        this.sql.all('UPDATE swarm_attempt SET finished = 1 WHERE attempt_id = ?', attempt.attempt_id);
        this.sql.all(
          'UPDATE swarm_assignment SET summary = COALESCE(?, summary) WHERE run_id = ? AND id = ?',
          outcome.summary?.slice(0, CONTRACT_LIMITS.summaryChars) ?? null,
          run.run_id,
          attempt.assignment_id,
        );
        if (outcome.status === 'failed' && outcome.error.code === 'sandbox_unavailable') {
          this.lose(attempt, outcome.error.message);
        } else {
          this.endAttempt(attempt);
          this.post(attempt, 'terminate');
          const isFollowed = outcome.status === 'succeeded' && this.following(run.run_id, attempt.assignment_id);
          const stopped = isFollowed ? null : this.endReason(run.run_id, attempt.assignment_id);
          if (stopped) this.setAssignment(run.run_id, attempt.assignment_id, 'cancelled', stopped, attempt);
          else if (outcome.status === 'failed') {
            const { code, message } = outcome.error;
            this.setAssignment(run.run_id, attempt.assignment_id, 'failed', swarmError(code, message), attempt);
          } else this.setAssignment(run.run_id, attempt.assignment_id, 'succeeded', null, attempt);
        }
        this.advance(run.run_id);
        return DONE;
      });
    });
  }

  // ---------------------------------------------------------------- driving

  /**
   * Apply everything that is due and deliver waiting work. Returns when to call it again, or null
   * when nothing is left to do. A slow delivery does not hold the tick: it goes on, and `onWork` is
   * called when it ends. Overlapping calls are safe: executors accept repeated deliveries.
   */
  async tick(): Promise<number | null> {
    const queues = this.sql.transaction(() => {
      this.advanceAll();
      return this.queues();
    });
    // One attempt's messages stay in order, so a failed one holds back the rest; different attempts
    // do not wait for each other.
    const now = this.now();
    let left = false;
    const deliveries = queues.map(async (rows) => {
      const [first] = rows;
      if (!first || first.due_at > now || this.delivering.has(first.attempt_id)) return;
      this.delivering.add(first.attempt_id);
      try {
        for (const row of rows) if (!(await this.deliver(row))) return;
      } finally {
        this.delivering.delete(first.attempt_id);
        if (left) this.onWork();
      }
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const patience = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, PATIENCE_MS);
    });
    try {
      await Promise.race([Promise.all(deliveries), patience]);
    } finally {
      left = true;
      clearTimeout(timer);
    }
    // Deliveries take time. Whatever became due meanwhile is applied here, because `nextWakeAt`
    // reports only what is still ahead of the instant it is given.
    return this.sql.transaction(() => {
      const now = this.now();
      this.advanceAll();
      return this.nextWakeAt(now);
    });
  }

  private advanceAll(): void {
    const runs = this.sql.all<{ run_id: string }>('SELECT run_id FROM swarm_run WHERE purged = 0');
    for (const { run_id } of runs) this.advance(run_id);
  }

  /**
   * Waiting messages per attempt, in order. A steer waits here only for an attempt that can take it;
   * one whose attempt is gone stays stored until the assignment starts again or ends.
   */
  private queues(): OutboxRow[][] {
    const queues = new Map<string, OutboxRow[]>();
    const rows = this.sql.all<OutboxRow>(
      `SELECT o.* FROM swarm_outbox o LEFT JOIN swarm_attempt a ON a.attempt_id = o.attempt_id
       WHERE o.kind <> 'steer' OR a.state IN ('running', 'parked') ORDER BY o.ordinal`,
    );
    for (const row of rows) queues.set(row.attempt_id, [...(queues.get(row.attempt_id) ?? []), row]);
    return [...queues.values()];
  }

  /** Whether the attempt's next message may follow. */
  private async deliver(row: OutboxRow): Promise<boolean> {
    const ref = { attemptId: row.attempt_id, fence: row.fence };
    const started = this.now();
    try {
      if (row.kind === 'terminate') await this.executor.terminate(ref);
      else {
        const attempt = this.attempt(row.attempt_id);
        if (attempt?.state === 'running' && attempt.due_at === null) this.startLease(attempt);
        // Also to an agent that has to stop by now: only one that has its latest wake can answer the
        // stop by parking. Nothing is lost when it got the wake before, as it knows the dispatch id.
        if (row.kind === 'dispatch' && (attempt?.state === 'running' || attempt?.state === 'stopping')) {
          if (!this.trial || this.trial.allowed(this.now())) {
            await this.executor.dispatch(this.dispatchFor(attempt, row));
          }
        } else if (row.kind === 'stop' && attempt?.state === 'stopping') {
          await this.executor.stop(ref);
        } else if (row.kind === 'steer') {
          if (attempt?.state !== 'running' && attempt?.state !== 'parked') return true; // It stays stored.
          const word = this.fromOwner(row.run_id, attempt.assignment_id).find((w) => wordKey(row.run_id, w) === row.id);
          if (word) await this.executor.steer(ref, word);
        }
      }
    } catch {
      const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(row.tries, 10));
      this.sql.all(
        'UPDATE swarm_outbox SET tries = tries + 1, due_at = ? WHERE id = ? AND attempt_id = ?',
        this.now() + delay,
        row.id,
        row.attempt_id,
      );
      return false;
    }
    this.sql.transaction(() => {
      const attempt = this.attempt(row.attempt_id);
      if (attempt && (row.kind === 'terminate' || row.kind === 'dispatch'))
        timing(this.sql, row.run_id, attempt.attempt_id, {
          stage: row.kind === 'terminate' ? 'cleanup' : 'dispatch',
          key: row.id,
          ms: this.now() - started,
        });
      // The agent was lost while it received the message, so the next attempt gets it too.
      if (row.kind === 'steer' && attempt && GONE.includes(attempt.state)) return;
      this.sql.all('DELETE FROM swarm_outbox WHERE id = ? AND attempt_id = ?', row.id, row.attempt_id);
      if (row.kind !== 'terminate' || attempt?.state !== 'terminating') return;
      this.endAttempt(attempt);
      this.afterTermination(attempt);
      this.advance(row.run_id);
    });
    return true;
  }

  /**
   * A started or woken agent cannot renew its lease before it hears of it, so the lease begins with
   * the first message tried. Retries do not extend it: an agent that stays out of reach is lost.
   */
  private startLease(attempt: AttemptRow): void {
    const { attemptLeaseMs } = this.request(this.mustRun(attempt.run_id)).limits;
    this.sql.all(
      'UPDATE swarm_attempt SET due_at = ? WHERE attempt_id = ?',
      this.now() + attemptLeaseMs,
      attempt.attempt_id,
    );
  }

  /** When `tick()` next has something to do, given that everything due by `now` has been applied. */
  nextWakeAt(now = this.now()): number | null {
    const times = this.queues().flatMap(([first]) => {
      if (!first) return [];
      return [this.delivering.has(first.attempt_id) ? now + RECHECK_MS : first.due_at];
    });
    for (const run of this.sql.all<RunRow>('SELECT * FROM swarm_run WHERE purged = 0')) {
      times.push(run.expires_at);
      if (isTerminalRunState(run.state)) continue;
      if (run.ending === null) {
        times.push(run.deadline_at);
        const review = this.keptReview(run);
        if (review) times.push(...[review.startsAt, review.latestAt].filter((at) => at > now));
        if (run.authority_until > now) times.push(run.authority_until);
        const starved = this.sql.all<{ since: number }>(
          'SELECT since FROM swarm_starved WHERE run_id = ? AND told = 0 AND since IS NOT NULL',
          run.run_id,
        );
        times.push(...starved.map(({ since }) => since + STARVED_MS).filter((at) => at > now));
      }
      for (const attempt of this.attempts(run.run_id)) {
        if (attempt.due_at !== null) times.push(attempt.due_at);
        // A due timer that is still parked waits for a free slot or a resume, not for the clock.
        if (attempt.wait_until !== null && attempt.wait_until > now) times.push(attempt.wait_until);
      }
    }
    return times.length > 0 ? Math.min(...times) : null;
  }

  // ---------------------------------------------------------------- state machine

  /** Bring one run up to date with the clock and with what was just recorded. */
  private advance(runId: string): void {
    const now = this.now();
    let run = this.mustRun(runId);
    if (run.purged) return;
    if (run.expires_at <= now) {
      this.purge(run);
      return;
    }
    if (isTerminalRunState(run.state)) return;
    if (this.trial && !run.ending && !this.trial.allowed(now)) {
      this.sql.all("UPDATE swarm_run SET ending = 'revoke' WHERE run_id = ?", runId);
      run = this.mustRun(runId);
    }
    if (run.ending === null && run.deadline_at <= now) {
      this.sql.all(`UPDATE swarm_run SET ending = 'deadline' WHERE run_id = ?`, runId);
      run = this.mustRun(runId);
    }
    for (const attempt of this.attempts(runId)) {
      if (attempt.due_at === null || attempt.due_at > now) continue;
      if (attempt.state === 'running') this.lose(attempt, 'The agent stopped responding');
      else if (attempt.state === 'stopping') this.terminate(attempt);
    }
    if (!run.ending) this.endAssignments(run);
    // Time in which nothing may start does not count as waiting.
    if (run.ending || this.isSuspended(run)) {
      this.sql.all('UPDATE swarm_starved SET since = NULL WHERE run_id = ?', runId);
    }
    if (run.ending) this.windDown(run);
    else if (this.isSuspended(run)) {
      for (const attempt of this.attempts(runId)) if (attempt.state === 'running') this.stop(run, attempt);
    } else this.schedule(run);
    this.updateRunState(runId);
  }

  private windDown(run: RunRow): void {
    const reason =
      run.ending === 'deadline'
        ? swarmError('deadline_exceeded', 'The run reached its time limit')
        : run.ending === 'revoke'
          ? swarmError('access_revoked', 'Access to this run was revoked')
          : swarmError('run_cancelled', 'The run was cancelled');
    // A revoke ends everything as cancelled. Otherwise work with an open draft is done.
    if (run.ending !== 'revoke') {
      for (const { id } of this.assignments(run.run_id)) this.settleFollowed(run.run_id, id);
    }
    for (const attempt of this.attempts(run.run_id)) {
      if (attempt.state === 'parked' || (run.ending === 'revoke' && attempt.state !== 'terminating')) {
        this.terminate(attempt);
      } else if (attempt.state === 'running') this.stop(run, attempt);
    }
    for (const assignment of this.assignments(run.run_id)) {
      if (isTerminalAssignmentState(assignment.state) || this.liveAttempt(run.run_id, assignment.id)) continue;
      // Work that had its own end keeps that reason: what a person stopped stays told apart from the rest.
      const own = this.endReason(run.run_id, assignment.id);
      this.setAssignment(run.run_id, assignment.id, 'cancelled', own ?? reason);
    }
  }

  /**
   * End the assignments that were stopped, and in the review time all other work that is not being
   * published. Whatever waits or has not started ends at once. An agent that still works may save first.
   * Everything after this can rely on it that no assignment that has to end is started or woken again.
   */
  private endAssignments(run: RunRow): void {
    const review = this.review(run);
    for (const { id, state } of this.assignments(run.run_id)) {
      if (isTerminalAssignmentState(state)) continue;
      const attempt = this.liveAttempt(run.run_id, id);
      const isIdle = !attempt || attempt.state === 'parked';
      const isLate = review !== null && this.now() >= review.latestAt;
      // Checks of an open draft are not followed into the time of the review, nor past a stop.
      const isOver = this.isReviewTime(run, id) || this.endOf(run.run_id, id)?.ending === 'stop';
      if (isOver && this.settleFollowed(run.run_id, id)) continue;
      if (this.isReviewTime(run, id) && !this.isDelivering(run.run_id, id) && (isIdle || isLate)) {
        this.recordEnd(run.run_id, id, 'time', this.lateReason(run, id, attempt));
      }
      const ending = this.endOf(run.run_id, id)?.ending;
      if (!ending || attempt?.state === 'terminating') continue;
      if (!attempt) this.setAssignment(run.run_id, id, 'cancelled', this.endReason(run.run_id, id));
      else if (isIdle || ending === 'time') this.terminate(attempt);
      else if (attempt.state === 'running') this.stop(run, attempt);
    }
  }

  /** End work whose draft is open as done, and its agent with it. False for any other work. */
  private settleFollowed(runId: string, assignmentId: string): boolean {
    if (!this.following(runId, assignmentId)) return false;
    if (isTerminalAssignmentState(this.assignment(runId, assignmentId).state)) return false;
    const attempt = this.liveAttempt(runId, assignmentId);
    if (attempt && attempt.state !== 'terminating') this.terminate(attempt);
    this.setAssignment(runId, assignmentId, 'succeeded', null, attempt);
    return true;
  }

  private following(runId: string, assignmentId: string): 'waiting' | 'fixing' | 'done' | null {
    const [row] = this.sql.all<{ phase: 'waiting' | 'fixing' | 'done' }>(
      'SELECT phase FROM swarm_following WHERE run_id = ? AND assignment_id = ?',
      runId,
      assignmentId,
    );
    return row?.phase ?? null;
  }

  /** Why work ended when the review time began. */
  private lateReason(run: RunRow, id: string, attempt: AttemptRow | undefined): SwarmError {
    const kept = 'What was saved is kept.';
    if (attempt?.wait === 'budget') {
      const message = `The spending limit did not cover the rest of this work. ${kept} Continue it with a higher limit.`;
      return swarmError('budget_exhausted', message);
    }
    if (attempt?.wait === 'approval') {
      const message = `Your answer did not come in time, so this work ended. ${kept} Continue it to answer.`;
      return swarmError('deadline_exceeded', message);
    }
    if (this.assignment(run.run_id, id).attempts === 0) {
      return swarmError('deadline_exceeded', 'There was no time left to start this work. Start it in a new run.');
    }
    return swarmError('deadline_exceeded', `The time for this work ended before it was finished. ${kept}`);
  }

  private schedule(run: RunRow): void {
    const { limits, assignments: requests } = this.request(run);
    const now = this.now();
    const review = this.review(run);
    const statesNow = () => new Map(this.assignments(run.run_id).map((a) => [a.id, a.state]));
    // A blocked assignment can block the ones after it, so repeat until nothing changes. This comes before
    // the waits, because one may end with it.
    for (let changed = true; changed; ) {
      changed = false;
      const states = statesNow();
      for (const request of requests) {
        if (states.get(request.id) !== 'pending') continue;
        const failed = request.dependsOn.find((id) =>
          ['failed', 'blocked', 'cancelled'].includes(states.get(id) ?? ''),
        );
        if (!failed) continue;
        this.setAssignment(run.run_id, request.id, 'blocked', this.blockedBy(run, failed));
        changed = true;
      }
    }

    // In the review time other agents only end or publish, so they leave the workers' places to the review.
    // Together they stay within what the contract allows.
    const isOutside = (id: string) => this.isReviewTime(run, id);
    const active = this.attempts(run.run_id).filter((a) => a.state !== 'parked');
    let room = CONTRACT_LIMITS.concurrentAttempts - active.length;
    let free = limits.maxConcurrent - active.filter((a) => !isOutside(a.assignment_id)).length;
    const hasPlace = (id: string) => room > 0 && (free > 0 || isOutside(id));
    const takePlace = (id: string) => {
      room -= 1;
      if (!isOutside(id)) free -= 1;
    };

    // Whether one that waited longer can still get enough money, so that later ones have to leave it.
    let isMoneyAwaited = false;
    for (const attempt of this.waiters(run.run_id)) {
      // A draft check can hand a repair straight back to the agent. Even that wake needs a worker.
      if (!hasPlace(attempt.assignment_id)) continue;
      if (attempt.wait === 'budget' && isMoneyAwaited) continue;
      const wake = this.wakeReason(run, attempt, now);
      if (!wake) {
        if (attempt.wait === 'budget') {
          const { free: unreserved, returning } = this.allowance(run, attempt.assignment_id);
          isMoneyAwaited = (attempt.wait_need ?? 0) <= unreserved + returning;
        }
        continue;
      }
      this.sql.all(
        `UPDATE swarm_attempt SET state = 'running', due_at = NULL, wait = NULL, wait_need = NULL, wait_until = NULL,
           wait_request = NULL WHERE attempt_id = ?`,
        attempt.attempt_id,
      );
      // It reserves the money only once it works again, so until then nobody else may take it.
      this.setControl(attempt, attempt.wait === 'tokens' ? null : attempt.wait_need);
      this.post(attempt, 'dispatch', { wake });
      this.setAssignment(run.run_id, attempt.assignment_id, 'running', null);
      takePlace(attempt.assignment_id);
    }

    if (this.trial) {
      // Each parked attempt may retain its VM. A wake above reuses that slot. New attempts,
      // including reviews, must wait for termination ACKs even after a successful finish.
      // At most 100 occupied teams × three slots also bounds the pool at 300 VMs.
      const leases = this.sql.all<{ n: number }>(
        `SELECT COUNT(*) AS n FROM (
        SELECT attempt_id FROM swarm_attempt WHERE run_id=? AND state <> 'ended'
        UNION SELECT attempt_id FROM swarm_outbox WHERE run_id=? AND kind='terminate')`,
        run.run_id,
        run.run_id,
      );
      room = Math.min(room, limits.maxConcurrent - (leases[0]?.n ?? limits.maxConcurrent));
    }
    const states = statesNow();
    if (review && states.get(review.id) === 'pending') {
      const others = requests.filter(({ id }) => id !== review.id).map(({ id }) => id);
      const isDue =
        now >= review.latestAt || others.every((id) => isTerminalAssignmentState(states.get(id) ?? 'pending'));
      if (!isDue) states.delete(review.id);
      else if (!others.some((id) => states.get(id) === 'succeeded' || this.artifacts(run.run_id, id).length > 0)) {
        const reason = swarmError('dependency_failed', 'No work produced a result, so there was nothing to review');
        this.setAssignment(run.run_id, review.id, 'blocked', reason);
        states.delete(review.id);
      }
    }
    // In the stored order, which the owner may have changed.
    for (const { id } of this.assignments(run.run_id)) {
      const request = requests.find((assignment) => assignment.id === id);
      if (!request || !hasPlace(id)) continue;
      const state = states.get(request.id) ?? '';
      if (!['pending', 'recovering', 'paused'].includes(state) || this.liveAttempt(run.run_id, request.id)) continue;
      if (request.dependsOn.some((id) => states.get(id) !== 'succeeded')) continue;
      if (this.trial && this.assignment(run.run_id, id).attempts >= limits.maxAttempts) {
        this.setAssignment(run.run_id, id, 'failed', swarmError('attempt_lost', 'The trial attempt limit was reached'));
        continue;
      }
      this.start(run, request);
      takePlace(request.id);
    }
    this.noteStarved(run);
  }

  /**
   * Tell the owner once about an assignment that has long been ready to start, or has long waited for money.
   * It only says so: the order, the limits and who works stay as they are.
   */
  private noteStarved(run: RunRow): void {
    const now = this.now();
    const review = this.review(run)?.id;
    const rows = this.assignments(run.run_id);
    const states = new Map(rows.map(({ id, state }) => [id, state]));
    for (const request of this.request(run).assignments) {
      const { id } = request;
      const state = states.get(id) ?? '';
      // The review starts only when its time has come, so until then it waits for nothing it should have.
      const isDue = id !== review || rows.every((row) => row.id === id || isTerminalAssignmentState(row.state));
      const isReady =
        ['pending', 'recovering', 'paused'].includes(state) &&
        isDue &&
        !this.liveAttempt(run.run_id, id) &&
        request.dependsOn.every((other) => states.get(other) === 'succeeded');
      const [row] = this.sql.all<{ since: number | null; told: number }>(
        'SELECT since, told FROM swarm_starved WHERE run_id = ? AND assignment_id = ?',
        run.run_id,
        id,
      );
      if (row?.told) continue;
      if (!isReady && state !== 'waiting_budget') {
        if (row) this.sql.all('DELETE FROM swarm_starved WHERE run_id = ? AND assignment_id = ?', run.run_id, id);
        continue;
      }
      const since = row?.since ?? now;
      const isLate = now - since >= STARVED_MS;
      this.sql.all(
        `INSERT INTO swarm_starved VALUES (?, ?, ?, ?)
         ON CONFLICT (run_id, assignment_id) DO UPDATE SET since = excluded.since, told = excluded.told`,
        run.run_id,
        id,
        since,
        isLate ? 1 : 0,
      );
      if (!isLate) continue;
      const text = state === 'waiting_budget' ? this.waitsForMoney(run, id) : this.waitsForWorker(run);
      this.emit(run.run_id, 'activity', { assignmentId: id, text });
    }
  }

  private waitsForMoney(run: RunRow, id: string): string {
    const need = this.liveAttempt(run.run_id, id)?.wait_need ?? 0;
    const { free } = this.allowance(run, id);
    const usd = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
    return `Has waited ${STARVED_MS / 60_000} minutes for money: its next step needs ${usd(need)} and ${usd(Math.max(0, free))} is free.`;
  }

  private waitsForWorker(run: RunRow): string {
    const busy = this.attempts(run.run_id)
      .filter(({ state }) => state !== 'parked')
      .map(({ assignment_id }) => `"${this.title(run, assignment_id)}"`);
    const why = busy.length > 0 ? `${busy.join(', ')} still hold the places` : 'no place for a worker is free';
    return `Has waited ${STARVED_MS / 60_000} minutes to start. It waits for a free worker: ${why}.`;
  }

  /** Names the work that failed. One that was itself blocked passes on the name it was given. */
  private blockedBy(run: RunRow, id: string): SwarmError {
    const { state, reason } = this.assignment(run.run_id, id);
    if (state === 'blocked' && reason) return JSON.parse(reason) as SwarmError;
    const title = this.title(run, id);
    if (this.endOf(run.run_id, id)?.ending === 'stop') {
      const message = `"${title}" was stopped, and this needs its result. Start both again to get this done`;
      return swarmError('dependency_failed', message);
    }
    return swarmError('dependency_failed', `"${title}" did not succeed, and this needs its result`);
  }

  private wakeReason(run: RunRow, attempt: AttemptRow, now: number): AttemptDispatch['wake'] {
    if (attempt.wait === 'stop') return 'resumed';
    if (attempt.wait === 'timer') return (attempt.wait_until ?? 0) <= now ? 'timer' : null;
    if (attempt.wait === 'budget') {
      return this.allowance(run, attempt.assignment_id).free >= (attempt.wait_need ?? 0) ? 'budget' : null;
    }
    if (attempt.wait === 'tokens') {
      // Also once no return can make room: its next call is then refused for good, which ends the work.
      const max = this.request(run).limits.maxTokens ?? 0;
      const { used, held } = this.tokens(run.run_id);
      const need = attempt.wait_need ?? 0;
      return used + need <= max || used - held + need > max ? 'timer' : null;
    }
    if (attempt.wait === 'reply') {
      const question = this.mailbox.question(run.run_id, attempt.wait_request ?? '');
      if (question?.reply === 'in_time') return 'reply';
      return !question || this.isSettled(run, question) ? 'unanswered' : null;
    }
    const [request] = this.sql.all<{ state: string }>(
      'SELECT state FROM swarm_approval WHERE run_id = ? AND request_id = ?',
      run.run_id,
      attempt.wait_request,
    );
    return request?.state === 'approved' ? 'approved' : request?.state === 'denied' ? 'denied' : null;
  }

  /** Whether waiting for the answer is over: it is there, came too late, or can no longer come. */
  private isSettled(run: RunRow, { reply, answerBy, recipient }: Question): boolean {
    return reply !== null || answerBy <= this.now() || this.readsNoMore(run.run_id, recipient);
  }

  /**
   * Why this question cannot be waited for; null when it can. Whoever has to answer must not depend, over
   * waits or unfinished work, on the one that asks.
   */
  private whyNotWait(run: RunRow, question: Question): string | null {
    if (this.isSettled(run, question)) return null;
    const { sender, recipient } = question;
    const { assignments } = this.request(run);
    // Who waits for whom. One whose question is settled goes on as soon as it has a place.
    const waits = new Map<string, string>();
    for (const { assignment_id, wait, wait_request } of this.attempts(run.run_id)) {
      if (wait !== 'reply' || !wait_request) continue;
      const question = this.mailbox.question(run.run_id, wait_request);
      if (question && !this.isSettled(run, question)) waits.set(assignment_id, question.recipient);
    }
    const needed = new Set([recipient]);
    // A set also visits what is added while it is walked.
    for (const id of needed) {
      const awaited = waits.get(id);
      if (awaited) needed.add(awaited);
      for (const source of assignments.find((a) => a.id === id)?.dependsOn ?? []) needed.add(source);
    }
    if (needed.has(sender)) return `"${this.title(run, recipient)}" itself waits for this work`;
    const before = (id: string): number =>
      Math.max(0, ...[...waits].filter(([, awaited]) => awaited === id).map(([waiter]) => 1 + before(waiter)));
    const after = (id: string | undefined): number => (id === undefined ? 0 : 1 + after(waits.get(id)));
    return before(sender) + after(recipient) > MAX_WAIT_CHAIN ? 'Too many tasks already wait for each other' : null;
  }

  /**
   * Move work that never started within the order of all such work. Whatever has started keeps its place,
   * and nothing moves past work that it needs or that needs it.
   */
  private move(run: RunRow, assignmentId: string, before: string | null): Result<object> {
    const rows = this.assignments(run.run_id);
    const isKnown = (id: string) => rows.some((row) => row.id === id);
    if (!isKnown(assignmentId) || (before !== null && !isKnown(before))) {
      return refuse('not_found', 'No such assignment');
    }
    const movable = rows.filter(
      ({ id, state, attempts }) =>
        state === 'pending' && attempts === 0 && id !== this.review(run)?.id && !this.endOf(run.run_id, id)?.ending,
    );
    const isMovable = (id: string) => movable.some((row) => row.id === id);
    if (!isMovable(assignmentId) || (before !== null && !isMovable(before))) {
      return refuse('state_conflict', 'Only work that has not started can change its place');
    }
    if (before === assignmentId) return DONE;
    const order = movable.map(({ id }) => id).filter((id) => id !== assignmentId);
    order.splice(before === null ? order.length : order.indexOf(before), 0, assignmentId);
    const from = movable.findIndex(({ id }) => id === assignmentId);
    const to = order.indexOf(assignmentId);
    const passed = movable.slice(Math.min(from, to), Math.max(from, to) + 1).map(({ id }) => id);
    const needs = (id: string, other: string) =>
      this.request(run)
        .assignments.find((a) => a.id === id)
        ?.dependsOn.includes(other) === true;
    const linked = passed.find((id) => (to < from ? needs(assignmentId, id) : needs(id, assignmentId)));
    if (linked) {
      const [first, second] = to < from ? [linked, assignmentId] : [assignmentId, linked];
      const message = `"${this.title(run, second)}" needs the result of "${this.title(run, first)}", so it has to stay after it`;
      return refuse('state_conflict', message);
    }
    if (to === from) return DONE;
    order.forEach((id, index) => {
      this.sql.all(
        'UPDATE swarm_assignment SET ordinal = ? WHERE run_id = ? AND id = ?',
        movable[index]?.ordinal ?? 0,
        run.run_id,
        id,
      );
    });
    const text = before === null ? 'Moved to the end of the order' : `Moved before "${this.title(run, before)}"`;
    this.emit(run.run_id, 'activity', { assignmentId, text });
    return DONE;
  }

  private title(run: RunRow, id: string): string {
    return this.request(run).assignments.find((assignment) => assignment.id === id)?.title ?? id;
  }

  private start(run: RunRow, request: AssignmentRequest): void {
    const attemptId = `swa_${this.newId()}`;
    this.sql.all('UPDATE swarm_run SET fence = fence + 1 WHERE run_id = ?', run.run_id);
    this.sql.all(
      `INSERT INTO swarm_attempt VALUES (?, ?, ?, ?, 'running', 0, 0, NULL, NULL, NULL, NULL, NULL)`,
      attemptId,
      run.run_id,
      request.id,
      this.mustRun(run.run_id).fence,
    );
    this.sql.all(
      'UPDATE swarm_assignment SET attempts = attempts + 1 WHERE run_id = ? AND id = ?',
      run.run_id,
      request.id,
    );
    const attempt = this.attempt(attemptId) as AttemptRow;
    this.post(attempt, 'dispatch');
    for (const steer of this.strandedSteers(run.run_id, request.id)) {
      this.dropMessage(steer);
      this.post(attempt, 'steer', { id: steer.id });
    }
    timing(this.sql, run.run_id, attemptId, { stage: 'queue', key: 'initial', ms: this.now() - run.created_at });
    this.emit(run.run_id, 'attempt.started', { attempt });
    this.setAssignment(run.run_id, request.id, 'running', null);
  }

  private stop(run: RunRow, attempt: AttemptRow): void {
    this.sql.all(
      `UPDATE swarm_attempt SET state = 'stopping', due_at = ? WHERE attempt_id = ?`,
      this.now() + this.request(run).limits.stopGraceMs,
      attempt.attempt_id,
    );
    this.post(attempt, 'stop');
  }

  /** Take the attempt's authority away now; the assignment moves on once its compute is gone. */
  private terminate(attempt: AttemptRow): void {
    this.closeWork(attempt);
    this.sql.all(
      `UPDATE swarm_attempt SET state = 'terminating', due_at = NULL, wait = NULL, wait_until = NULL
       WHERE attempt_id = ?`,
      attempt.attempt_id,
    );
    this.post(attempt, 'terminate');
  }

  private lose(attempt: AttemptRow, message: string): void {
    for (const call of this.openCalls(attempt)) this.noteCutOff(attempt, call, true);
    this.terminate(attempt);
    this.sql.all('UPDATE swarm_attempt SET lost = 1 WHERE attempt_id = ?', attempt.attempt_id);
    this.sql.all(
      'UPDATE swarm_assignment SET losses = losses + 1 WHERE run_id = ? AND id = ?',
      attempt.run_id,
      attempt.assignment_id,
    );
    this.emit(attempt.run_id, 'attempt.lost', { attempt, text: message, data: this.attemptTotals(attempt) });
    this.setAssignment(attempt.run_id, attempt.assignment_id, 'recovering', swarmError('attempt_lost', message));
  }

  private afterTermination(attempt: AttemptRow): void {
    const run = this.mustRun(attempt.run_id);
    if (run.ending) return; // Winding down settles the assignment.
    const assignment = this.assignment(attempt.run_id, attempt.assignment_id);
    if (isTerminalAssignmentState(assignment.state)) return;
    // Lost too often while it followed its checks: the work itself is done.
    const isGivenUp = attempt.lost && assignment.losses >= this.request(run).limits.maxAttempts;
    const ended = this.endReason(run.run_id, assignment.id);
    // An open draft may have been found only while the agent was removed, after a stop or the time.
    if ((isGivenUp || ended) && this.settleFollowed(run.run_id, assignment.id)) return;
    if (ended) this.setAssignment(run.run_id, assignment.id, 'cancelled', ended, attempt);
    // Destroyed only because the owner or the authority paused it: continue later, nothing counted.
    else if (!attempt.lost) this.setAssignment(run.run_id, assignment.id, 'paused', null, attempt, { wait: 'stop' });
    else if (assignment.losses >= this.request(run).limits.maxAttempts) {
      const reason = swarmError('attempt_lost', 'The agent was lost too many times; its last checkpoint is kept');
      this.setAssignment(run.run_id, assignment.id, 'failed', reason, attempt);
    }
  }

  private endAttempt(attempt: AttemptRow): void {
    this.sql.all(
      `UPDATE swarm_attempt SET state = 'ended', due_at = NULL, wait = NULL, wait_until = NULL WHERE attempt_id = ?`,
      attempt.attempt_id,
    );
  }

  /**
   * Whatever the attempt had in flight has no known result from here on. Workspace time is not in flight:
   * the sandbox goes on counting it, so it stays held until the meter settles it.
   */
  private closeWork(attempt: AttemptRow): void {
    this.clearControl(attempt);
    if (this.isHalted(attempt)) for (const call of this.openCalls(attempt)) this.noteCutOff(attempt, call, false);
    this.sql.all(
      `UPDATE swarm_call SET state = 'unknown' WHERE attempt_id = ? AND state = 'held' AND kind <> 'compute'`,
      attempt.attempt_id,
    );
    const open = this.sql.all<EffectRow>(
      `SELECT * FROM swarm_effect WHERE attempt_id = ? AND state = 'started'`,
      attempt.attempt_id,
    );
    for (const effect of open) {
      this.sql.all(
        `UPDATE swarm_effect SET state = 'unknown' WHERE run_id = ? AND effect_key = ?`,
        attempt.run_id,
        effect.effect_key,
      );
      this.emit(attempt.run_id, 'effect.unknown', {
        attempt,
        data: { kind: effect.kind, target: effect.target.slice(0, 500) },
      });
    }
  }

  private openCalls(attempt: AttemptRow): CallRow[] {
    return this.sql.all<CallRow>(
      `SELECT * FROM swarm_call WHERE attempt_id = ? AND state = 'held'`,
      attempt.attempt_id,
    );
  }

  /** The agent has to stop for now, and the work goes on later. */
  private isHalted(attempt: AttemptRow): boolean {
    const run = this.mustRun(attempt.run_id);
    if (this.endOf(run.run_id, attempt.assignment_id)?.ending) return false;
    return !run.ending && (attempt.state === 'stopping' || this.isSuspended(run));
  }

  /**
   * Tell the owner once what a model request without an answer may have cost. It is `counted` when a
   * restart or the loss of its agent cut it off, not when a pause stopped it: that is the owner's choice.
   * A request that was shown for a pause still counts when a restart turns out to have come first.
   */
  private noteCutOff(attempt: AttemptRow, call: CallRow, counted: boolean): void {
    const { run_id, assignment_id } = attempt;
    if (call.kind === 'tool' && call.state === 'held') {
      const usd = (Math.ceil(call.reserved / 1_000) / 1_000).toFixed(3);
      this.emit(run_id, 'activity', {
        attempt,
        text: `The agent was cut off during a paid tool call. It may have cost up to $${usd}, which stays set aside. It is not sent again by itself.`,
        data: { phase: 'tool', possibleMicros: call.reserved },
      });
    }
    if (call.kind !== 'model') return;
    const [shown] = this.sql.all('SELECT 1 FROM swarm_cut_off WHERE run_id = ? AND call_id = ?', run_id, call.call_id);
    this.sql.all(
      `INSERT INTO swarm_cut_off VALUES (?, ?, ?, ?)
       ON CONFLICT (run_id, call_id) DO UPDATE SET counted = MAX(counted, excluded.counted)`,
      run_id,
      call.call_id,
      assignment_id,
      counted ? 1 : 0,
    );
    if (shown) return;
    const times = this.cutOffs(run_id, assignment_id);
    const usd = (Math.ceil(call.reserved / 10_000) / 100).toFixed(2);
    const repeat = counted ? ` (repeat ${times} of ${CUT_OFF_REPEATS})` : '';
    const next =
      counted && times > CUT_OFF_REPEATS
        ? `This happened ${times} times, so the request is not sent again. What was saved is kept.`
        : `If the work goes on, the request is sent again and may be paid twice${repeat}.`;
    const what = counted ? 'cut off' : 'stopped';
    this.emit(run_id, 'activity', {
      attempt,
      text: `The agent was ${what} during a model request. It may have cost up to $${usd}, which stays set aside. ${next}`,
      data: { phase: 'model', possibleMicros: call.reserved },
    });
  }

  private cutOffs(runId: string, assignmentId: string): number {
    const [row] = this.sql.all<{ n: number }>(
      'SELECT COUNT(*) AS n FROM swarm_cut_off WHERE run_id = ? AND assignment_id = ? AND counted = 1',
      runId,
      assignmentId,
    );
    return row?.n ?? 0;
  }

  private updateRunState(runId: string): void {
    const run = this.mustRun(runId);
    const states = this.assignments(runId).map((a) => a.state);
    const has = (state: AssignmentState) => states.includes(state);
    let state: RunState;
    let reason: SwarmError | null = null;
    if (states.every(isTerminalAssignmentState)) {
      if (states.every((s) => s === 'succeeded')) state = 'completed';
      else if (run.ending === 'cancel' || run.ending === 'revoke') {
        state = 'cancelled';
        reason =
          run.ending === 'revoke'
            ? swarmError('access_revoked', 'Access to this run was revoked')
            : swarmError('cancelled', 'The run was cancelled');
      } else {
        // Without a success or a failure, the run ended as its work was ended.
        const endings = has('failed') ? [] : this.ends(runId).map(({ ending }) => ending);
        const isLate = run.ending === 'deadline' || endings.includes('time');
        if (has('succeeded')) state = 'partial';
        else if (isLate) state = 'expired';
        else state = endings.includes('stop') ? 'cancelled' : 'failed';
        if (run.ending === 'deadline' || state === 'expired') {
          reason = swarmError('deadline_exceeded', 'The run reached its time limit');
        } else if (state === 'cancelled') reason = swarmError('cancelled', 'All work of the run was stopped');
      }
    } else if (run.ending) state = 'active';
    else if (this.isSuspended(run)) {
      state = 'paused';
      if (!run.paused) reason = swarmError('authority_lapsed', 'Permission to continue ran out and needs renewal');
    } else if (has('running')) state = 'active';
    else if (has('recovering') || has('paused')) state = 'recovering';
    else if (has('waiting_approval')) state = 'waiting_approval';
    else if (has('waiting_budget')) state = 'waiting_budget';
    else if (has('sleeping')) state = 'sleeping';
    else state = 'planning';
    const text = reason ? JSON.stringify(reason) : null;
    if (state === run.state && text === run.reason) return;
    this.sql.all('UPDATE swarm_run SET state = ?, reason = ? WHERE run_id = ?', state, text, runId);
    this.emit(runId, 'run.state', { data: { state, reason: reason?.code ?? null } });
  }

  /** Cumulative ledger snapshot at this transition. Keep absent measurements distinct from zero. */
  private attemptTotals(attempt: AttemptRow): SwarmEvent['data'] {
    const [row] = this.sql.all<{
      actualMicros: number | null;
      openMicros: number | null;
      inputUnits: number | null;
      cachedInputUnits: number | null;
      outputUnits: number | null;
    }>(
      `SELECT SUM(CASE WHEN state = 'settled' THEN actual END) AS actualMicros,
         SUM(CASE WHEN state IN ('held', 'unknown') THEN reserved ELSE 0 END) AS openMicros,
         SUM(json_extract(usage, '$.inputUnits')) AS inputUnits, SUM(json_extract(usage, '$.cachedInputUnits')) AS cachedInputUnits,
         SUM(json_extract(usage, '$.outputUnits')) AS outputUnits
       FROM swarm_call WHERE run_id = ? AND attempt_id = ?`,
      attempt.run_id,
      attempt.attempt_id,
    );
    if (!row) return {};
    const { actualMicros, openMicros, inputUnits, cachedInputUnits, outputUnits } = row;
    return {
      ...(actualMicros !== null && { actualMicros }),
      ...(openMicros !== null && { openMicros }),
      ...(inputUnits !== null && { inputUnits }),
      ...(cachedInputUnits !== null && { cachedInputUnits }),
      ...(outputUnits !== null && { outputUnits }),
    };
  }

  private setAssignment(
    runId: string,
    id: string,
    state: AssignmentState,
    reason: SwarmError | null,
    attempt?: AttemptRow,
    wait?: { wait: WaitKind; dependencyId?: string },
  ): void {
    const before = this.assignment(runId, id);
    this.sql.all(
      'UPDATE swarm_assignment SET state = ?, reason = ?, updated_at = ? WHERE run_id = ? AND id = ?',
      state,
      reason ? JSON.stringify(reason) : null,
      this.now(),
      runId,
      id,
    );
    if (before.state !== state) {
      // A forced stop can end the attempt before windDown closes the assignment. The highest fence
      // in swarm_attempt_run identifies that attempt even after it has acknowledged termination.
      const source =
        attempt ??
        (before.attempts > 0 && isTerminalAssignmentState(state)
          ? this.sql.all<AttemptRow>(
              'SELECT * FROM swarm_attempt WHERE run_id = ? AND assignment_id = ? ORDER BY fence DESC LIMIT 1',
              runId,
              id,
            )[0]
          : undefined);
      this.emit(runId, 'assignment.state', {
        assignmentId: id,
        attempt: source,
        data: { state, reason: reason?.code ?? null, ...wait, ...(source && this.attemptTotals(source)) },
      });
    }
    if (!isTerminalAssignmentState(state)) return;
    for (const steer of this.strandedSteers(runId, id)) this.dropMessage(steer);
    this.reportUnheard(runId, id);
  }

  /** Tell the owner what no agent read, now that the assignment has ended. */
  private reportUnheard(runId: string, assignmentId: string): void {
    const closed = new Set(
      this.sql
        .all<{ word_id: string }>('SELECT word_id FROM swarm_heard WHERE run_id = ?', runId)
        .map((row) => row.word_id),
    );
    for (const word of this.fromOwner(runId, assignmentId)) {
      if (closed.has(wordKey(runId, word))) continue;
      this.closeWord(runId, word);
      this.emit(runId, 'steer.undelivered', {
        assignmentId,
        data: word.kind === 'message' ? { commandId: word.id.slice(runId.length + 1) } : { requestId: word.id },
      });
    }
  }

  private closeWord(runId: string, word: OwnerWord): void {
    this.sql.all('INSERT OR IGNORE INTO swarm_heard VALUES (?, ?)', runId, wordKey(runId, word));
  }

  /** Words no attempt has taken in. Call it only while the assignment has no live attempt. */
  private strandedSteers(runId: string, assignmentId: string): OutboxRow[] {
    return this.sql.all(
      `SELECT o.* FROM swarm_outbox o JOIN swarm_attempt a ON a.attempt_id = o.attempt_id
       WHERE o.kind = 'steer' AND a.run_id = ? AND a.assignment_id = ? ORDER BY o.ordinal`,
      runId,
      assignmentId,
    );
  }

  private dropMessage(row: OutboxRow): void {
    this.sql.all('DELETE FROM swarm_outbox WHERE id = ?', row.id);
  }

  /**
   * Delete a finished run's content now instead of at its expiry. `deleted` once nothing but the id is
   * left, `absent` when there was no content. For an adapter that implements the runtime's file port.
   */
  forget(access: RunAccess, runId: string): Result<{ history: 'deleted' | 'absent' }> {
    return this.change(() => {
      const run = this.run(runId);
      if (!run) return { ok: true, history: 'absent' };
      if (!permits(access, run)) return refuse('not_found', 'No such run');
      if (run.purged) return { ok: true, history: 'absent' };
      if (!isTerminalRunState(run.state)) return refuse('state_conflict', 'The run has not ended');
      this.purge(run);
      return { ok: true, history: 'deleted' };
    });
  }

  /**
   * What a deletion of this run has to answer for: whether agents ever worked on it, and how many of
   * them are not confirmed to be gone. Still known after the content was deleted.
   */
  remains(runId: string): { attempts: number; terminations: number } {
    const [row] = this.sql.all<{ n: number }>(
      `SELECT COUNT(*) AS n FROM swarm_outbox WHERE run_id = ? AND kind = 'terminate'`,
      runId,
    );
    return { attempts: this.run(runId)?.fence ?? 0, terminations: row?.n ?? 0 };
  }

  /**
   * Delete the run's content. Its id stays, so a late retry of the submission is refused instead of
   * running paid work again, and so does its ledger, which holds only ids, amounts and token counts.
   * Compute that is still up is destroyed through the outbox.
   */
  private purge(run: RunRow): void {
    for (const attempt of this.attempts(run.run_id)) {
      if (attempt.state !== 'terminating') this.post(attempt, 'terminate');
    }
    // Nobody can report on an open call any more.
    this.sql.all(`UPDATE swarm_call SET state = 'unknown' WHERE run_id = ? AND state = 'held'`, run.run_id);
    this.sql.all(`DELETE FROM swarm_outbox WHERE run_id = ? AND kind <> 'terminate'`, run.run_id);
    const tables = [
      'assignment',
      'attempt',
      'event',
      'observation',
      'stage',
      'tool_start',
      'call_end',
      'effect',
      'artifact',
      'approval',
      'command',
      'heard',
      'cut_off',
      'call_tokens',
      'tool_call',
      'preview',
      'following',
      'starved',
      'transcript',
      'transcript_run',
    ];
    for (const table of [
      ...tables,
      'assignment_control',
      'assignment_end',
      'patch_path',
      'patch_edit',
      'message',
      'question',
    ]) {
      this.sql.all(`DELETE FROM swarm_${table} WHERE run_id = ?`, run.run_id);
    }
    this.transcriptLog.forget(run.run_id);
    this.sql.all(`UPDATE swarm_run SET purged = 1, request = '', reason = NULL WHERE run_id = ?`, run.run_id);
  }

  // ---------------------------------------------------------------- guards

  private isSuspended(run: RunRow): boolean {
    return run.paused === 1 || run.authority_until <= this.now();
  }

  private isExpired(run: RunRow): boolean {
    return run.purged === 1 || run.expires_at <= this.now();
  }

  private readable(access: RunAccess, runId: string): { ok: true; row: RunRow } | { ok: false; error: SwarmError } {
    const row = this.run(runId);
    if (!row || !permits(access, row)) return refuse('not_found', 'No such run');
    if (this.isExpired(row)) return refuse('expired', 'This run has expired');
    return { ok: true, row };
  }

  private mayWork(run: RunRow, attempt: AttemptRow): Result<object> {
    if (this.trial && !this.trial.allowed(this.now())) return refuse('access_revoked', 'Trial authority expired');
    if (run.ending === 'revoke') return refuse('access_revoked', 'Access to this run was revoked');
    if (run.ending === 'deadline' || run.deadline_at <= this.now()) {
      return refuse('deadline_exceeded', 'The run reached its time limit');
    }
    if (run.ending) return refuse('cancelled', 'The run was cancelled');
    if (run.paused) return refuse('paused', 'The run is paused');
    if (run.authority_until <= this.now()) return refuse('authority_lapsed', 'Permission to continue ran out');
    const { assignment_id } = attempt;
    if (this.endOf(run.run_id, assignment_id)?.ending === 'stop') return refuse('cancelled', 'This work was stopped');
    if (this.isReviewTime(run, assignment_id, 'latestAt') && !this.isDelivering(run.run_id, assignment_id)) {
      return refuse('deadline_exceeded', REVIEW_TIME);
    }
    return attempt.state === 'running' ? DONE : refuse('paused', 'The agent was asked to stop');
  }

  /** The attempt still owns its assignment, so it may record progress, even while it is stopping. */
  private asWriter<T extends object>(ref: AttemptRef, fn: (run: RunRow, attempt: AttemptRow) => Result<T>): Result<T> {
    return this.change(() => this.write(ref, fn));
  }

  private write<T extends object>(ref: AttemptRef, fn: (run: RunRow, attempt: AttemptRow) => Result<T>): Result<T> {
    const attempt = this.attempt(ref.attemptId);
    const run = attempt && this.run(attempt.run_id);
    if (!attempt || !run || this.isExpired(run)) return refuse('stale_writer', STALE);
    const lapsed = attempt.due_at !== null && attempt.due_at <= this.now();
    if (attempt.fence !== ref.fence || GONE.includes(attempt.state) || lapsed) {
      return refuse('stale_writer', STALE);
    }
    if (attempt.state === 'running') {
      attempt.due_at = this.now() + this.request(run).limits.attemptLeaseMs;
      this.sql.all('UPDATE swarm_attempt SET due_at = ? WHERE attempt_id = ?', attempt.due_at, attempt.attempt_id);
    }
    return fn(run, attempt);
  }

  /** The attempt may also start something new: spend, use a tool, change something outside. */
  private asWorker<T extends object>(
    ref: AttemptRef,
    capability: Capability | null,
    fn: (run: RunRow, attempt: AttemptRow) => Result<T>,
  ): Result<T> {
    return this.asWriter<T>(ref, (run, attempt) => {
      const allowed = this.mayWork(run, attempt);
      if (!allowed.ok) return allowed;
      if (capability && !this.capabilities(run, attempt.assignment_id).includes(capability)) {
        return refuse('capability_denied', `This run may not use ${capability}`);
      }
      return fn(run, attempt);
    });
  }

  /** What an assignment may use. The closing review never publishes or serves a preview, whatever the run may do. */
  private capabilities(run: RunRow, assignmentId: string): Capability[] {
    const { capabilities } = this.request(run);
    if (assignmentId !== this.review(run)?.id) return capabilities;
    return capabilities.filter((held) => held !== PUBLISH && held !== UPDATE && held !== 'sandbox.preview');
  }

  private review(run: RunRow): Review | null {
    const { closing } = this.request(run);
    if (!closing) return null;
    const { assignmentId, reserveMicros, reserveMs } = closing;
    const startsAt = run.deadline_at - reserveMs;
    const latestAt = startsAt + Math.min(LATEST_REVIEW_MS, Math.floor(reserveMs / 2));
    return { id: assignmentId, reserveMicros, startsAt, latestAt };
  }

  /** The review that money and time are kept for. Once it was stopped, both belong to the other work. */
  private keptReview(run: RunRow): Review | null {
    const review = this.review(run);
    return review && this.endOf(run.run_id, review.id)?.ending !== 'stop' ? review : null;
  }

  /** Whether the time of this assignment is over, because the rest of the run is for the review of it. */
  private isReviewTime(run: RunRow, assignmentId: string, since: 'startsAt' | 'latestAt' = 'startsAt'): boolean {
    const review = this.keptReview(run);
    return review !== null && review.id !== assignmentId && this.now() >= review[since];
  }

  private workEndsAt(run: RunRow, assignmentId: string): number {
    const review = this.keptReview(run);
    return review && review.id !== assignmentId ? review.startsAt : run.deadline_at;
  }

  private isUnreviewed(run: RunRow): boolean {
    const review = this.review(run);
    return review !== null && this.assignment(run.run_id, review.id).state !== 'succeeded';
  }

  /** The other assignments whose results this one may read. */
  private sources(run: RunRow, assignmentId: string): string[] {
    const { assignments } = this.request(run);
    if (assignmentId === this.review(run)?.id)
      return assignments.map(({ id }) => id).filter((id) => id !== assignmentId);
    return assignments.find(({ id }) => id === assignmentId)?.dependsOn ?? [];
  }

  /** The attempt's assignment among those it may exchange messages with. */
  private member(run: RunRow, { assignment_id: id }: AttemptRow): Member {
    return { runId: run.run_id, id, group: linkedGroup(this.request(run).assignments, id) };
  }

  private change<T>(fn: () => T): T {
    const result = this.sql.transaction(fn);
    this.onWork();
    return result;
  }

  // ---------------------------------------------------------------- storage

  private run(runId: string): RunRow | undefined {
    return this.sql.all<RunRow>('SELECT * FROM swarm_run WHERE run_id = ?', runId)[0];
  }
  private mustRun(runId: string): RunRow {
    return this.run(runId) as RunRow;
  }
  /** Read many times in one step and long, so the last one stays parsed. Nobody may change it. */
  private request({ request: text }: RunRow): RunRequest {
    if (this.parsed?.text !== text) this.parsed = { text, request: JSON.parse(text) as RunRequest };
    return this.parsed.request;
  }
  private target(run: RunRow, assignmentId: string): AssignmentRequest['target'] {
    return this.request(run).assignments.find((a) => a.id === assignmentId)?.target ?? null;
  }
  private assignments(runId: string): AssignmentRow[] {
    return this.sql.all('SELECT * FROM swarm_assignment WHERE run_id = ? ORDER BY ordinal', runId);
  }
  private assignment(runId: string, id: string): AssignmentRow {
    const [row] = this.sql.all<AssignmentRow>('SELECT * FROM swarm_assignment WHERE run_id = ? AND id = ?', runId, id);
    return row as AssignmentRow;
  }
  private attempt(attemptId: string): AttemptRow | undefined {
    return this.sql.all<AttemptRow>('SELECT * FROM swarm_attempt WHERE attempt_id = ?', attemptId)[0];
  }
  /** Attempts that are not over, oldest first. */
  private attempts(runId: string): AttemptRow[] {
    return this.sql.all(`SELECT * FROM swarm_attempt WHERE run_id = ? AND state <> 'ended' ORDER BY fence`, runId);
  }
  /** Parked attempts, the one that waits longest first, then in the order of the run. */
  private waiters(runId: string): AttemptRow[] {
    return this.sql.all(
      `SELECT t.* FROM swarm_attempt t
       JOIN swarm_assignment a ON a.run_id = t.run_id AND a.id = t.assignment_id
       LEFT JOIN swarm_assignment_control c ON c.run_id = t.run_id AND c.assignment_id = t.assignment_id
       WHERE t.run_id = ? AND t.state = 'parked' ORDER BY c.at, a.ordinal`,
      runId,
    );
  }
  private liveAttempt(runId: string, assignmentId: string): AttemptRow | undefined {
    return this.sql.all<AttemptRow>(
      `SELECT * FROM swarm_attempt WHERE run_id = ? AND assignment_id = ? AND state <> 'ended' ORDER BY fence LIMIT 1`,
      runId,
      assignmentId,
    )[0];
  }
  private ends(runId: string): EndRow[] {
    return this.sql.all('SELECT * FROM swarm_assignment_end WHERE run_id = ?', runId);
  }
  private endOf(runId: string, assignmentId: string): EndRow | undefined {
    return this.ends(runId).find((row) => row.assignment_id === assignmentId);
  }
  private isDelivering(runId: string, assignmentId: string): boolean {
    return (this.endOf(runId, assignmentId)?.delivering_at ?? null) !== null;
  }
  /** Whether its agent gets no turn any more in which it could read a message. An end is recorded before that. */
  private readsNoMore(runId: string, assignmentId: string): boolean {
    return (
      this.endOf(runId, assignmentId) !== undefined ||
      isTerminalAssignmentState(this.assignment(runId, assignmentId).state)
    );
  }
  /** The first end that is recorded stands. */
  private recordEnd(runId: string, assignmentId: string, ending: 'stop' | 'time', reason: SwarmError): void {
    this.sql.all(
      `INSERT INTO swarm_assignment_end VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT (run_id, assignment_id) DO UPDATE SET ending = excluded.ending, reason = excluded.reason,
         at = excluded.at WHERE ending IS NULL`,
      runId,
      assignmentId,
      ending,
      JSON.stringify(reason),
      this.now(),
    );
  }
  /** Why an assignment has to end before the run does, with the pull request that outlives it; null when it goes on. */
  private endReason(runId: string, assignmentId: string): SwarmError | null {
    const reason = this.endOf(runId, assignmentId)?.reason;
    if (!reason) return null;
    const { code, message } = JSON.parse(reason) as SwarmError;
    const [link] = this.links(runId, assignmentId);
    return swarmError(code, link ? `${message} Its draft pull request stays open: ${link}` : message);
  }
  private links(runId: string, assignmentId: string): string[] {
    return this.sql
      .all<{ receipt: string }>(
        `SELECT receipt FROM swarm_effect WHERE run_id = ? AND assignment_id = ? AND kind = 'pull_request'
           AND state = 'applied' AND receipt IS NOT NULL ORDER BY at, effect_key`,
        runId,
        assignmentId,
      )
      .map(({ receipt }) => receipt);
  }
  private artifacts(runId: string, assignmentId: string): ArtifactRef[] {
    return this.sql
      .all<{ ref: string }>(
        'SELECT ref FROM swarm_artifact WHERE run_id = ? AND assignment_id = ? ORDER BY at, id',
        runId,
        assignmentId,
      )
      .map(({ ref }) => JSON.parse(ref) as ArtifactRef);
  }
  private savedPatch({ checkpoint }: AssignmentRow): string | null {
    return checkpoint ? ((JSON.parse(checkpoint) as Checkpoint).patch?.id ?? null) : null;
  }

  /** Files that the saved patches of several finished assignments change; `alsoId` counts as finished. */
  private overlaps(run: RunRow, alsoId?: string) {
    type Change = { id: string; digest: string; edits: Edit[] };
    const byPath = new Map<string, { path: string; changes: Change[] }>();
    const peers = new Map<string, Map<string, string>>();
    const note = (id: string, peer: string, path: string) => {
      const touched = peers.get(id) ?? new Map<string, string>();
      if (!touched.has(peer)) touched.set(peer, path);
      peers.set(id, touched);
    };
    const review = this.review(run)?.id;
    const targets = new Map(this.request(run).assignments.map(({ id, target }) => [id, target]));
    for (const row of this.assignments(run.run_id)) {
      const isFinished =
        row.state === 'succeeded' ||
        (!isTerminalAssignmentState(row.state) && (row.id === alsoId || this.isDelivering(run.run_id, row.id)));
      if (!isFinished || row.id === review || !row.checkpoint) continue;
      const target = targets.get(row.id);
      const { patch, baseSha } = JSON.parse(row.checkpoint) as Checkpoint;
      if (!target || !patch || baseSha !== target.baseSha) continue;
      const paths = this.sql.all<{ path: string; edits: string | null }>(
        `SELECT p.path, e.edits FROM swarm_patch_path p
         JOIN swarm_artifact a ON a.run_id = p.run_id AND a.id = p.artifact_id
         LEFT JOIN swarm_patch_edit e USING (run_id, artifact_id, path)
         WHERE p.run_id = ? AND p.artifact_id = ? AND a.assignment_id = ?`,
        run.run_id,
        patch.id,
        row.id,
      );
      for (const { path, edits } of paths) {
        if (!shareablePath(path)) continue;
        const key = JSON.stringify([target.repositoryId, baseSha, path]);
        const file = byPath.get(key) ?? { path, changes: [] as Change[] };
        file.changes.push({ id: row.id, digest: patch.sha256, edits: edits ? JSON.parse(edits) : [] });
        byPath.set(key, file);
      }
    }
    const locations: Overlap[] = [];
    const files: Overlap[] = [];
    const sorted = [...byPath.values()]
      .filter(({ changes }) => changes.length > 1)
      .sort((a, b) => (a.path < b.path ? -1 : a.path === b.path ? 0 : 1));
    for (const { path, changes } of sorted) {
      let sameLocation = false;
      for (const [i, a] of changes.entries()) {
        for (const b of changes.slice(i + 1)) {
          if (a.digest === b.digest || !sharedEdit(a.edits, b.edits)) continue;
          sameLocation = true;
          note(a.id, b.id, path);
          note(b.id, a.id, path);
        }
      }
      (sameLocation ? locations : files).push({ path, assignmentIds: changes.map((c) => c.id) });
    }
    return { files: [...locations, ...files].slice(0, MAX_OVERLAPS), peers };
  }

  private results(run: RunRow, ids: readonly string[]): WorkResult[] {
    return this.assignments(run.run_id)
      .filter(({ id }) => ids.includes(id))
      .map((row) => {
        const patch = this.savedPatch(row);
        return {
          assignmentId: row.id,
          title: this.title(run, row.id),
          state: row.state,
          reason: row.reason ? (JSON.parse(row.reason) as SwarmError).message : null,
          summary: row.summary,
          files: this.artifacts(run.run_id, row.id).filter(({ id, kind }) => kind !== 'patch' || id === patch),
          links: this.links(run.run_id, row.id),
        };
      });
  }

  private call(runId: string, callId: string): CallRow | undefined {
    return this.sql.all<CallRow>('SELECT * FROM swarm_call WHERE run_id = ? AND call_id = ?', runId, callId)[0];
  }
  /** The workspace time that an attempt bought, in order. */
  private slices(attemptId: string): (CallRow & { run_id: string })[] {
    return this.sql.all(`SELECT * FROM swarm_call WHERE attempt_id = ? AND kind = 'compute' ORDER BY rowid`, attemptId);
  }
  /** Workspace time of the run that is bought and not settled. */
  private openSliceMicros(runId: string): Micros {
    const [row] = this.sql.all<{ total: number | null }>(
      `SELECT SUM(reserved) AS total FROM swarm_call WHERE run_id = ? AND kind = 'compute' AND state = 'held'`,
      runId,
    );
    return row?.total ?? 0;
  }
  /** Whether all workspace time of the assignment is settled, and none may have run without being counted. */
  private isWorkspaceTimeKnown(runId: string, assignmentId: string): boolean {
    const open = this.sql.all(
      `SELECT 1 FROM swarm_call WHERE run_id = ? AND assignment_id = ? AND kind = 'compute'
         AND (state = 'held' OR json_extract(usage, '$.complete') = 0) LIMIT 1`,
      runId,
      assignmentId,
    );
    return open.length === 0;
  }
  private effect(runId: string, key: string): EffectRow | undefined {
    return this.sql.all<EffectRow>('SELECT * FROM swarm_effect WHERE run_id = ? AND effect_key = ?', runId, key)[0];
  }

  /** Of the whole run, or what one assignment has in it. */
  private spend(run: RunRow, assignmentId: string | null = null): Spend {
    const sums = { actual: 0, held: 0, unknown: 0 };
    const rows = this.sql.all<{ state: string; reserved: number; actual: number }>(
      `SELECT state, SUM(reserved) AS reserved, SUM(actual) AS actual FROM swarm_call
       WHERE run_id = ? AND assignment_id = COALESCE(?, assignment_id) GROUP BY state`,
      run.run_id,
      assignmentId,
    );
    for (const row of rows) {
      if (row.state === 'settled') sums.actual = row.actual;
      if (row.state === 'held') sums.held = row.reserved;
      if (row.state === 'unknown') sums.unknown = row.reserved;
    }
    return {
      capMicros: run.cap,
      actualMicros: sums.actual,
      heldMicros: sums.held,
      unknownMicros: sums.unknown,
      remainingMicros: run.cap === null ? null : Math.max(0, run.cap - sums.actual - sums.held - sums.unknown),
    };
  }

  /**
   * Tokens of the run. A settled call counts what the provider reported. A call in flight, one whose
   * answer never came and one without a report count what they reserved; `held` is the part of the first.
   */
  private tokens(runId: string): { used: number; held: number } {
    const [row] = this.sql.all<{ used: number | null; held: number | null }>(
      `SELECT SUM(CASE c.state WHEN 'released' THEN 0 WHEN 'settled' THEN COALESCE(
           json_extract(c.usage, '$.inputUnits') + json_extract(c.usage, '$.cachedInputUnits')
             + json_extract(c.usage, '$.outputUnits'), t.reserved) ELSE t.reserved END) AS used,
         SUM(CASE WHEN c.state = 'held' THEN t.reserved ELSE 0 END) AS held
       FROM swarm_call_tokens t JOIN swarm_call c ON c.run_id = t.run_id AND c.call_id = t.call_id
       WHERE t.run_id = ?`,
      runId,
    );
    return { used: row?.used ?? 0, held: row?.held ?? 0 };
  }

  private toolCalls(runId: string): number {
    const [row] = this.sql.all<{ n: number }>(
      "SELECT COUNT(*) AS n FROM swarm_tool_call WHERE run_id = ? AND assignment_id<>'@connected'",
      runId,
    );
    return row?.n ?? 0;
  }

  private counts(run: RunRow): Pick<RunSnapshot, 'counts'> {
    const { maxTokens, maxToolCalls } = this.request(run).limits;
    if (maxTokens === undefined && maxToolCalls === undefined) return {};
    return {
      counts: {
        ...(maxTokens !== undefined && { tokens: { max: maxTokens, used: this.tokens(run.run_id).used } }),
        ...(maxToolCalls !== undefined && { toolCalls: { max: maxToolCalls, used: this.toolCalls(run.run_id) } }),
      },
    };
  }

  /**
   * What this assignment may reserve now: endless without a cap, below zero once a call cost more than
   * its reservation. `returning` may still come back, because others only hold it or have it promised;
   * money spent or unaccounted for does not, nor does workspace time, which is bought to be used and stays
   * held while its agent waits. A promise counts only while its agent works, because a
   * release that does not know promises leaves them behind. What is kept for the closing review is not
   * free for other work until the review has ended.
   */
  private allowance(run: RunRow, assignmentId: string): { free: number; returning: number } {
    const { capMicros, actualMicros, heldMicros, unknownMicros } = this.spend(run);
    const [others] = this.sql.all<{ promised: number | null }>(
      `SELECT SUM(c.promised) AS promised FROM swarm_assignment_control c
       WHERE c.run_id = ? AND c.assignment_id <> ? AND EXISTS (
         SELECT 1 FROM swarm_attempt t WHERE t.run_id = c.run_id AND t.assignment_id = c.assignment_id
           AND t.state IN ('running', 'stopping'))`,
      run.run_id,
      assignmentId,
    );
    const bought = this.openSliceMicros(run.run_id);
    const returning = heldMicros - bought + (others?.promised ?? 0);
    const review = this.keptReview(run);
    const isKept =
      review && review.id !== assignmentId && !isTerminalAssignmentState(this.assignment(run.run_id, review.id).state);
    const cap = (capMicros ?? Number.POSITIVE_INFINITY) - (isKept ? review.reserveMicros : 0);
    return { free: cap - actualMicros - unknownMicros - bought - returning, returning };
  }

  /** Without an amount the assignment waits from now on; with one it was woken to reserve that much. */
  private setControl(attempt: AttemptRow, promised: Micros | null): void {
    this.sql.all(
      'INSERT OR REPLACE INTO swarm_assignment_control VALUES (?, ?, ?, ?)',
      attempt.run_id,
      attempt.assignment_id,
      this.now(),
      promised,
    );
  }

  private clearControl(attempt: AttemptRow): void {
    this.sql.all(
      'DELETE FROM swarm_assignment_control WHERE run_id = ? AND assignment_id = ?',
      attempt.run_id,
      attempt.assignment_id,
    );
  }

  private noticeSpend(runId: string): void {
    const run = this.mustRun(runId);
    const { cap } = run;
    if (cap === null) return;
    const { actualMicros } = this.spend(run);
    const reached = BUDGET_NOTICES.filter((percent) => cap > 0 && actualMicros * 100 >= cap * percent).at(-1);
    if (!reached || reached <= run.notice) return;
    this.sql.all('UPDATE swarm_run SET notice = ? WHERE run_id = ?', reached, runId);
    this.emit(runId, 'budget.threshold', { data: { percent: reached, actualMicros, capMicros: cap } });
  }

  private touch(runId: string): void {
    this.sql.all('UPDATE swarm_run SET revision = revision + 1, updated_at = ? WHERE run_id = ?', this.now(), runId);
  }

  private emit(
    runId: string,
    type: (typeof EVENT_TYPES)[number],
    event: { attempt?: AttemptRow; assignmentId?: string; text?: string; data?: SwarmEvent['data'] },
  ): void {
    this.touch(runId);
    this.sql.all('UPDATE swarm_run SET last_seq = last_seq + 1 WHERE run_id = ?', runId);
    this.sql.all(
      'INSERT INTO swarm_event VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      runId,
      this.mustRun(runId).last_seq,
      this.now(),
      type,
      event.attempt?.assignment_id ?? event.assignmentId ?? null,
      event.attempt?.attempt_id ?? null,
      event.text?.slice(0, CONTRACT_LIMITS.eventTextChars) ?? null,
      JSON.stringify(event.data ?? {}),
    );
  }

  private post(
    attempt: AttemptRow,
    kind: OutboxRow['kind'],
    message: { wake?: AttemptDispatch['wake']; id?: string } = {},
  ): void {
    if (kind === 'terminate') {
      // Nothing it was still to be told matters any more, except steers, which outlive the attempt.
      this.sql.all(`DELETE FROM swarm_outbox WHERE attempt_id = ? AND kind <> 'steer'`, attempt.attempt_id);
    }
    this.sql.all(
      `INSERT INTO swarm_outbox
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM swarm_outbox))`,
      message.id ?? this.newId(),
      attempt.run_id,
      attempt.attempt_id,
      attempt.fence,
      kind,
      message.wake ?? null,
      this.now(),
    );
  }

  private dispatchFor(attempt: AttemptRow, row: OutboxRow): AttemptDispatch {
    const run = this.mustRun(attempt.run_id);
    const request = this.request(run);
    const { checkpoint } = this.assignment(run.run_id, attempt.assignment_id);
    const review = this.review(run);
    const isReview = attempt.assignment_id === review?.id;
    const sources = this.sources(run, attempt.assignment_id);
    const member = this.member(run, attempt);
    const linked = member.group.filter(({ id }) => id !== member.id && !this.readsNoMore(run.run_id, id));
    const canUseMessages = linked.length > 0 || this.mailbox.list(member).length > 0;
    return {
      attemptId: attempt.attempt_id,
      fence: attempt.fence,
      dispatchId: row.id,
      runId: run.run_id,
      goal: request.goal,
      profile: request.profile,
      capabilities: this.capabilities(run, attempt.assignment_id),
      ...(this.countsWorkspace(run) && { priceVersion: request.budget.priceVersion }),
      model: request.model,
      privacy: request.privacy,
      maxTurns: request.limits.maxTurns,
      ...(request.limits.maxToolCalls !== undefined && { countsToolCalls: true as const }),
      deadlineAt: this.workEndsAt(run, attempt.assignment_id),
      assignment: request.assignments.find((a) => a.id === attempt.assignment_id) as AssignmentRequest,
      owner: request.principal.owner,
      installationId: request.github?.installationId ?? null,
      ...(request.tools ? { tools: request.tools, ...(request.toolPolicy && { toolPolicy: request.toolPolicy }) } : {}),
      ...(request.agentkitMcp ? { agentkitMcp: true as const } : {}),
      inputs: request.inputs ?? [],
      ...(sources.length > 0 && { results: this.results(run, sources) }),
      ...(isReview && { overlaps: this.overlaps(run).files }),
      ...(canUseMessages && { linked: linked.map(({ id, title }) => ({ id, title })) }),
      checkpoint: checkpoint ? (JSON.parse(checkpoint) as Checkpoint) : null,
      wake: row.wake,
      fromOwner: this.fromOwner(run.run_id, attempt.assignment_id),
    };
  }

  private fromOwner(runId: string, assignmentId: string): OwnerWord[] {
    const events = this.sql.all<{ type: string; data: string }>(
      `SELECT type, data FROM swarm_event
       WHERE run_id = ? AND assignment_id = ? AND type IN ('steer.accepted', 'approval.resolved') ORDER BY seq`,
      runId,
      assignmentId,
    );
    return events.map(({ type, data }): OwnerWord => {
      const { commandId, requestId } = JSON.parse(data) as { commandId: string; requestId: string };
      if (type === 'steer.accepted') {
        const [command] = this.sql.all<{ body: string }>(
          'SELECT body FROM swarm_command WHERE run_id = ? AND command_id = ?',
          runId,
          commandId,
        );
        const { text } = JSON.parse(command?.body ?? '{}') as { text: string };
        return { id: messageId(runId, commandId), kind: 'message', text };
      }
      const [request] = this.sql.all<{ action: string; state: 'approved' | 'denied' }>(
        'SELECT action, state FROM swarm_approval WHERE run_id = ? AND request_id = ?',
        runId,
        requestId,
      );
      const { action, state } = request as { action: string; state: 'approved' | 'denied' };
      return { id: requestId, kind: 'decision', action, decision: state };
    });
  }

  private snapshot(run: RunRow): RunSnapshot {
    const requests = new Map(this.request(run).assignments.map((request) => [request.id, request]));
    const parse = <T>(text: string | null) => (text ? (JSON.parse(text) as T) : null);
    const review = this.review(run);
    const kept = this.keptReview(run);
    const overlaps = review ? this.overlaps(run) : null;
    // Only the owner-facing summary changes. Peer results, paid reviews and the saved patches stay intact.
    const summary = (row: AssignmentRow) => {
      if (!overlaps?.peers.size || !(row.id === review?.id || overlaps.peers.has(row.id))) return row.summary;
      const ids =
        row.id === review?.id ? [...overlaps.peers.keys()] : [row.id, ...(overlaps.peers.get(row.id)?.keys() ?? [])];
      const issues = [...new Set(ids.map((id) => requests.get(id)?.target?.issue).filter((n) => n != null))];
      const names = issues.length === ids.length ? ` (${issues.map((n) => `#${n}`).join(', ')})` : '';
      const warning = `Some patches${names} edit the same lines or insert at the same position. Compare them before merging. A Git conflict has not been confirmed.`;
      return row.summary ? `${warning}\n\n${row.summary}` : warning;
    };
    return {
      runId: run.run_id,
      state: run.state,
      revision: run.revision,
      lastSeq: run.last_seq,
      cancelRequested: run.ending === 'cancel' || run.ending === 'revoke',
      reason: parse(run.reason),
      spend: this.spend(run),
      ...this.counts(run),
      assignments: this.assignments(run.run_id).map((row) => ({
        id: row.id,
        title: requests.get(row.id)?.title ?? row.id,
        state: row.state,
        attempts: row.attempts,
        dependsOn: requests.get(row.id)?.dependsOn ?? [],
        // One that was stopped says so at once, also while its agent still saves the work.
        reason: isTerminalAssignmentState(row.state)
          ? parse(row.reason)
          : (this.endReason(run.run_id, row.id) ?? parse(row.reason)),
        summary: summary(row),
        artifacts: this.artifacts(run.run_id, row.id),
        effects: this.sql.all<RunSnapshot['assignments'][number]['effects'][number]>(
          `SELECT kind, target, state, receipt FROM swarm_effect
           WHERE run_id = ? AND assignment_id = ? AND state <> 'started' ORDER BY at, effect_key`,
          run.run_id,
          row.id,
        ),
        checkpoint: parse(row.checkpoint),
        actualMicros:
          this.sql.all<{ total: number | null }>(
            'SELECT SUM(actual) AS total FROM swarm_call WHERE run_id = ? AND assignment_id = ?',
            run.run_id,
            row.id,
          )[0]?.total ?? 0,
        ...(review && this.progress(run, row)),
        ...this.checksOf(run.run_id, row),
        ...this.previewOf(run.run_id, row.id),
        updatedAt: row.updated_at,
      })),
      ...(kept && { reviewStartsAt: kept.startsAt, reviewReserveMicros: kept.reserveMicros }),
      ...(overlaps && { overlaps: overlaps.files }),
      ...(this.countsWorkspace(run) && { usage: this.usage(run.run_id) }),
      createdAt: run.created_at,
      updatedAt: run.updated_at,
      deadlineAt: run.deadline_at,
      expiresAt: run.expires_at,
      authorityUntil: run.authority_until,
    };
  }

  private checksOf(runId: string, { id, state }: AssignmentRow): { checks?: 'waiting' | 'fixing' } {
    const phase = isTerminalAssignmentState(state) ? null : this.following(runId, id);
    return phase === 'waiting' || phase === 'fixing' ? { checks: phase } : {};
  }

  private previewOf(runId: string, assignmentId: string): { preview?: PreviewView } {
    const preview = this.preview(runId, assignmentId);
    return preview ? { preview } : {};
  }

  private countsWorkspace(run: RunRow): boolean {
    return workspaceSliceMicros(this.request(run).budget.priceVersion) !== null;
  }

  /** What each attempt used, from the ledger. */
  private usage(runId: string): AttemptUsage[] {
    const rows = this.sql.all<{
      attempt_id: string;
      assignment_id: string;
      kind: 'model' | 'tool' | 'compute';
      calls: number;
      actual: number;
      open: number;
      input: number | null;
      cached: number | null;
      output: number | null;
      used: number | null;
      platform: number | null;
      complete: number | null;
    }>(
      `SELECT attempt_id, assignment_id, kind, SUM(state <> 'released') AS calls, SUM(actual) AS actual,
         SUM(CASE WHEN state IN ('held', 'unknown') THEN reserved ELSE 0 END) AS open,
         SUM(json_extract(usage, '$.inputUnits')) AS input, SUM(json_extract(usage, '$.cachedInputUnits')) AS cached,
         SUM(json_extract(usage, '$.outputUnits')) AS output,
         MAX(json_extract(usage, '$.usedMs')) AS used, MAX(json_extract(usage, '$.platformMs')) AS platform,
         MIN(json_extract(usage, '$.complete')) AS complete
       FROM swarm_call WHERE run_id = ? GROUP BY attempt_id, assignment_id, kind ORDER BY MIN(rowid)`,
      runId,
    );
    const byAttempt = new Map<string, AttemptUsage>();
    for (const row of rows) {
      const usage: AttemptUsage = byAttempt.get(row.attempt_id) ?? {
        assignmentId: row.assignment_id,
        attemptId: row.attempt_id,
        model: { calls: 0, inputUnits: 0, cachedInputUnits: 0, outputUnits: 0, actualMicros: 0 },
        workspace: { usedMs: 0, platformMs: 0, actualMicros: 0, isComplete: true },
        toolMicros: 0,
        openMicros: 0,
      };
      byAttempt.set(row.attempt_id, usage);
      usage.openMicros += row.open;
      if (row.kind === 'tool') usage.toolMicros = row.actual;
      else if (row.kind === 'model') {
        usage.model = {
          calls: row.calls,
          inputUnits: row.input ?? 0,
          cachedInputUnits: row.cached ?? 0,
          outputUnits: row.output ?? 0,
          actualMicros: row.actual,
        };
      } else {
        usage.workspace = {
          usedMs: row.used ?? 0,
          platformMs: row.platform ?? 0,
          actualMicros: row.actual,
          isComplete: row.complete !== 0,
        };
      }
    }
    return [...byAttempt.values()];
  }

  private progress(
    run: RunRow,
    { id, state }: AssignmentRow,
  ): Pick<AssignmentView, 'unknownMicros' | 'delivering' | 'retryAt'> {
    const isOver = isTerminalAssignmentState(state);
    const retryAt = this.liveAttempt(run.run_id, id)?.wait_until;
    return {
      unknownMicros: this.spend(run, id).unknownMicros,
      ...(!isOver && this.isDelivering(run.run_id, id) && { delivering: true }),
      ...(!isOver && retryAt && { retryAt }),
    };
  }
}

// Paths reach the closing review, the owner's summary and potentially another draft. No raw diff
// content, credentials, control characters or markup may ride along in those notifications.
function shareablePath(path: string) {
  return (
    path.length > 0 &&
    path.length <= 240 &&
    !path.includes('](') &&
    /^[\p{L}\p{N}_./ +@()[\]-]+$/u.test(path) &&
    withoutJoinedSecrets(path) === path
  );
}

const GO_ON = 'What was saved is kept. To go on, continue it in a new run with a higher';
const tokensReached = (max: number) =>
  `The limit of ${max} tokens for this run does not cover another model call. ${GO_ON} maxTokens.`;
const toolCallsReached = (max: number) =>
  `The limit of ${max} tool calls for this run is used up. ${GO_ON} maxToolCalls.`;

function messageId(runId: string, commandId: string): string {
  return `${runId}:${commandId}`;
}

/** One word among those of all runs. Request ids are unique only within a run, and hold no slash. */
function wordKey(runId: string, word: Pick<OwnerWord, 'kind' | 'id'>): string {
  return word.kind === 'message' ? word.id : `${runId}/${word.id}`;
}

function permits(access: RunAccess, run: RunRow): boolean {
  if (access.as === 'owner') return access.owner === run.owner;
  const { owner, clientId, grantId } = access.principal;
  return owner === run.owner && clientId === run.client_id && grantId === run.grant_id;
}
