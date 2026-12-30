import type {
  ArtifactRef,
  AssignmentRequest,
  AssignmentState,
  Capability,
  Checkpoint,
  MessageDraft,
  Overlap,
  PreviewCommand,
  PreviewEntry,
  PurgeEvidence,
  RunAccess,
  RunCommand,
  RunInput,
  RunMessages,
  RunOutput,
  RunPrincipal,
  RunRequest,
  RunSnapshot,
  SwarmEvent,
} from './contracts.js';
import type { Result, SwarmError } from './errors.js';
import type { LiveOutput, OutputCursor } from './live-output.js';
import type { Micros } from './money.js';
import type { ReadBatch, ReadRange } from './read-ranges.js';
import type { TranscriptRead } from './transcript.js';

/** The gateway's view of a runtime. Every call is safe to repeat. */
export interface SwarmRuntime {
  /** Returns only after the run is stored. The same run id with another body is a conflict. */
  submit(request: RunRequest): Promise<Result<{ run: RunSnapshot; created: boolean }>>;
  inspect(access: RunAccess, runId: string): Promise<Result<{ run: RunSnapshot }>>;
  events(
    access: RunAccess,
    runId: string,
    page: { after: number; limit: number },
  ): Promise<Result<{ events: SwarmEvent[]; lastSeq: number }>>;
  command(access: RunAccess, runId: string, command: RunCommand): Promise<Result<{ run: RunSnapshot }>>;
  /** Absent in a runtime that moves no files. Over HTTP every call then answers `capability_denied`. */
  readonly files?: RunFiles;
  /** Absent in a runtime that shows no output. Over HTTP every call then answers `capability_denied`. */
  readonly live?: RunLive;
  /** Absent in a runtime that shows no messages. Over HTTP every call then answers `capability_denied`. */
  readonly mail?: RunMail;
  /** Absent in a runtime that keeps no transcripts. Over HTTP every call then answers `capability_denied`. */
  readonly transcripts?: RunTranscripts;
  /** What this runtime can reach on the public web. Absent in a runtime that cannot say. */
  web?(): Promise<Result<WebAccess>>;
  /** Absent in a runtime that shows no previews. Over HTTP every call then answers `capability_denied`. */
  readonly previews?: RunPreviews;
}

export interface WebAccess {
  /** Absent unless derived input authorization is available. */
  documentReader?: 'text-v1' | undefined;
  /** Pinned image advertised by a runtime offering the opt-in workspace pilot. */
  extendedReads?: true;
  workspaceImage?: string | undefined;
  agentkitMcp?: true | undefined;
  /** Presence of a direct provider credential, never its value. Older runtimes omit this. */
  directModelConfigured?: boolean | undefined;
  /** This deployment understands gateway-bound personal model credentials. */
  personalModels?: boolean | undefined;
  /** The name of the configured search provider; null when searching and reading pages are off. */
  search: string | null;
  /** Supports acting on current GitHub reviews. Absent on a runtime from before that grant. */
  reviewFeedback?: true | undefined;
}

/** The person's side of the preview that an agent started. */
export interface RunPreviews {
  /**
   * Refused like {@link SwarmRuntime.inspect}, with `state_conflict` when the assignment has no preview that
   * is ready, and with `limit_reached` when one preview was opened too often. `entry` is set only for `open`.
   * The address and the grant are secrets.
   */
  act(
    access: RunAccess,
    runId: string,
    assignmentId: string,
    command: PreviewCommand,
  ): Promise<Result<{ entry: PreviewEntry | null }>>;
}

/** What can be watched while a run works. */
export interface RunLive {
  /**
   * What the commands in the workspace of an assignment printed since `cursor`, or the latest of it without one.
   * It only reads: nothing is stored, started, paid for or delayed. Refused like {@link SwarmRuntime.inspect}, with
   * `not_found` for an unknown assignment, and with the retryable `limit_reached` when a run is read too often. The
   * text is untrusted: show it only to the owner, only as text, and keep it nowhere.
   */
  output(
    access: RunAccess,
    runId: string,
    assignmentId: string,
    cursor: OutputCursor | null,
  ): Promise<Result<RunOutput>>;
}

/** What the agents of a run told each other. */
export interface RunMail {
  /**
   * The messages that an assignment sent or was sent, after `after` (a `seq`, 0 for the start). It only reads.
   * Refused like {@link SwarmRuntime.inspect}, with `not_found` for an unknown assignment. The text is
   * untrusted: show it only to the owner, only as text, and keep it nowhere.
   */
  messages(access: RunAccess, runId: string, assignmentId: string, after: number): Promise<Result<RunMessages>>;
}

