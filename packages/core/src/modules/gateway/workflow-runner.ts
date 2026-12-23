import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/verifier.js';
import { runEvent } from '../../events/outbox.js';
import { logFailure } from '../../observability/log-line.js';
import { argsDigest } from '../../policy/approvals.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import { STOPPED_BY_OWNER } from '../../policy/owner-stop.js';
import type { BatchExtension } from '../../store/sql.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { approvalPageUrl } from './approval-continuation.js';
import { inheritChain, openChain } from './call-chain.js';
import type { GatewayContext } from './context.js';
import { invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import { refuseStopped } from './owner-stop.js';
import { checkSetup, leastCalls, setupRequired, workflowTargets } from './run-setup.js';
import { validateArguments } from './schema-validate.js';
import {
  DEFAULT_RUN_DEADLINE_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  MAX_RESUME_STATE_BYTES,
  STEP_RETRY_BACKOFF_MS,
  WORKFLOW_RESUME_TTL_MS,
} from './workflow-limits.js';
import {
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
  claimBlockedRun,
  finishRun,
  getBlockedRun,
  getWorkflow,
  getWorkflowByName,
  type RunEnding,
  type RunStep,
  recordStepStatement,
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

/** What a blocked run keeps, sealed: enough to continue from the blocked step, nothing more. */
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
}

/** One run's working state. */
interface RunState {
  inputs: Record<string, unknown>;
  outputs: Record<string, StepOutput>;
  statuses: Record<string, StepStatus>;
  blocked: Record<string, string>;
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

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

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
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const invocationId = crypto.randomUUID();
    const remaining = Math.max(0, deadline.at - Date.now());
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), Math.min(step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS, remaining));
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
        { invocationId, workflowStep: `${runId}/${step.id}` },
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
    const unknown = error?.outcome === 'unknown';
    const cancelled = request.mcpReq.signal.aborted;
    const timedOut = !cancelled && (timeout.signal.aborted || deadline.signal.aborted);
    // A rate limit is retryable for a caller that waits retryAfter, not for a step's short backoff,
    // which would only spend more of the same budget.
    const retryable = (error?.retryable === true && code !== 'rate_limited') || unknown || timedOut;
    if (readOnly && retryable && !cancelled && !deadline.signal.aborted && attempts < maxAttempts) {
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
    const errorCode = cancelled ? 'cancelled' : timedOut ? 'timeout' : code;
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

interface Outcome {
  ending: RunEnding;
  reports: Map<string, StepReport>;
  state: RunState;
}

/**
 * Execute the entries from `start`: each entry's steps (one, or a parallel group) run together, their
 * redacted rows are recorded, then the first failure (in step order) stops the run as `failed`, else
 * a blocked step stops it as `blocked`, once the later steps that do not wait for it ran. The run
 * deadline is checked before each entry.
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
): Promise<Outcome> {
  const owner = principal.subject;
  const entries = workflow.definition.steps;
  let position = 0;
  for (const entry of entries.slice(0, start)) position += entrySteps(entry).length;
  const failed = (errorCode: string, failedStep: string | null, outcomeUnknown = false): Outcome => ({
    ending: {
      status: 'failed',
      errorCode,
      failedStep,
      outcomeUnknown,
      blockedEntry: null,
      resumeState: null,
      resumeExpiresAt: null,
    },
    reports,
    state,
  });
  let blockedEntry: number | null = null;
  const finished = (id: string) => state.statuses[id] !== undefined && state.statuses[id] !== 'blocked';
  for (let index = start; index < entries.length; index++) {
    const steps = entrySteps(entries[index] as (typeof entries)[number]);
    const first = position;
    position += steps.length;
    // Steps that already finished (a resumed group's completed members) are not run again.
    const pending = steps
      .map((step, offset) => ({ step, at: first + offset }))
      .filter(({ step }) => !finished(step.id))
      // Past a blocked entry only a step that said it need not wait runs, and only with its inputs ready.
      .filter(
        ({ step }) => blockedEntry === null || (step.independent === true && [...stepReferences(step)].every(finished)),
      );
    if (pending.length === 0) continue;
    if (request.mcpReq.signal.aborted) return failed('cancelled', pending[0]?.step.id ?? null);
    if (deadline.signal.aborted || Date.now() >= deadline.at) return failed('timeout', pending[0]?.step.id ?? null);
    const lapsed = await authorityLapsed(ctx, principal);
    if (lapsed) return failed(lapsed, pending[0]?.step.id ?? null);
    // Every member settles before the run goes on or stops, so no step of a group keeps running
    // unseen after a sibling failed or threw.
    const progress = pending.map((): StepProgress => ({ sent: false, readOnly: false }));
    const settled = await Promise.allSettled(
      pending.map(({ step, at }, offset) =>
        runStep(ctx, principal, request, runId, step, at, state, deadline, progress[offset] as StepProgress),
      ),
    );
    const results = settled.map((outcome, offset): StepResult => {
      if (outcome.status === 'fulfilled') return outcome.value;
      const { step, at } = pending[offset] as { step: WorkflowStep; at: number };
      logFailure('gateway.workflow', 'step_failed', outcome.reason);
      return threwResult(step, at, progress[offset] as StepProgress, ctx.now());
    });
    const rows = results.flatMap((result) =>
      result.row ? [recordStepStatement(ctx.db, owner, runId, result.row)] : [],
    );
    if (rows.length > 0) await ctx.db.batch(rows);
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
    if (stopped >= 0) {
      const result = results[stopped] as StepResult;
      return failed(
        result.errorCode ?? result.status,
        (pending[stopped] as { step: WorkflowStep }).step.id,
        results.some((other) => other.outcomeUnknown),
      );
    }
    if (blockedEntry === null && results.some((result) => result.status === 'blocked')) blockedEntry = index;
  }
  if (blockedEntry !== null) {
    const sealed = await sealResume(ctx, owner, runId, workflow, state);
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

/** Seal what a resume needs (only outputs some step references), or null when over the byte cap. */
async function sealResume(
  ctx: GatewayContext,
  owner: string,
  runId: string,
  workflow: StoredWorkflow,
  state: RunState,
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
  };
  let size: number;
  try {
    size = new TextEncoder().encode(canonicalJson(blob)).byteLength;
  } catch {
    return null;
  }
  if (size > MAX_RESUME_STATE_BYTES) return null;
  const sealed = await ctx.vault.sealData(blob, resumeBinding(owner, runId), RESUME_PURPOSE);
  return JSON.stringify(sealed);
}

