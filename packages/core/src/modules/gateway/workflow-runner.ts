import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/verifier.js';
import { runEvent } from '../../events/outbox.js';
import { logFailure } from '../../observability/log-line.js';
import { argsDigest } from '../../policy/approvals.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import { STOPPED_BY_OWNER } from '../../policy/owner-stop.js';
import { type BatchExtension, batchChanges } from '../../store/sql.js';
import { hasLostLease } from '../../tasks/job-runner.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { approvalPageUrl } from './approval-continuation.js';
import { comeBackToRun, NOT_BEGUN, runInTheBackground, runKey, runOfKey } from './background-runs.js';
import { inheritChain, openChain } from './call-chain.js';
import type { GatewayContext } from './context.js';
import { invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import { refuseStopped } from './owner-stop.js';
import { checkSetup, leastCalls, setupRequired, workflowTargets } from './run-setup.js';
import { validateArguments } from './schema-validate.js';
import {
  BACKGROUND_TIMES,
  MAX_RESUME_STATE_BYTES,
  REQUEST_TIMES,
  STEP_RETRY_BACKOFF_MS,
  timeWithin,
  WORKFLOW_RESUME_TTL_MS,
} from './workflow-limits.js';
import {
  allSteps,
  type Condition,
  entrySteps,
  evaluateCondition,
  type RefScope,
  referencedSteps,
  resolveTemplate,
  type StepOutput,
  stepReferences,
  type WorkflowStep,
} from './workflow-model.js';
import {
  abandonBlockedRun,
  checkpointStatement,
  claimBlockedRun,
  claimRun,
  dropUnstartedRun,
  finishRun,
  getRun,
  getRunToCarryOn,
  getWorkflow,
  getWorkflowByName,
  type RunEnding,
  type RunHolder,
  type RunStep,
  type RunToCarryOn,
  recordStepStatement,
  releaseRun,
  reopenBlockedRun,
  type StepStatus,
  type StoredWorkflow,
  startRun,
} from './workflow-store.js';

/**
 * Executing saved workflows (ADR 0030). Every step is one call through {@link invokeTool}, the
 * governed path a direct `mcp_call_tool` takes: the per-owner call limit, the discover filter, the
 * optional fingerprint pin, `invoke` policy, argument validation against the catalogued schema,
 * approvals and audit all apply to each step as they are when the step starts, so a policy,
 * profile exclusion, quarantine or disabled connection that lands mid-run denies the next step it
 * covers and stops the run. Before each entry the caller's own authority is checked again as far as
 * the gateway holds revocable state for it (see {@link authorityLapsed}). Nothing here bypasses or
 * repeats those checks.
 *
 * Steps run in order; the steps of a parallel group run at the same time (at most
 * `MAX_PARALLEL_STEPS`, checked when the workflow was saved). A step whose condition is false is
 * `skipped`. The first step that is denied, fails or times out stops the run as `failed`; a step
 * that needs approval stops it as `blocked` with the approval id (the later steps marked `independent`
 * that read no unfinished step still run first, ADR 0053), and the caller resumes the run with
 * that run id and approval id once a person approved, continuing from the blocked step with the
 * stored outputs. The steps of a group always all settle before the run goes on or stops, so no
 * step keeps running unseen; a blocked member of a group that failed is reported with its approval,
 * which then expires unused. Each step has a timeout and the run a deadline (both abort the upstream
 * request through the call's signal). Only a step whose catalogued tool risk is `read` is ever retried, and
 * only after a retryable failure; any other step is never repeated by the gateway, and a write whose
 * outcome is unknown stops the run with `outcomeUnknown` so the caller checks its effect first.
 */

const RESUME_PURPOSE = 'gateway.workflow_resume';

/** What a run keeps, sealed: enough to go on from the blocked step, or from its last checkpoint. */
interface ResumeState {
  v: 1;
  runId: string;
  inputs: Record<string, unknown>;
  /** Outputs of completed steps that some step references. */
  outputs: Record<string, StepOutput>;
  /** Final statuses of the steps that ran (blocked ones included). */
  statuses: Record<string, StepStatus>;
  /** Blocked step id to the approval it waits on. */
  blocked: Record<string, string>;
  /** In a checkpoint: the entry that waits for an approval while later independent steps run. */
  held?: number;
  /** The organization's sign-in the run belongs to; none for one of the person's own. */
  link?: string;
  /** In a checkpoint: the step that stopped the run, whose end is still to be stored. */
  stop?: RunStop;
}

interface RunStop {
  errorCode: string;
  step: string | null;
  outcomeUnknown: boolean;
}

/** One run's working state. */
interface RunState {
  inputs: Record<string, unknown>;
  outputs: Record<string, StepOutput>;
  statuses: Record<string, StepStatus>;
  blocked: Record<string, string>;
  held?: number;
  stop?: RunStop;
  link?: string;
}

/** What {@link RunState.link} of a run by this principal is. */
const linkOf = ({ kind, grantId }: Principal): { link?: string } =>
  kind === 'enterprise' && grantId !== undefined ? { link: grantId } : {};

/** The background attempt that carries a run on; a run without one ends with its request. */
export interface RunAttempt {
  /** What it holds the run as: only the latest attempt of the run's latest job can store anything about it. */
  holder: { jobId: string; attempt: number };
  /** Every call of this attempt has to end by then. */
  until: number;
  /** Whether it has room for this many calls, the longest of them `ms`; without it the next attempt goes on. */
  takes(calls: number, ms: number): boolean;
  report(progress: { progress: number; total: number }): void;
}

/** Another attempt holds the run, or it ended: this one stops without a word. */
class RunTaken extends Error {
  constructor() {
    super('another attempt holds the run');
    this.name = 'RunTaken';
  }
}

/** What the caller sees of one step. */
interface StepReport {
  id: string;
  status: StepStatus;
  errorCode?: string;
  outcomeUnknown?: true;
  approvalId?: string;
  attempts?: number;
  durationMs?: number;
}

interface StepResult {
  status: StepStatus;
  errorCode: string | null;
  outcomeUnknown: boolean;
  output?: StepOutput;
  approvalId?: string;
  row: RunStep | null;
}

/** The deadline of one run (or one resume) and the signal its expiry aborts. */
interface Deadline {
  at: number;
  signal: AbortSignal;
  dispose: () => void;
}

function startDeadline(ms: number): Deadline {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { at: Date.now() + ms, signal: controller.signal, dispose: () => clearTimeout(timer) };
}

/**
 * The request a step's call sees: the caller's request with the step's own signal (caller
 * cancellation, run deadline and step timeout together), no request state, input responses,
 * progress token or protocol envelope of the outer `mcp_run_workflow` call (so a step never reuses
 * the outer call's continuation and an approval is always answered as `approval_required`), and
 * notifications dropped.
 */
export function stepRequest(request: ServerContext, signal: AbortSignal): ServerContext {
  const overrides: Record<PropertyKey, unknown> = {
    signal,
    requestState: () => undefined,
    inputResponses: undefined,
    envelope: undefined,
    _meta: undefined,
    notify: async () => undefined,
  };
  const bound = (target: object, prop: PropertyKey) => {
    const value = Reflect.get(target, prop, target);
    return typeof value === 'function' ? value.bind(target) : value;
  };
  const mcpReq = new Proxy(request.mcpReq, {
    get: (target, prop) => (Object.hasOwn(overrides, prop) ? overrides[prop] : bound(target, prop)),
  });
  const stepped = new Proxy(request, { get: (target, prop) => (prop === 'mcpReq' ? mcpReq : bound(target, prop)) });
  // A step of a chain (a batch, a Code Mode run, a function call) stays in that chain (ADR 0046).
  inheritChain(request, stepped);
  return stepped;
}

/** The gateway's `{error: {...}}` envelope of an error result, when its text is one. */
function errorEnvelope(result: CallToolResult): { code?: unknown; outcome?: unknown; retryable?: unknown } | null {
  const text = result.content?.find((item) => item.type === 'text');
  if (text?.type !== 'text' || text.text.length > 16_384) return null;
  try {
    const parsed: unknown = JSON.parse(text.text);
    if (parsed === null || typeof parsed !== 'object') return null;
    const error = (parsed as { error?: unknown }).error;
    return error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Before a background attempt that could not begin (a failed query, say) leaves the run to the next one. */
export const NOT_BEGUN_WAIT_MS = 1_000;

/** How often the end of a run is stored when the database does not answer, and the first wait between. */
const ENDING_TRIES = 3;
const ENDING_RETRY_MS = 250;

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

const stepTime = (step: WorkflowStep, background: boolean): number =>
  timeWithin((background ? BACKGROUND_TIMES : REQUEST_TIMES).step, step.timeoutMs);

/** What a step got to before it settled, for a step whose execution threw. */
interface StepProgress {
  /** Its upstream call was handed to the governed call path, so the upstream may have run it. */
  sent: boolean;
  /** Its catalogued tool risk is `read`. */
  readOnly: boolean;
}

/**
 * Run one step through the governed call path, retrying a read-only step after a retryable failure.
 * A failure is classified by the gateway's own error code only: an upstream tool's own error answer
 * ({@link isUpstreamAnswer}) is `tool_error` whatever its text says, and its text never decides a
 * retry, an unknown outcome or a `denied` status. A retry is also gated on the catalogued tool risk,
 * so the gateway never repeats a write.
 */
async function runStep(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  runId: string,
  step: WorkflowStep,
  position: number,
  state: RunState,
  deadline: Deadline,
  progress: StepProgress,
  background?: RunAttempt,
): Promise<StepResult> {
  const owner = principal.subject;
  const startedAt = Date.now();
  const server = step.server ?? step.connectionId ?? '';
  const row = (fields: Partial<RunStep> & Pick<RunStep, 'status'>): RunStep => ({
    stepId: step.id,
    position,
    server,
    tool: step.tool,
    errorCode: null,
    outcomeUnknown: false,
    attempts: 0,
    durationMs: Date.now() - startedAt,
    fingerprint: null,
    argsDigest: null,
    invocationId: null,
    approvalId: null,
    finishedAt: ctx.now(),
    ...fields,
  });
  const scope: RefScope = { inputs: state.inputs, outputs: state.outputs };
  const pendingApproval = state.blocked[step.id];
  // A fresh step evaluates its condition; a blocked one already passed it when it first ran.
  if (pendingApproval === undefined && step.when !== undefined && !evaluateCondition(step.when as Condition, scope)) {
    return { status: 'skipped', errorCode: null, outcomeUnknown: false, row: row({ status: 'skipped' }) };
  }
  const args = resolveTemplate(step.arguments, scope);
  let digest: string;
  try {
    digest = await argsDigest(args);
  } catch {
    const errorCode = 'invalid_arguments';
    return { status: 'failed', errorCode, outcomeUnknown: false, row: row({ status: 'failed', errorCode }) };
  }
  const connection = step.connectionId
    ? await ctx.connections.get(owner, step.connectionId)
    : await ctx.connections.getByName(owner, step.server ?? '');
  const serverName = step.connectionId ? (connection?.name ?? '') : (step.server ?? '');
  if (!connection || serverName === '') {
    const errorCode = 'server_not_found';
    return {
      status: 'failed',
      errorCode,
      outcomeUnknown: false,
      row: row({ status: 'failed', errorCode, argsDigest: digest }),
    };
  }
  const tool = await ctx.catalog.get(owner, connection.id, step.tool);
  const readOnly = tool?.risk === 'read';
  progress.readOnly = readOnly;
  const fingerprint = tool?.fingerprint ?? null;

  // Resuming: a step still waiting on its approval stays blocked; a denied one is not called.
  let approvalToUse = pendingApproval;
  if (pendingApproval !== undefined) {
    const approval = await ctx.approvals.get(owner, pendingApproval);
    if (approval?.status === 'pending') {
      return {
        status: 'blocked',
        errorCode: null,
        outcomeUnknown: false,
        approvalId: pendingApproval,
        row: row({ status: 'blocked', approvalId: pendingApproval, argsDigest: digest, fingerprint }),
      };
    }
    if (approval?.status === 'denied') {
      const errorCode = 'approval_denied';
      return {
        status: 'denied',
        errorCode,
        outcomeUnknown: false,
        row: row({ status: 'denied', errorCode, approvalId: pendingApproval, argsDigest: digest, fingerprint }),
      };
    }
    // Ended without being used (its time, or a changed credential): nothing was sent, so the step goes on
    // as a new call and asks again only if the policy still does.
    if (approval?.status === 'expired') approvalToUse = undefined;
  }

  const maxAttempts = 1 + (readOnly ? (step.retries ?? 0) : 0);
  const stepMs = stepTime(step, Boolean(background));
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const invocationId = crypto.randomUUID();
    const remaining = Math.max(0, deadline.at - Date.now());
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), Math.min(stepMs, remaining));
    const signal = AbortSignal.any([request.mcpReq.signal, deadline.signal, timeout.signal]);
    let result: CallToolResult;
    progress.sent = true;
    try {
      result = await invokeTool(
        ctx,
        principal,
        {
          server: serverName,
          tool: step.tool,
          arguments: args,
          ...(step.fingerprint === undefined ? {} : { fingerprint: step.fingerprint }),
          ...(attempts === 1 && approvalToUse !== undefined ? { approvalId: approvalToUse } : {}),
        },
        stepRequest(request, signal),
        { invocationId, workflowStep: `${runId}/${step.id}`, ...(background ? { detached: true } : {}) },
      );
    } finally {
      clearTimeout(timer);
    }
    // The approval a resumed step consumed stays on its record, so the history links the decision.
    const facts = {
      attempts,
      invocationId,
      argsDigest: digest,
      fingerprint,
      approvalId: approvalToUse ?? null,
    };
    if (!result.isError) {
      const approvalId = await heldApproval(ctx, owner, result, connection.id, step.tool, digest);
      if (approvalId) {
        return {
          status: 'blocked',
          errorCode: null,
          outcomeUnknown: false,
          approvalId,
          row: row({ status: 'blocked', ...facts, approvalId }),
        };
      }
      const output: StepOutput = {
        isError: false,
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
        ...(result.content === undefined ? {} : { content: result.content }),
      };
      return {
        status: 'completed',
        errorCode: null,
        outcomeUnknown: false,
        output,
        row: row({ status: 'completed', ...facts }),
      };
    }
    // Only a result the gateway wrote carries a gateway code; an upstream's error text decides nothing.
    const error = isUpstreamAnswer(result) ? null : errorEnvelope(result);
    const code = typeof error?.code === 'string' && /^[a-z_]{1,64}$/.test(error.code) ? error.code : 'tool_error';
    // In the background somebody used the approval just before: an earlier attempt, and it sent the call.
    const usedBefore =
      background !== undefined &&
      code === 'approval_invalid' &&
      approvalToUse !== undefined &&
      (await ctx.approvals.get(owner, approvalToUse))?.status === 'consumed';
    const unknown = error?.outcome === 'unknown' || usedBefore;
    const cancelled = request.mcpReq.signal.aborted;
    const timedOut = !cancelled && (timeout.signal.aborted || deadline.signal.aborted);
    // A rate limit is retryable for a caller that waits retryAfter, not for a step's short backoff,
    // which would only spend more of the same budget.
    const retryable = (error?.retryable === true && code !== 'rate_limited') || unknown || timedOut;
    const inTime = !deadline.signal.aborted && (!background || Date.now() + stepMs <= background.until);
    if (readOnly && retryable && !cancelled && inTime && attempts < maxAttempts) {
      await sleep(STEP_RETRY_BACKOFF_MS * attempts, deadline.signal);
      if (!deadline.signal.aborted && !request.mcpReq.signal.aborted) continue;
    }
    // A read may have run too, but repeating it is harmless, so only a non-read leaves the caller a check.
    const outcomeUnknown = unknown && !readOnly;
    const status: StepStatus = timedOut
      ? 'timeout'
      : code === 'policy_denied' || code === STOPPED_BY_OWNER || code === 'approval_denied'
        ? 'denied'
        : 'failed';
    const errorCode = cancelled ? 'cancelled' : timedOut ? 'timeout' : usedBefore ? 'interrupted' : code;
    return { status, errorCode, outcomeUnknown, row: row({ status, errorCode, outcomeUnknown, ...facts }) };
  }
}