/** What the agents of a run said and did. */
export interface RunTranscripts {
  /**
   * The entries after `after` (a `seq`, 0 for the start). Refused like {@link SwarmRuntime.inspect}, and for
   * any client but the owner. Reading tells the agents that somebody watches. Every text is untrusted: show it
   * only to the owner, only as text or safely rendered markup, and keep it nowhere.
   */
  read(access: RunAccess, runId: string, after: number): Promise<Result<TranscriptRead>>;
}

/** The files of a run, in both directions, and the end of everything the runtime keeps for it. */
export interface RunFiles {
  /**
   * Keep an input for a run that is not submitted yet. Check its size and digest, and accept the same
   * input again. Drop inputs whose run is never submitted within an hour. `principal` must own the run
   * that later names them.
   */
  putInput(principal: RunPrincipal, runId: string, input: RunInput, content: Uint8Array): Promise<Result<object>>;
  /** The bytes behind a reference in the run's snapshot. `not_found` once they are gone. */
  readFile(access: RunAccess, runId: string, artifactId: string): Promise<Result<{ content: Uint8Array }>>;
  /**
   * Delete every copy of the run's content: workspace, snapshots, files, conversation, events. Report
   * what was looked for and found gone, never what was only asked for. The id and the settled cost may
   * stay. Refuse with `state_conflict` while the run can still work. A run that is not here, and unused
   * inputs, count as `absent` or are deleted, so a repeated call is safe.
   */
  purge(access: RunAccess, runId: string): Promise<Result<{ evidence: PurgeEvidence }>>;
}

/** Synchronous transactional SQL: a Durable Object's SQLite storage or node:sqlite. */
export interface SyncSql {
  all<T>(sql: string, ...params: (string | number | null)[]): T[];
  /** Rolls back when `fn` throws. Never nested. */
  transaction<T>(fn: () => T): T;
}

/** Identifies one attempt as a writer. */
export interface AttemptRef {
  attemptId: string;
  /** Grows with every attempt of a run, so adapters can refuse writes from a replaced one. */
  fence: number;
}

/** What the owner told the agent of an assignment. The id stays the same however often it is sent. */
export type OwnerWord =
  | { id: string; kind: 'message'; text: string }
  /** The answer to an approval request; the id is that of the request. */
  | { id: string; kind: 'decision'; action: string; decision: 'approved' | 'denied' };

/** What became of an assignment, for another one that may read it. */
export interface WorkResult {
  assignmentId: string;
  title: string;
  state: AssignmentState;
  /** Why it did not succeed. */
  reason: string | null;
  summary: string | null;
  /** The change it saved last, and its reports. */
  files: readonly ArtifactRef[];
  /** Its pull requests. */
  links: readonly string[];
}

/** A message between linked assignments. An agent wrote the text, so it is data and grants nothing. */
export interface PeerMessage {
  id: string;
  /** Grows with every message of a run. */
  seq: number;
  /** The assignment that sent it, as the run knows it. */
  from: string;
  fromTitle: string;
  /** Null when it went to all linked assignments. */
  to: string | null;
  kind: MessageDraft['kind'];
  text: string;
  /** `text` is only its beginning. */
  isShort: boolean;
  files: readonly string[];
  corrects: string | null;
  /** Of a decision, as is its version. */
  topic: string | null;
  version: number | null;
  /** A later version of this decision exists. */
  isReplaced: boolean;
  /** The question that this answers. A finding has one too when it was a reply that came too late. */
  answers?: string;
  /** Until when this question can be answered. */
  answerBy?: number;
}

/** `current` is the decision or the reply that stands, when it is the reason for the refusal. */
export type SendResult<T = object> =
  | ({ ok: true; version: number | null } & T)
  | { ok: false; error: SwarmError; current?: PeerMessage };