const resumeBinding = (owner: string, runId: string) => ({ owner, connectionId: `workflow-run:${runId}` });

async function openResume(ctx: GatewayContext, owner: string, runId: string, sealed: string): Promise<RunState | null> {
  try {
    const opened = (await ctx.vault.openData(
      JSON.parse(sealed) as EncryptedCredential,
      resumeBinding(owner, runId),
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
    if (!output) continue;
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
        sql: 'EXISTS (SELECT 1 FROM gateway_workflow_runs WHERE owner = ? AND id = ? AND status = ?)',
        values: [owner, run.id, from],
      },
    ),
  );
}

/** Record how a running run ended, and tell the owner's webhooks. */
async function endRun(
  ctx: GatewayContext,
  owner: string,
  run: { id: string; workflowId: string },
  ending: RunEnding,
): Promise<void> {
  await finishRun(ctx.db, owner, run.id, ending, ctx.now(), await runNotice(ctx, owner, run, ending, 'running'));
}

/** Record the ending, audit it and answer the caller. */
async function conclude(
  ctx: GatewayContext,
  principal: Principal,
  runId: string,
  workflow: StoredWorkflow,
  outcome: Outcome,
  resumed: boolean,
): Promise<CallToolResult> {
  const owner = principal.subject;
  const { ending, reports, state } = outcome;
  await endRun(ctx, owner, { id: runId, workflowId: workflow.id }, ending);
  // A failed run continues no blocked step, so their requests go: approving one later must send nothing.
  const waiting = ending.status === 'failed' ? Object.entries(state.blocked) : [];
  const abandonedIds = waiting.map(([, id]) => id);
  const withdrawn = ending.status === 'failed' ? await withdrawRequests(ctx, principal, runId, abandonedIds) : [];
  const steps = workflow.definition.steps.flatMap(entrySteps).flatMap((step) => {
    const report = reports.get(step.id);
    if (report) return [report];
    const status = state.statuses[step.id];
    return status ? [{ id: step.id, status }] : [];
  });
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
      : `The run stopped at step "${ending.failedStep}" (${ending.errorCode}). Later steps did not run.`;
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
  input: { workflow: string; inputs: Record<string, unknown> },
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
  await startRun(
    ctx.db,
    owner,
    { id: runId, workflowId: workflow.id, workflowRevision: workflow.revision, clientId: principal.clientId },
    ctx.now(),
  );
  const state: RunState = { inputs: input.inputs, outputs: {}, statuses: {}, blocked: {} };
  const deadline = startDeadline(workflow.definition.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS);
  // Every step call of the run shares one trace id and nests under the run's span (ADR 0046).
  const chain = openChain(request, 'workflow_run', runId);
  try {
    const outcome = await execute(ctx, principal, chain.request, runId, workflow, state, 0, new Map(), deadline);
    chain.end(outcome.ending.status === 'failed' ? 'error' : 'ok', outcome.ending.status);
    return await conclude(ctx, principal, runId, workflow, outcome, false);
  } catch (error) {
    chain.end('error', 'error');
    // The run cannot stay `running`: record it failed (best effort), then let the guard answer.
    await abandonRun(ctx, principal, { id: runId, workflowId: workflow.id }, state, false);
    throw error;
  } finally {
    deadline.dispose();
  }
}