/**
 * The redacted result of a step whose execution threw (a storage failure, say) instead of settling
 * with a result. When its call had been handed to the upstream path, a step that is not read-only
 * may have run, so its outcome is unknown.
 */
function threwResult(step: WorkflowStep, position: number, progress: StepProgress, now: number): StepResult {
  const errorCode = 'internal_error';
  const outcomeUnknown = progress.sent && !progress.readOnly;
  return {
    status: 'failed',
    errorCode,
    outcomeUnknown,
    row: {
      stepId: step.id,
      position,
      server: step.server ?? step.connectionId ?? '',
      tool: step.tool,
      status: 'failed',
      errorCode,
      outcomeUnknown,
      attempts: progress.sent ? 1 : 0,
      durationMs: 0,
      fingerprint: null,
      argsDigest: null,
      invocationId: null,
      approvalId: null,
      finishedAt: now,
    },
  };
}

/**
 * Why the caller's authority no longer holds, or null while it does; asked before each entry, since
 * a run can outlive the moment its token was verified. Every principal stops once its token expired
 * (`token_expired`). An `enterprise` principal also stops once its EMA grant is no longer live
 * (`grant_revoked`): revoked, or its link, issuer, client, role policy or organization changed or
 * disabled since it was issued, the test its token verification applies. Other access tokens are
 * verified offline and the gateway holds no revocable state for them, so for those a revocation at
 * the authorization server takes effect at token expiry; the owner's policy, profile, quarantine and
 * connection changes still apply to every step, because each step re-reads them.
 */