/** What an executor needs to run or continue one attempt. */
export interface AttemptDispatch extends AttemptRef {
  /** Unique per start or wake; use it as the operation id of the underlying agent. */
  dispatchId: string;
  runId: string;
  goal: string;
  profile: RunRequest['profile'];
  capabilities: readonly Capability[];
  /** Only under a price list that counts the workspace: its time has to be bought before it is used. */
  priceVersion?: string;
  model: RunRequest['model'];
  privacy: RunRequest['privacy'];
  maxTurns: number;
  /** The run limits tool calls, so each one is counted before it runs. */
  countsToolCalls?: true;
  /**
   * When the work has to be over: the end of the run, or the beginning of its review for other work.
   * A heartbeat tells when that changed.
   */
  deadlineAt: number;
  assignment: AssignmentRequest;
  /**
   * Whose run it is, as the gateway signed it. A model that serves one person needs it. Never tell the
   * agent. Absent in what an earlier release stored.
   */
  owner?: string;
  /** For the workspace only: never tell the agent. Null when the repository is read without a credential. */
  installationId: number | null;
  /** The connected tools of the run; present only with the capability `tools.read`. */
  tools?: RunRequest['tools'];
  toolPolicy?: RunRequest['toolPolicy'];
  agentkitMcp?: true;
  /** What the attempt may read of the owner's files. It asks the coordinator before each reading. */
  inputs: readonly RunInput[];
  /**
   * What other assignments achieved: those this one waited for, or all of them for the closing review.
   * Written by agents, so it is data. Its files are read one by one, and the run decides each time.
   */
  results?: readonly WorkResult[];
  /** For the closing review: files that several results change. */
  overlaps?: readonly Overlap[];
  /**
   * The linked assignments that still read messages. Empty when all have ended but wrote something. Absent
   * when there is nobody to write to and nothing to read.
   */
  linked?: readonly { id: string; title: string }[];
  /** The last acknowledged checkpoint, if any. */
  checkpoint: Checkpoint | null;
  /**
   * Null on the first start; otherwise why the attempt was woken. `unanswered` when no reply came in
   * time or none can come any more.
   */
  wake: 'approved' | 'denied' | 'budget' | 'resumed' | 'timer' | 'reply' | 'unanswered' | null;
  /**
   * Everything the owner has told this assignment so far, oldest first. Each start and wake carries
   * all of it, so nothing is lost with an attempt or a pause. Tell the agent what is not yet in its
   * transcript. A replaced attempt may already have acted on an earlier approval.
   */
  fromOwner: readonly OwnerWord[];
}

/**
 * Runs attempts. A call is repeated until it resolves, so each must be idempotent and return once
 * the work is accepted, not once it is done. An executor holds no authority of its own: it asks the
 * coordinator before every paid call and external effect.
 */
export interface AttemptExecutor {
  dispatch(attempt: AttemptDispatch): Promise<void>;
  /**
   * Ask the attempt to stop at its next safe point, then park for `stop`. It follows the dispatch it
   * ends, so an attempt woken and paused at once still gets that dispatch first.
   */
  stop(attempt: AttemptRef): Promise<void>;
  /**
   * Destroy the attempt's compute. Resolves once nothing of it can run any more. This is final for
   * the attempt id: a dispatch still in flight or arriving later must be refused, not start it again.
   */
  terminate(attempt: AttemptRef): Promise<void>;
  /**
   * Pass on what the owner said while the attempt runs: a message, or a decision it did not wait for.
   * Reject when this attempt is not here, so the word is delivered again. Ignore an id the attempt
   * already has, from an earlier call or from the dispatch. A replacement can get the same id again.
   * Resolving means only that the attempt has the word: report it with `heard` once the agent read it,
   * and do not report success before that. Unreported words are announced to the owner as undelivered.
   */
  steer(attempt: AttemptRef, word: OwnerWord): Promise<void>;
}

/**
 * Isolated coding workspaces. The adapter owns network policy and credentials. A refusal rejects with
 * an error whose `error` is a `SwarmError`. Only `sandbox_unavailable` leaves open whether the
 * operation took effect; after any other code nothing of it runs any more.
 */