/** End a run the gateway could not carry on, best effort: its row, its record and its open requests. */
async function abandonRun(
  ctx: GatewayContext,
  principal: Principal,
  run: { id: string; workflowId: string },
  state: RunState,
  resumed: boolean,
): Promise<void> {
  const ending = internalFailure();
  await endRun(ctx, principal.subject, run, ending).catch(() => undefined);
  await ctx.audit
    .record(principal, {
      action: 'gateway.workflow.run',
      outcome: 'error',
      target: run.workflowId,
      detail: { runId: run.id, status: ending.status, resumed, code: 'internal_error' },
    })
    .catch(() => undefined);
  await withdrawRequests(ctx, principal, run.id, Object.values(state.blocked));
}

function internalFailure(): RunEnding {
  return {
    status: 'failed',
    errorCode: 'internal_error',
    failedStep: null,
    outcomeUnknown: false,
    blockedEntry: null,
    resumeState: null,
    resumeExpiresAt: null,
  };
}

/**
 * Continue a blocked run from its blocked step once `approvalId` (one of the approvals it waits on)
 * was decided. Only the client that started the run can resume it; a run whose resume window ended,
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
  const run = await getBlockedRun(ctx.db, owner, input.runId);
  if (!run || run.clientId !== principal.clientId) {
    return toolError('run_not_found', 'No such workflow run for this client', 'Start the workflow again.');
  }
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
    const ended = await runNotice(ctx, owner, run, { status: 'failed', errorCode: code }, 'blocked');
    await abandonBlockedRun(ctx.db, owner, run.id, code, now, ended);
    const left = run.resumeState === null ? null : await openResume(ctx, owner, run.id, run.resumeState);
    await withdrawRequests(ctx, principal, run.id, Object.values(left?.blocked ?? {}));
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
  const state = run.resumeState === null ? null : await openResume(ctx, owner, run.id, run.resumeState);
  if (!state) return refuse('resume_state_invalid', 'The stored state of the run cannot be read');
  if (!Object.values(state.blocked).includes(input.approvalId)) {
    return toolError(
      'approval_mismatch',
      'This run is not waiting on that approval',
      'Pass the approvalId the blocked run returned.',
    );
  }
  if (!(await claimBlockedRun(ctx.db, owner, run.id, now))) {
    return toolError('run_not_blocked', 'The run is no longer waiting on an approval');
  }
  const reports = new Map<string, StepReport>();
  const deadline = startDeadline(workflow.definition.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS);
  const chain = openChain(request, 'workflow_run', run.id, { 'gateway.workflow.resumed': true });
  try {
    const outcome = await execute(
      ctx,
      principal,
      chain.request,
      run.id,
      workflow,
      state,
      run.blockedEntry,
      reports,
      deadline,
    );
    chain.end(outcome.ending.status === 'failed' ? 'error' : 'ok', outcome.ending.status);
    return await conclude(ctx, principal, run.id, workflow, outcome, true);
  } catch (error) {
    chain.end('error', 'error');
    await abandonRun(ctx, principal, run, state, true);
    throw error;
  } finally {
    deadline.dispose();
  }
}