export async function authorityLapsed(ctx: GatewayContext, principal: Principal): Promise<string | null> {
  if (principal.expiresAt > 0 && principal.expiresAt * 1000 <= Date.now()) return 'token_expired';
  if (principal.kind !== 'enterprise') return null;
  const ref = principal.enterprise;
  // Fail closed: an enterprise principal without its grant or the runtime to check it stops.
  if (!ref || !ctx.enterprise) return 'grant_revoked';
  return (await ctx.enterprise.store.grantLive(ref.grantId, principal.subject)) ? null : 'grant_revoked';
}

/**
 * The approval a successful-looking result is holding the call for, or null. The shape alone could
 * come from an upstream tool, so only a result the gateway wrote counts, and only when the owner has
 * that approval for exactly this connection, tool and argument digest. Its state does not matter: a
 * person may have decided it, and the gateway sent it, since the result was written.
 */
async function heldApproval(
  ctx: GatewayContext,
  owner: string,
  result: CallToolResult,
  connectionId: string,
  toolName: string,
  digest: string,
): Promise<string | null> {
  if (isUpstreamAnswer(result)) return null;
  const body = result.structuredContent;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { status, approvalId } = body as Record<string, unknown>;
  if (status !== 'approval_required' || typeof approvalId !== 'string') return null;
  const approval = await ctx.approvals.get(owner, approvalId);
  const matches =
    approval !== null &&
    approval.connectionId === connectionId &&
    approval.toolName === toolName &&
    approval.argsDigest === digest;
  return matches ? approvalId : null;
}

/** What a step did could not be stored; `step` is one that may have changed something. */
class NotRecorded extends Error {
  constructor(
    readonly step: string | null,
    cause: unknown,
  ) {
    super('the steps of a run could not be recorded', { cause });
  }
}

interface Outcome {
  ending: RunEnding;
  reports: Map<string, StepReport>;
  state: RunState;
}

/**
 * Execute the entries from `start`: each entry's steps (one, or a parallel group) run together, their
 * redacted rows are recorded, then the first failure (in step order) stops the run as `failed`, else
 * a blocked step stops it as `blocked`, once the later steps that do not wait for it ran. The run
 * deadline is checked before each entry. In the background every entry ends with a checkpoint, and null
 * means that the run was left to its next attempt.
 */