export interface SandboxProvider {
  /**
   * Attach to the workspace, or make it from the checkpoint. With `attachOnly` it is never made: one
   * that does not run is refused as `sandbox_unavailable`.
   */
  open(spec: SandboxSpec, checkpoint: Checkpoint | null, options?: { attachOnly?: boolean }): Promise<Sandbox>;
  /**
   * Remove every resource kept under this key. Safe to repeat, and when nothing exists. Rejects while
   * something may be left.
   */
  destroy(key: string): Promise<void>;
}
export interface SandboxSpec {
  readRanges?: true;
  /** Only present for an explicitly priced and image-pinned workspace. */
  priceVersion?: string;
  deadlineAt?: number;
  /** One per attempt, so destroying a replaced attempt's workspace cannot touch its successor's. */
  key: string;
  target: AssignmentRequest['target'];
  /** The approved GitHub App installation that reads the target. Null: read it without a credential. */
  installationId: number | null;
  capabilities: readonly Capability[];
}
export interface SandboxCommand {
  /** Runtime-only. Suppress live content and withhold repository access during automatic checks. */
  verification?: { packages: boolean; cacheScope?: string; npmPins?: Record<string, string> };
  argv: readonly string[];
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}
export interface SandboxCommandResult {
  exitCode: number;
  output: string;
  truncated: boolean;
  timedOut: boolean;
}
/** A job id belongs to one attempted assignment, never to a VM supplied by a caller. */
export interface WorkspaceJob {
  id: string;
  deadlineAt: number;
  state: 'running' | 'completed' | 'cancelled' | 'interrupted' | 'timed_out';
  exitCode: number | null;
  truncated: boolean;
}
export interface WorkspaceJobs {
  start(id: string, command: Omit<SandboxCommand, 'signal'>): Promise<WorkspaceJob>;
  status(id: string): Promise<WorkspaceJob>;
  logs(id: string, cursor?: OutputCursor | null): Promise<LiveOutput>;
  cancel(id: string): Promise<WorkspaceJob>;
}
export interface Sandbox {
  /** Available on a metered workspace only, when the service confirms this version. */
  readonly jobs?: WorkspaceJobs;
  /**
   * How the workspace came to be: still running, stopped and back with all its work, from a snapshot,
   * from base plus patch, or new. Only the first two prove that no work is missing.
   */
  readonly origin: 'attached' | 'parked' | 'snapshot' | 'patch' | 'fresh';
  readonly imageDigest: string | null;
  /** The adapter isolates automatic commands from repository access and live output. */
  readonly verificationV1?: true;
  /** Rejects with `cancelled` once an aborted command has ended, or when it was never started. */
  exec(command: SandboxCommand): Promise<SandboxCommandResult>;
  /** One immutable view. A restart or a mutation invalidates the optional continuation revision. */
  readRanges?(items: readonly ReadRange[], revision?: string): Promise<ReadBatch>;
  readFile(path: string): Promise<Uint8Array>;
  writeFile(path: string, content: Uint8Array): Promise<void>;
  /** The full change against the pinned base, new and binary files included. */
  diff(): Promise<Uint8Array>;
  /** A native snapshot id, or null when snapshots are off or would be unsafe. */
  snapshot(): Promise<string | null>;
  /** Save the work and stop the compute. The next opening brings it back as `parked`. */
  stop(): Promise<void>;
}

/** Stores run outputs. A read checks the content against its reference. */
export interface ArtifactStore {
  put(
    scope: { runId: string; assignmentId: string },
    artifact: { kind: ArtifactRef['kind']; mediaType: string; content: Uint8Array },
  ): Promise<ArtifactRef>;
  get(scope: { runId: string }, ref: ArtifactRef): Promise<Uint8Array | null>;
  /** Delete everything stored for the run. Resolves once it is gone. */
  deleteRun(runId: string): Promise<unknown>;
}

/** Where a run's money is held outside the runtime. Self-hosting uses one that never charges. */
export interface SwarmBilling {
  /**
   * Hold the cap before the run starts. The run id is the idempotency key. With `capMicros: null` the
   * run has no cap: no amount is held, and settling charges all of the actual cost.
   */
  hold(input: {
    runId: string;
    owner: string;
    capMicros: Micros | null;
    priceVersion: string;
  }): Promise<Result<{ hold: BudgetHold }>>;
  /**
   * Charge the actual cost, but never more than the held cap, and return the rest. A run can cost
   * more than its cap when a provider charges above the reservation: the operator bears that excess,
   * and the run still settles. `unknownMicros` stays held until reconciled, within the same cap.
   */
  settle(input: { runId: string; actualMicros: Micros; unknownMicros: Micros }): Promise<Result<{ hold: BudgetHold }>>;
  lookup(runId: string): Promise<BudgetHold | null>;
}
export interface BudgetHold {
  runId: string;
  state: 'held' | 'reconciling' | 'settled';
  /** Null for a run without a cap. */
  capMicros: Micros | null;
  chargedMicros: Micros;
  returnedMicros: Micros;
}