async function execute(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  runId: string,
  workflow: StoredWorkflow,
  state: RunState,
  start: number,
  reports: Map<string, StepReport>,
  deadline: Deadline,
  holder: RunHolder,
  background?: RunAttempt,
): Promise<Outcome | null> {
  const owner = principal.subject;
  const entries = workflow.definition.steps;
  const failed = (errorCode: string, failedStep: string | null, outcomeUnknown = false): Outcome => ({
    ending: failure(errorCode, failedStep, outcomeUnknown),
    reports,
    state,
  });
  let blockedEntry: number | null = state.held ?? null;
  /** The next entry from `from` that has something to do. */
  const nextFrom = (from: number) => {
    for (let index = from; index < entries.length; index++) {
      const { position, pending } = pendingAt(workflow, index, state, blockedEntry);
      if (pending.length > 0) return { index, position, pending };
    }
    return null;
  };
  /** Whether this attempt has room for an entry; it has for its first. */
  const hasRoom = ({ pending }: { pending: { step: WorkflowStep }[] }) => {
    const longest = Math.max(...pending.map(({ step }) => stepTime(step, true)));
    const calls = pending.reduce((sum, { step }) => sum + 1 + (step.retries ?? 0), 0);
    return background?.takes(calls, Math.min(longest, deadline.at - Date.now())) ?? true;
  };
  let entry = nextFrom(start);
  if (entry) hasRoom(entry);
  while (entry) {
    const { index, position, pending } = entry;
    if (request.mcpReq.signal.aborted) return failed('cancelled', pending[0]?.step.id ?? null);
    if (deadline.signal.aborted || Date.now() >= deadline.at) return failed('timeout', pending[0]?.step.id ?? null);
    const askAuthority = () => authorityLapsed(ctx, principal);
    let lapsed: string | null;
    try {
      lapsed = await askAuthority().catch(askAuthority);
    } catch (error) {
      if (!background) throw error;
      // Nothing of the entry was sent, so the next attempt starts with it.
      logFailure('gateway.workflow', 'authority_not_checked', error);
      await releaseRun(ctx.db, owner, runId, holder);
      await sleep(NOT_BEGUN_WAIT_MS, request.mcpReq.signal);
      return null;
    }
    if (lapsed) return failed(lapsed, pending[0]?.step.id ?? null);
    background?.report({ progress: position, total: allSteps(workflow.definition).length });
    // Every member settles before the run goes on or stops, so no step of a group keeps running
    // unseen after a sibling failed or threw.
    const progress = pending.map((): StepProgress => ({ sent: false, readOnly: false }));
    const settled = await Promise.allSettled(
      pending.map(({ step, at }, offset) =>
        runStep(
          ctx,
          principal,
          request,
          runId,
          step,
          at,
          state,
          deadline,
          progress[offset] as StepProgress,
          background,
        ),
      ),
    );
    const results = settled.map((outcome, offset): StepResult => {
      if (outcome.status === 'fulfilled') return outcome.value;
      const { step, at } = pending[offset] as { step: WorkflowStep; at: number };
      logFailure('gateway.workflow', 'step_failed', outcome.reason);
      return threwResult(step, at, progress[offset] as StepProgress, ctx.now());
    });
    for (const [offset, result] of results.entries()) {
      const step = (pending[offset] as { step: WorkflowStep }).step;
      state.statuses[step.id] = result.status;
      delete state.blocked[step.id];
      if (result.output) state.outputs[step.id] = result.output;
      if (result.status === 'blocked' && result.approvalId) state.blocked[step.id] = result.approvalId;
      reports.set(step.id, {
        id: step.id,
        status: result.status,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
        ...(result.approvalId ? { approvalId: result.approvalId } : {}),
        ...(result.row ? { attempts: result.row.attempts, durationMs: result.row.durationMs } : {}),
      });
    }
    const stops = (result: StepResult) => ['failed', 'denied', 'timeout'].includes(result.status);
    // A step that may have run without a result is the one the caller must check, so it names the
    // stop when there is one; otherwise the first failure in step order does.
    const unknownAt = results.findIndex((result) => stops(result) && result.outcomeUnknown);
    const stopped = unknownAt >= 0 ? unknownAt : results.findIndex(stops);
    if (blockedEntry === null && stopped < 0 && results.some((result) => result.status === 'blocked')) {
      blockedEntry = index;
      if (background) state.held = index;
    }
    const stop: RunStop | null =
      stopped < 0
        ? null
        : {
            errorCode: results[stopped]?.errorCode ?? results[stopped]?.status ?? 'internal_error',
            step: pending[stopped]?.step.id ?? null,
            outcomeUnknown: results.some((other) => other.outcomeUnknown),
          };
    if (stop && background) state.stop = stop;
    const next = stop ? null : nextFrom(index + 1);
    const pausing = next !== null && !hasRoom(next);
    const at = ctx.now();
    let sealed: string | null = null;
    const record = async () => {
      const rows = results.flatMap(({ row }) => (row ? [recordStepStatement(ctx.db, owner, runId, holder, row)] : []));
      if (background) {
        const checkpoint = { nextEntry: index + 1, state: sealed, leave: pausing && sealed !== null };
        rows.push(checkpointStatement(ctx.db, owner, runId, holder, checkpoint, at));
      }
      return rows.length > 0 ? ctx.db.batch(rows) : [];
    };
    try {
      if (background) sealed = await sealState(ctx, owner, runId, workflow, state, { all: true });
      // Once more when the database did not answer: it changes nothing twice, and what was sent is known here only.
      const written = await record().catch(record);
      if (background && batchChanges(written.at(-1)) === 0) throw new RunTaken();
    } catch (error) {
      if (error instanceof RunTaken) throw error;
      const sent = progress.findIndex((step) => step.sent && !step.readOnly);
      throw new NotRecorded(pending[sent]?.step.id ?? null, error);
    }
    if (stop) return failed(stop.errorCode, stop.step, stop.outcomeUnknown);
    if (pausing) return sealed === null ? failed('resume_state_too_large', next.pending[0]?.step.id ?? null) : null;
    entry = next;
  }
  if (blockedEntry !== null) {
    delete state.held;
    const sealed = await sealState(ctx, owner, runId, workflow, state);
    if (sealed === null) return failed('resume_state_too_large', Object.keys(state.blocked)[0] ?? null);
    return {
      ending: {
        status: 'blocked',
        errorCode: null,
        failedStep: null,
        outcomeUnknown: false,
        blockedEntry,
        resumeState: sealed,
        resumeExpiresAt: ctx.now() + WORKFLOW_RESUME_TTL_MS,
      },
      reports,
      state,
    };
  }
  return {
    ending: {
      status: 'completed',
      errorCode: null,
      failedStep: null,
      outcomeUnknown: false,
      blockedEntry: null,
      resumeState: null,
      resumeExpiresAt: null,
    },
    reports,
    state,
  };
}

/**
 * The steps of an entry (its first at `position`) that still run. One that finished (a resumed group's
 * completed member) does not run again. Past the entry that waits for an approval only a step that said it
 * need not wait runs, and only with its inputs ready.
 */
function pendingSteps(steps: WorkflowStep[], position: number, state: RunState, held: number | null) {
  const finished = (id: string) => state.statuses[id] !== undefined && state.statuses[id] !== 'blocked';
  return steps
    .map((step, offset) => ({ step, at: position + offset }))
    .filter(({ step }) => !finished(step.id))
    .filter(({ step }) => held === null || (step.independent === true && [...stepReferences(step)].every(finished)));
}

/** The entry `index` of a run: where its first step stands among all, and what of it still runs. */
function pendingAt(workflow: StoredWorkflow, index: number, state: RunState, held: number | null) {
  const entries = workflow.definition.steps;
  const position = entries.slice(0, index).reduce((count, before) => count + entrySteps(before).length, 0);
  const entry = entries[index];
  return { position, pending: entry ? pendingSteps(entrySteps(entry), position, state, held) : [] };
}

/**
 * Seal what the rest of a run needs (only outputs some step references), or null when over the byte cap.
 * With `all`, the other outputs too while they fit: the caller is still to get them.
 */
async function sealState(
  ctx: GatewayContext,
  owner: string,
  runId: string,
  workflow: StoredWorkflow,
  state: RunState,
  { all = false } = {},
): Promise<string | null> {
  const needed = referencedSteps(workflow.definition);
  const outputs = Object.fromEntries(Object.entries(state.outputs).filter(([id]) => needed.has(id)));
  const blob: ResumeState = {
    v: 1,
    runId,
    inputs: state.inputs,
    outputs,
    statuses: state.statuses,
    blocked: state.blocked,
    ...(state.held === undefined ? {} : { held: state.held }),
    ...(state.stop === undefined ? {} : { stop: state.stop }),
    ...(state.link === undefined ? {} : { link: state.link }),
  };
  const bytes = (value: unknown) => new TextEncoder().encode(canonicalJson(value)).byteLength;
  let left: number;
  try {
    left = MAX_RESUME_STATE_BYTES - bytes(blob);
    if (left < 0) return null;
    for (const [id, output] of all ? Object.entries(state.outputs) : []) {
      if (needed.has(id)) continue;
      const more = bytes({ [id]: output });
      if (more > left) continue;
      left -= more;
      outputs[id] = output;
    }
  } catch {
    return null;
  }
  const sealed = await ctx.vault.sealData(blob, stateBinding(owner, runId), RESUME_PURPOSE);
  return JSON.stringify(sealed);
}

const stateBinding = (owner: string, runId: string) => ({ owner, connectionId: `workflow-run:${runId}` });

async function openState(ctx: GatewayContext, owner: string, runId: string, sealed: string): Promise<RunState | null> {
  try {
    const opened = (await ctx.vault.openData(
      JSON.parse(sealed) as EncryptedCredential,
      stateBinding(owner, runId),
      RESUME_PURPOSE,
    )) as Partial<ResumeState> | null;
    const isRecord = (value: unknown): value is Record<string, never> =>
      value !== null && typeof value === 'object' && !Array.isArray(value);
    if (
      opened?.v !== 1 ||
      opened.runId !== runId ||
      !isRecord(opened.inputs) ||
      !isRecord(opened.outputs) ||
      !isRecord(opened.statuses) ||
      !isRecord(opened.blocked)
    ) {
      return null;
    }
    return {
      inputs: opened.inputs,
      outputs: opened.outputs,
      statuses: opened.statuses,
      blocked: opened.blocked,
      ...(typeof opened.held === 'number' ? { held: opened.held } : {}),
      ...(opened.stop ? { stop: opened.stop } : {}),
      ...(typeof opened.link === 'string' ? { link: opened.link } : {}),
    };
  } catch {
    return null;
  }
}

/** Outputs of completed steps for the caller, in step order, as many as fit the result cap. */
function callerOutputs(ctx: GatewayContext, workflow: StoredWorkflow, state: RunState) {
  const outputs: Record<string, StepOutput> = {};
  const omitted: string[] = [];
  let budget = ctx.config.upstreamMaxResultBytes;
  for (const step of workflow.definition.steps.flatMap(entrySteps)) {
    const output = state.outputs[step.id];
    if (!output) {
      // An earlier attempt, or the request before the approval, had it; it kept only what later steps need.
      if (state.statuses[step.id] === 'completed') omitted.push(step.id);
      continue;
    }
    const bytes = new TextEncoder().encode(JSON.stringify(output)).byteLength;
    if (bytes > budget) {
      omitted.push(step.id);
      continue;
    }
    budget -= bytes;
    outputs[step.id] = output;
  }
  return { outputs, ...(omitted.length > 0 ? { omittedOutputs: omitted } : {}) };
}

/** Withdraw what a failed run still asked for; best effort, because the run has ended either way. */
async function withdrawRequests(
  ctx: GatewayContext,
  principal: Principal,
  runId: string,
  ids: string[],
): Promise<string[]> {
  try {
    return await ctx.approvals.withdraw(principal.subject, principal.clientId, ids, runId);
  } catch (error) {
    logFailure('gateway.workflow', 'withdraw_failed', error);
    return [];
  }
}

/** The event of a run that leaves `from` now; nothing while MCP Events are off. */
async function runNotice(
  ctx: GatewayContext,
  owner: string,
  run: { id: string; workflowId: string },
  ending: Pick<RunEnding, 'status' | 'errorCode'>,
  from: 'running' | 'blocked',
  holder: RunHolder,
): Promise<BatchExtension | undefined> {
  if (!ctx.outbox) return undefined;
  const about = { owner, at: ctx.now(), kind: 'workflow' as const, runId: run.id, workflowId: run.workflowId };
  const { status, errorCode } = ending;
  return ctx.outbox(
    await runEvent(
      ctx.db,
      status === 'blocked'
        ? { ...about, type: 'run.stuck', reason: 'approval' }
        : { ...about, type: 'run.finished', status, errorCode },
      {
        sql: 'EXISTS (SELECT 1 FROM gateway_workflow_runs WHERE owner = ? AND id = ? AND status = ? AND job_id IS ? AND attempt IS ?)',
        values: [owner, run.id, from, holder.jobId, holder.attempt],
      },
    ),
  );
}

/**
 * Record how a running run ended, and tell the owner's webhooks. False when it had another end already, or
 * somebody else holds it.
 */
async function endRun(
  ctx: GatewayContext,
  owner: string,
  run: { id: string; workflowId: string },
  ending: RunEnding,
  holder: RunHolder,
): Promise<boolean> {
  const store = async () =>
    finishRun(
      ctx.db,
      owner,
      run.id,
      ending,
      holder,
      ctx.now(),
      await runNotice(ctx, owner, run, ending, 'running', holder),
    );
  for (let tries = 1; ; tries++) {
    try {
      if (await store()) return true;
      if (tries === 1) return false;
      // An earlier try may have counted.
      const stored = await getRunToCarryOn(ctx.db, owner, run.id);
      return (
        stored?.status === ending.status &&
        stored.errorCode === ending.errorCode &&
        stored.jobId === holder.jobId &&
        stored.attempt === holder.attempt
      );
    } catch (error) {
      logFailure('gateway.workflow', 'ending_not_confirmed', error);
      if (tries === ENDING_TRIES) throw error;
      await sleep(ENDING_RETRY_MS * tries);
    }
  }
}

/** Record the ending, audit it and answer the caller. */
async function conclude(
  ctx: GatewayContext,
  principal: Principal,
  runId: string,
  workflow: StoredWorkflow,
  outcome: Outcome,
  resumed: boolean,
  holder: RunHolder,
): Promise<CallToolResult> {
  const owner = principal.subject;
  const { ending, reports, state } = outcome;
  const ended = await endRun(ctx, owner, { id: runId, workflowId: workflow.id }, ending, holder);
  // Whoever holds the run now tells how it ends.
  if (!ended && holder.attempt !== null) throw new RunTaken();
  // A failed run continues no blocked step, so their requests go: approving one later must send nothing.
  const waiting = ending.status === 'failed' ? Object.entries(state.blocked) : [];
  const abandonedIds = waiting.map(([, id]) => id);
  const withdrawn = ending.status === 'failed' ? await withdrawRequests(ctx, principal, runId, abandonedIds) : [];
  const steps = reportedSteps(workflow, reports, state);
  const blockedStep = Object.keys(state.blocked)[0];
  const approvalId = blockedStep === undefined ? undefined : state.blocked[blockedStep];
  // The caller and the audit name them instead of leaving them unexplained.
  const abandoned = waiting.map(([step, id]) => ({ step, approvalId: id }));
  await ctx.audit.record(principal, {
    action: 'gateway.workflow.run',
    outcome: ending.status === 'completed' ? 'success' : ending.status === 'blocked' ? 'approval_required' : 'error',
    target: workflow.id,
    detail: {
      runId,
      revision: workflow.revision,
      status: ending.status,
      resumed,
      steps: steps.length,
      ...(ending.errorCode ? { code: ending.errorCode } : {}),
      ...(ending.failedStep ? { failedStep: ending.failedStep } : {}),
      ...(ending.outcomeUnknown ? { outcomeUnknown: true } : {}),
      ...(approvalId && ending.status === 'blocked' ? { approvalId } : {}),
      ...(abandoned.length > 0 ? { abandonedApprovals: abandoned.map((item) => item.approvalId).join(',') } : {}),
    },
  });
  return runAnswer(ctx, runId, workflow, outcome, { abandoned, withdrawn });
}

const reportedSteps = (workflow: StoredWorkflow, reports: Map<string, StepReport>, state: RunState): StepReport[] =>
  allSteps(workflow.definition).flatMap((step) => {
    const report = reports.get(step.id);
    if (report) return [report];
    const status = state.statuses[step.id];
    return status ? [{ id: step.id, status }] : [];
  });

/** What the caller gets of a run that ended or waits for an approval. */
function runAnswer(
  ctx: GatewayContext,
  runId: string,
  workflow: StoredWorkflow,
  { ending, reports, state }: Outcome,
  { abandoned, withdrawn }: { abandoned: { step: string; approvalId: string }[]; withdrawn: string[] },
): CallToolResult {
  const steps = reportedSteps(workflow, reports, state);
  const blockedStep = Object.keys(state.blocked)[0];
  const approvalId = blockedStep === undefined ? undefined : state.blocked[blockedStep];
  const base = { runId, workflow: workflow.name, revision: workflow.revision, status: ending.status, steps };
  if (ending.status === 'blocked' && approvalId !== undefined) {
    return jsonResult({
      ...base,
      blockedStep,
      approvalId,
      approvalUrl: approvalPageUrl(ctx, approvalId),
      resumeExpiresAt: new Date(ending.resumeExpiresAt ?? ctx.now()).toISOString(),
      message:
        'A human must approve the blocked step at approvalUrl; then call mcp_run_workflow with this runId and approvalId to continue from that step.',
    });
  }
  if (ending.status === 'failed') {
    const message = ending.outcomeUnknown
      ? `Step "${ending.failedStep}" may have run although no result came back. Check whether its effect happened before running the workflow again; the gateway never repeats it.`
      : `The run stopped at step "${ending.failedStep}" (${ending.errorCode}). Later steps did not run.` +
        (ending.errorCode === 'foreground_required'
          ? ' A workflow cannot read a database, since it would store the answer: read it with mcp_call_tool instead.'
          : '');
    const abandonedNote =
      abandoned.length > 0
        ? ` The approval requests of the blocked steps (${abandoned.map((item) => `"${item.step}"`).join(', ')}) are not used by this run${
            abandoned.every((item) => withdrawn.includes(item.approvalId))
              ? ' and were withdrawn.'
              : '. One of them could not be withdrawn, because it was already decided or the database failed: if it is approved, the gateway runs its call.'
          }`
        : '';
    return {
      ...jsonResult({
        ...base,
        errorCode: ending.errorCode,
        failedStep: ending.failedStep,
        outcomeUnknown: ending.outcomeUnknown,
        message: message + abandonedNote,
        ...(abandoned.length > 0 ? { abandonedApprovals: abandoned } : {}),
        ...callerOutputs(ctx, workflow, state),
      }),
      isError: true,
    };
  }
  return jsonResult({ ...base, ...callerOutputs(ctx, workflow, state) });
}

/** Start a run of the owner's workflow `name` with `inputs`, validated against its inputs schema. */
export async function runWorkflow(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  input: { workflow: string; inputs: Record<string, unknown>; idempotencyKey?: string | undefined },
): Promise<CallToolResult> {
  const owner = principal.subject;
  const workflow = await getWorkflowByName(ctx.db, owner, input.workflow);
  if (!workflow) {
    return toolError(
      'workflow_not_found',
      `No workflow named "${input.workflow}"`,
      'List workflows with mcp_list_workflows.',
    );
  }
  const key =
    input.idempotencyKey === undefined ? undefined : await runKey(workflow, input.idempotencyKey, input.inputs);
  // Before any check: they are about a run that is still to start, and this one may have.
  const earlier = key && (await runOfKey(ctx, principal, request, key));
  if (earlier) return earlier;
  const stopped = await refuseStopped(ctx, principal, { action: 'gateway.workflow.run', target: workflow.id });
  if (stopped) return stopped;
  const check = validateArguments(workflow.definition.inputs, input.inputs);
  if (!check.ok) {
    await ctx.audit.record(principal, {
      action: 'gateway.workflow.run',
      outcome: 'denied',
      target: workflow.id,
      detail: { reason: check.code },
    });
    return toolError(
      check.code === 'invalid_arguments' ? 'invalid_arguments' : 'schema_unsupported',
      check.code === 'invalid_arguments'
        ? `Input ${check.path === '' ? '(root)' : `"${check.path}"`} is invalid: ${check.message}`
        : `The workflow's inputs schema cannot be checked safely (${check.reason})`,
      'Inspect the inputs schema with mcp_list_workflows and repeat the call with matching inputs.',
    );
  }
  // Ask once, before the first step: a run never starts what it already knows it cannot finish (ADR 0058).
  const targets = workflowTargets(workflow.definition);
  const setup = await checkSetup(ctx, principal, targets, { calls: leastCalls(targets), starting: true });
  if (!setup.ready) {
    await ctx.audit.record(principal, {
      action: 'gateway.workflow.run',
      outcome: 'denied',
      target: workflow.id,
      detail: { reason: 'setup_required', missing: [...new Set(setup.missing.map((item) => item.code))].join(',') },
    });
    return setupRequired(setup);
  }
  const runId = crypto.randomUUID();
  const run = {
    id: runId,
    workflowId: workflow.id,
    workflowRevision: workflow.revision,
    clientId: principal.clientId,
  };
  const state: RunState = { inputs: input.inputs, outputs: {}, statuses: {}, blocked: {}, ...linkOf(principal) };
  const sealed = ctx.callBackground ? await sealState(ctx, owner, runId, workflow, state) : null;
  if (sealed === null && key) return NO_KEY();
  if (sealed !== null) {
    const handed = await runInTheBackground(ctx, principal, request, {
      runId,
      workflow,
      resumed: false,
      key,
      async store(jobId) {
        const deadlineAt = ctx.now() + timeWithin(BACKGROUND_TIMES.run, workflow.definition.deadlineMs);
        const background = { jobId, state: sealed, deadlineAt };
        return (await startRun(ctx.db, owner, { ...run, background }, ctx.now())) ? null : NOT_BEGUN();
      },
      undo: (jobId) => dropUnstartedRun(ctx.db, owner, runId, jobId),
    });
    if (handed) return handed;
    if (key) return NO_KEY();
  }
  await startRun(ctx.db, owner, run, ctx.now()).catch(async (error: unknown) => {
    // It may be stored all the same.
    await dropUnstartedRun(ctx.db, owner, runId, null).catch(() => undefined);
    throw error;
  });
  const deadline = startDeadline(timeWithin(REQUEST_TIMES.run, workflow.definition.deadlineMs));
  // Every step call of the run shares one trace id and nests under the run's span (ADR 0046).
  const chain = openChain(request, 'workflow_run', runId);
  try {
    // Only an attempt in the background can leave the run to another one.
    const outcome = (await execute(
      ctx,
      principal,
      chain.request,
      runId,
      workflow,
      state,
      0,
      new Map(),
      deadline,
      THE_REQUEST,
    )) as Outcome;
    chain.end(outcome.ending.status === 'failed' ? 'error' : 'ok', outcome.ending.status);
    return await conclude(ctx, principal, runId, workflow, outcome, false, THE_REQUEST);
  } catch (error) {
    chain.end('error', 'error');
    // The run cannot stay `running`: record it failed (best effort), then let the guard answer.
    await abandonRun(ctx, principal, { id: runId, workflowId: workflow.id }, state, false, THE_REQUEST, error);
    throw error;
  } finally {
    deadline.dispose();
  }
}

/** Holds a run that is carried out by the request it came in. */
const THE_REQUEST: RunHolder = { jobId: null, attempt: null };

/** A key names a run by its job, and only a run in the background has one. */
const NO_KEY = () =>
  toolError(
    'idempotency_unavailable',
    'This run cannot go on in the background, so its idempotencyKey would protect nothing',
    'Nothing ran. Start it without idempotencyKey, and look at its result before you start it again.',
  );

/**
 * End a run the gateway could not carry on, best effort: its row, its record and its open requests. Nothing
 * happens when it had an end already, or somebody else has it.
 */
async function abandonRun(
  ctx: GatewayContext,
  principal: Principal,
  run: { id: string; workflowId: string },
  state: RunState,
  resumed: boolean,
  holder: RunHolder,
  error: unknown,
): Promise<void> {
  const step = error instanceof NotRecorded ? error.step : null;
  const ending = failure('internal_error', step, step !== null);
  const ended = await endRun(ctx, principal.subject, run, ending, holder).catch(() => null);
  if (ended === false) {
    const found = await getRunToCarryOn(ctx.db, principal.subject, run.id).catch(() => null);
    if (found?.status === 'failed') await withdrawRequests(ctx, principal, run.id, []);
    return;
  }
  await ctx.audit
    .record(principal, {
      action: 'gateway.workflow.run',
      outcome: 'error',
      target: run.workflowId,
      detail: {
        runId: run.id,
        status: ending.status,
        resumed,
        code: 'internal_error',
        ...(step === null ? {} : { failedStep: step, outcomeUnknown: true }),
      },
    })
    .catch(() => undefined);
  // Not when the database did not say: the run may wait for them.
  if (ended) await withdrawRequests(ctx, principal, run.id, Object.values(state.blocked));
}

function failure(errorCode: string, failedStep: string | null = null, outcomeUnknown = false): RunEnding {
  return {
    status: 'failed',
    errorCode,
    failedStep,
    outcomeUnknown,
    blockedEntry: null,
    resumeState: null,
    resumeExpiresAt: null,
  };
}

/**
 * Continue a blocked run from its blocked step once `approvalId` (one of the approvals it waits on)
 * was decided. Only the client that started the run can resume it, and an organization's sign-in only a
 * run of its own, since each reaches other connections; a run whose resume window ended,
 * or whose workflow changed or was deleted since, is ended instead (`resume_expired`,
 * `workflow_changed`). The blocked step consumes its approval through the governed call path, so an
 * approval is still single use and bound to the exact call.
 */
export async function resumeWorkflow(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  input: { runId: string; approvalId: string },
): Promise<CallToolResult> {
  const owner = principal.subject;
  const now = ctx.now();
  const run = await getRunToCarryOn(ctx.db, owner, input.runId);
  const NOT_FOUND = () =>
    toolError(
      'run_not_found',
      'No such workflow run for this client and sign-in',
      'Resume it with the client and the sign-in that started it. Start the workflow again only when that is not possible, after checking what its finished steps changed.',
    );
  if (!run || run.clientId !== principal.clientId) return NOT_FOUND();
  // Resumed before, by a request whose answer may have got lost: the run's job has what there is.
  const answered = () => comeBackToRun(ctx, principal, request, run);
  if (run.status !== 'blocked') {
    const answer = await answered();
    if (answer) return answer;
  }
  const state = run.resumeState === null ? null : await openState(ctx, owner, run.id, run.resumeState);
  if (run.status === 'blocked' && state && state.link !== linkOf(principal).link) return NOT_FOUND();
  // Before the run is claimed, so it can still be resumed once the owner lets agents work again.
  const stopped = await refuseStopped(ctx, principal, {
    action: 'gateway.workflow.run',
    target: run.workflowId,
    detail: { runId: run.id },
  });
  if (stopped) return stopped;
  if (run.status !== 'blocked' || run.blockedEntry === null) {
    return toolError('run_not_blocked', `The run is ${run.status}, not waiting on an approval`);
  }
  const refuse = async (code: string, message: string) => {
    const ended = await runNotice(ctx, owner, run, { status: 'failed', errorCode: code }, 'blocked', run);
    await abandonBlockedRun(ctx.db, owner, run.id, code, now, ended);
    await withdrawRequests(ctx, principal, run.id, Object.values(state?.blocked ?? {}));
    await ctx.audit.record(principal, {
      action: 'gateway.workflow.run',
      outcome: 'denied',
      target: run.workflowId,
      detail: { runId: run.id, reason: code, resumed: true },
    });
    return toolError(code, message, 'Start the workflow again.');
  };
  if (run.resumeExpiresAt === null || run.resumeExpiresAt <= now) {
    return refuse('resume_expired', 'The run can no longer be resumed');
  }
  const workflow = await getWorkflow(ctx.db, owner, run.workflowId);
  if (!workflow || workflow.revision !== run.workflowRevision) {
    return refuse('workflow_changed', 'The workflow changed or was deleted after this run started');
  }
  if (!state) return refuse('resume_state_invalid', 'The stored state of the run cannot be read');
  if (!Object.values(state.blocked).includes(input.approvalId)) {
    const mismatch = toolError(
      'approval_mismatch',
      'This run is not waiting on that approval',
      'Pass the approvalId the blocked run returned.',
    );
    // It may wait on a later one by now, which its job names.
    return (await ctx.approvals.get(owner, input.approvalId)) ? ((await answered()) ?? mismatch) : mismatch;
  }
  const GONE = () => toolError('run_not_blocked', 'The run is no longer waiting on an approval');
  const handed = await runInTheBackground(ctx, principal, request, {
    runId: run.id,
    workflow,
    resumed: true,
    async store(jobId) {
      const deadlineAt = ctx.now() + timeWithin(BACKGROUND_TIMES.run, workflow.definition.deadlineMs);
      return (await claimBlockedRun(ctx.db, owner, run.id, now, { jobId, deadlineAt })) ? null : GONE();
    },
    undo: (jobId) => reopenBlockedRun(ctx.db, owner, run, jobId),
  });
  if (handed) return handed;
  if (!(await claimBlockedRun(ctx.db, owner, run.id, now))) return GONE();
  const reports = new Map<string, StepReport>();
  const deadline = startDeadline(timeWithin(REQUEST_TIMES.run, workflow.definition.deadlineMs));
  const chain = openChain(request, 'workflow_run', run.id, { 'gateway.workflow.resumed': true });
  try {
    const outcome = (await execute(
      ctx,
      principal,
      chain.request,
      run.id,
      workflow,
      state,
      run.blockedEntry,
      reports,
      deadline,
      THE_REQUEST,
    )) as Outcome;
    chain.end(outcome.ending.status === 'failed' ? 'error' : 'ok', outcome.ending.status);
    return await conclude(ctx, principal, run.id, workflow, outcome, true, THE_REQUEST);
  } catch (error) {
    chain.end('error', 'error');
    await abandonRun(ctx, principal, run, state, true, THE_REQUEST, error);
    throw error;
  } finally {
    deadline.dispose();
  }
}

/**
 * Carry a run on in the background from its last checkpoint. Null when it was left to its next attempt.
 *
 * What ran since that checkpoint is unknown when the attempt that held the run died. Its reads run again;
 * a write may have been sent, so the run stops there and says so. Nothing else is ever repeated: an entry
 * starts only after the end of the one before it was stored, by the attempt that still holds the run.
 */
export async function continueWorkflow(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  background: RunAttempt & { runId: string; resumed: boolean },
): Promise<CallToolResult | null> {
  const owner = principal.subject;
  const { runId, holder, resumed } = background;
  let run: RunToCarryOn | null = null;
  let ready: Prepared | CallToolResult;
  try {
    run = await getRunToCarryOn(ctx.db, owner, runId);
    ready = await takeRun(ctx, principal, run, background);
  } catch (error) {
    if (error instanceof RunTaken) throw error;
    // This attempt sent nothing, so the next one starts where it would have. When an earlier one died
    // holding the run it stays held: the next has to find out again what that one may have sent.
    logFailure('gateway.workflow', 'run_not_taken_up', error);
    if (run && !run.live) {
      await releaseRun(ctx.db, owner, runId, holder).catch((unread) =>
        logFailure('gateway.workflow', 'run_not_released', unread),
      );
    }
    await sleep(NOT_BEGUN_WAIT_MS, request.mcpReq.signal);
    return null;
  }
  if ('content' in ready) return ready;
  const { workflow, state, reports, start, deadlineAt } = ready;
  const deadline = startDeadline(Math.max(0, deadlineAt - ctx.now()));
  const chain = openChain(request, 'workflow_run', runId, { 'gateway.workflow.resumed': resumed });
  let outcome: Outcome | null;
  try {
    outcome = await execute(
      ctx,
      principal,
      chain.request,
      runId,
      workflow,
      state,
      start,
      reports,
      deadline,
      holder,
      background,
    );
    chain.end(outcome?.ending.status === 'failed' ? 'error' : 'ok', outcome?.ending.status ?? 'paused');
    // Another attempt has the job, and with it the word on how the run ends.
    if (hasLostLease(request.mcpReq.signal)) throw new RunTaken();
  } catch (error) {
    chain.end('error', 'error');
    if (error instanceof RunTaken || hasLostLease(request.mcpReq.signal)) return takenRun(ctx, owner, runId);
    await abandonRun(ctx, principal, { id: runId, workflowId: workflow.id }, state, resumed, holder, error);
    throw error;
  } finally {
    deadline.dispose();
  }
  if (outcome === null) return null;
  try {
    return await conclude(ctx, principal, runId, workflow, outcome, resumed, holder);
  } catch (error) {
    if (error instanceof RunTaken) return takenRun(ctx, owner, runId);
    // The next attempt ends it, from what is stored of its steps, or finds it ended and answers with that.
    logFailure('gateway.workflow', 'run_not_concluded', error);
    await sleep(NOT_BEGUN_WAIT_MS, request.mcpReq.signal);
    return null;
  }
}

/** For an attempt that does not hold its run any more: whoever does has the word on it, unless it is gone. */
async function takenRun(ctx: GatewayContext, owner: string, runId: string): Promise<CallToolResult> {
  if ((await getRunToCarryOn(ctx.db, owner, runId)) === null) return DELETED();
  throw new RunTaken();
}

/** A run ready to go on from entry `start`. */
interface Prepared {
  workflow: StoredWorkflow;
  state: RunState;
  reports: Map<string, StepReport>;
  start: number;
  deadlineAt: number;
}

const DELETED = () =>
  toolError('workflow_changed', 'The workflow was deleted while it ran', 'Later steps did not run.');

/** The answer of a run that ended or waits, from its records: whoever got it there did not get to give it. */
export async function recordedAnswer(ctx: GatewayContext, owner: string, run: RunToCarryOn): Promise<CallToolResult> {
  const workflow = await getWorkflow(ctx.db, owner, run.workflowId);
  if (!workflow) return DELETED();
  if (run.status === 'running') {
    return jsonResult({
      runId: run.id,
      workflow: workflow.name,
      revision: run.workflowRevision,
      status: run.status,
      message: 'The run goes on in the request that resumed it. Do not start it again; ask again shortly.',
    });
  }
  const opened = run.resumeState === null ? null : await openState(ctx, owner, run.id, run.resumeState);
  const state: RunState = opened ?? { inputs: {}, outputs: {}, statuses: {}, blocked: {} };
  const reports = new Map<string, StepReport>();
  for (const step of (await getRun(ctx.db, owner, run.id))?.steps ?? []) {
    reports.set(step.stepId, reportOf(step));
    // An ended run keeps no state, only these records.
    state.statuses[step.stepId] ??= step.status;
  }
  const ending = { ...run, status: run.status };
  return runAnswer(ctx, run.id, workflow, { ending, reports, state }, { abandoned: [], withdrawn: [] });
}

/** Take the run for this attempt, or give the answer when it ended before or cannot go on. */
async function takeRun(
  ctx: GatewayContext,
  principal: Principal,
  run: RunToCarryOn | null,
  { runId, holder, resumed }: RunAttempt & { runId: string; resumed: boolean },
): Promise<Prepared | CallToolResult> {
  const owner = principal.subject;
  // Its definition was deleted, and its runs went with it.
  if (!run) return DELETED();
  if (run.jobId !== holder.jobId) {
    return toolError('run_resumed', 'The run was resumed meanwhile', 'Resume it again to get its latest answer.');
  }
  if (run.status !== 'running') {
    // Whoever ended it may not have got further than that.
    if (run.status === 'failed') await withdrawRequests(ctx, principal, runId, []);
    return recordedAnswer(ctx, owner, run);
  }
  if (run.attempt !== null && run.attempt >= holder.attempt) throw new RunTaken();
  // An earlier attempt that is still there got further meanwhile: look again.
  if (!(await claimRun(ctx.db, owner, run, holder, ctx.now()))) throw new Error('the run changed while it was taken');
  const opened = run.resumeState === null ? null : await openState(ctx, owner, runId, run.resumeState);
  const state: RunState = opened ?? { inputs: {}, outputs: {}, statuses: {}, blocked: {} };
  const reports = new Map<string, StepReport>();
  const workflow = await getWorkflow(ctx.db, owner, run.workflowId);
  if (!workflow) return DELETED();
  for (const step of (await getRun(ctx.db, owner, runId))?.steps ?? []) {
    reports.set(step.stepId, reportOf(step));
  }
  const end = (ending: RunEnding) =>
    conclude(ctx, principal, runId, workflow, { ending, reports, state }, resumed, holder);
  if (workflow.revision !== run.workflowRevision) return end(failure('workflow_changed'));
  if (opened === null) return end(failure('interrupted', null, true));
  // A step had stopped it already.
  if (state.stop) return end(failure(state.stop.errorCode, state.stop.step, state.stop.outcomeUnknown));
  const start = run.nextEntry ?? 0;
  const unsure = run.live ? await unsureSteps(ctx, owner, workflow, state, start) : [];
  if (unsure.length === 0) return { workflow, state, reports, start, deadlineAt: run.deadlineAt ?? 0 };
  const rows = unsure.map(({ step, at }) => interruptedRow(step, at, ctx.now()));
  await ctx.db.batch(rows.map((row) => recordStepStatement(ctx.db, owner, runId, holder, row)));
  for (const row of rows) {
    state.statuses[row.stepId] = row.status;
    delete state.blocked[row.stepId];
    reports.set(row.stepId, reportOf(row));
  }
  return end(failure('interrupted', rows[0]?.stepId ?? null, true));
}

/** The steps of the interrupted entry that may have changed something, and have no recorded end. */
async function unsureSteps(
  ctx: GatewayContext,
  owner: string,
  workflow: StoredWorkflow,
  state: RunState,
  index: number,
): Promise<{ step: WorkflowStep; at: number }[]> {
  const { pending } = pendingAt(workflow, index, state, state.held ?? null);
  const unsure: { step: WorkflowStep; at: number }[] = [];
  for (const { step, at } of pending) {
    const approvalId = state.blocked[step.id];
    const scope = { inputs: state.inputs, outputs: state.outputs };
    if (approvalId === undefined && step.when !== undefined && !evaluateCondition(step.when as Condition, scope)) {
      continue;
    }
    // An approval is used up just before its call is sent, so nothing was while it is open or denied. One that
    // expired says nothing: the step then goes on as a new call.
    const approval = approvalId === undefined ? null : await ctx.approvals.get(owner, approvalId);
    if (approval && ['pending', 'approved', 'denied'].includes(approval.status)) continue;
    const connection = step.connectionId
      ? await ctx.connections.get(owner, step.connectionId)
      : await ctx.connections.getByName(owner, step.server ?? '');
    const tool = connection && (await ctx.catalog.get(owner, connection.id, step.tool));
    if (tool?.risk !== 'read') unsure.push({ step, at });
  }
  return unsure;
}

const interruptedRow = (step: WorkflowStep, position: number, now: number): RunStep => ({
  ...(threwResult(step, position, { sent: true, readOnly: false }, now).row as RunStep),
  errorCode: 'interrupted',
});

const reportOf = (step: RunStep): StepReport => ({
  id: step.stepId,
  status: step.status,
  ...(step.errorCode ? { errorCode: step.errorCode } : {}),
  ...(step.outcomeUnknown ? { outcomeUnknown: true as const } : {}),
  ...(step.status === 'blocked' && step.approvalId ? { approvalId: step.approvalId } : {}),
  attempts: step.attempts,
  durationMs: step.durationMs,
});

/**
 * End a run whose job ended without it: cancelled between two attempts, say, or failed. Nothing happens when
 * the run ended itself, or was resumed as another job.
 */
export async function endLeftRun(
  ctx: GatewayContext,
  principal: Principal,
  { runId, jobId }: { runId: string; jobId: string },
  errorCode: string,
): Promise<void> {
  const owner = principal.subject;
  const run = await getRunToCarryOn(ctx.db, owner, runId);
  if (run?.status !== 'running' || run.jobId !== jobId) return;
  // An attempt that died holding the run may have sent something nobody recorded.
  const ending = failure(errorCode, null, run.live);
  if (!(await endRun(ctx, owner, run, ending, run))) return;
  const state = run.resumeState === null ? null : await openState(ctx, owner, runId, run.resumeState);
  await withdrawRequests(ctx, principal, runId, Object.values(state?.blocked ?? {}));
  await ctx.audit.record(principal, {
    action: 'gateway.workflow.run',
    outcome: 'error',
    target: run.workflowId,
    detail: {
      runId,
      status: ending.status,
      code: errorCode,
      ...(ending.outcomeUnknown ? { outcomeUnknown: true } : {}),
    },
  });
}
