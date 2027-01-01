import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { compileProjection } from '../../apivault/projection.js';
import type { Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import type { CatalogTool } from '../../catalog/catalog-model.js';
import { logFailure } from '../../observability/log-line.js';
import type { Approval } from '../../policy/approvals.js';
import {
  type AttemptNews,
  abortAttempts,
  JOB_START_GRACE_MS,
  type JobKind,
  type JobRunner,
  watchAttempt,
} from '../../tasks/job-runner.js';
import {
  APPROVED_CALL_JOB,
  abandonedCalls,
  CALL_START_WINDOW_MS,
  CODE_RUN_JOB,
  createJob,
  findJobForPrincipal,
  findRunningCall,
  hasCallResult,
  isTerminal,
  type Job,
  type NewJob,
  newJobId,
  TOOL_CALL_JOB,
  WORKFLOW_RUN_JOB,
  withdrawJob,
} from '../../tasks/job-store.js';
import { clientDeclaresTasks, createTaskResult, runDetached } from '../../tasks/mcp-tasks.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { DECISION_WAIT_MS, runApprovedCall } from './approved-call.js';
import { loseKey } from './call-keys.js';
import { gatewayJobRunner, jobPrincipal, pollJob } from './catalog-refresh-jobs.js';
import { stoppedCode } from './code-run-record.js';
import type { CallBackground, GatewayContext } from './context.js';
import { detachedRequest } from './detached-request.js';
import { isTooLargeToKeep, lostResult, openKeptResult, sealKeptResult } from './held-call.js';
import { type InvokeInput, invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import { BACKGROUND_CALL_TIMEOUT_MS, DAY_MS, MAX_BACKGROUND_CALLS, MINUTE_MS } from './limits.js';
import { deliver } from './mcp-result.js';
import { guarded } from './meta-shared.js';
import { serviceScopedContext } from './service-access.js';
import { recordedAnswer } from './workflow-runner.js';
import { getRunToCarryOn } from './workflow-store.js';

/**
 * Tool calls that outlive the request that made them (ADR 0064). A call expected to take long runs as a
 * durable job in a place that outlasts requests: a Durable Object on Workers, the process on Node. The
 * request waits a little, as for any call; past that it answers with a handle, and the result waits for
 * whoever comes back with it. The call itself takes the one governed path, {@link invokeTool}, there.
 */

/** Longest a request waits for a call in the background, within the minute many clients wait. */
export const CALL_WAIT_MS = 20_000;
/** The wait when the caller asked for the background itself: it has other work to do. */
const ASKED_WAIT_MS = 2_000;
/** The wait after asking a running call to stop. */
const CANCEL_WAIT_MS = 5_000;
/** How long a result waits to be collected, from the start of its call. */
export const CALL_TTL_MS = DAY_MS;
/** Suggested wait between looks at a running call. */
export const POLL_INTERVAL_MS = 5_000;
/** How long a tool counts as slow after a slow call. */
const SLOW_FOR_MS = 30 * DAY_MS;

const PURPOSE = 'gateway.background_call';
const BINDING = 'background-call';

/** Who a job acts for: everything a later check needs of the principal, and no token. */
export type Requester = Pick<Principal, 'clientId' | 'kind' | 'grantId' | 'actors' | 'serviceOwner' | 'agentAccess'>;

export const requesterFields = (principal: Principal): Requester => ({
  clientId: principal.clientId,
  kind: principal.kind,
  ...(principal.grantId === undefined ? {} : { grantId: principal.grantId }),
  ...(principal.actors === undefined ? {} : { actors: principal.actors }),
  ...(principal.serviceOwner === undefined ? {} : { serviceOwner: principal.serviceOwner }),
  ...(principal.agentAccess === undefined ? {} : { agentAccess: principal.agentAccess }),
});

/** The call as its job keeps it, sealed: who made it, with what, and the ids its records carry. */
interface SealedCall {
  v: 1;
  input: InvokeInput;
  requester: Requester;
  invocationId: string;
  alias?: string;
  cut?: { repeatable: boolean } | undefined;
}

/** Whether an attempt ended only to go on in another one. */
export const goesOn = (job: Job | undefined): boolean => job?.status === 'working';

/** The background of a process that outlives its requests: Node, or the Durable Object of a call. */
export function inProcessBackground(
  runner: () => JobRunner,
  keep: ((work: Promise<unknown>) => void) | undefined,
): CallBackground {
  return {
    start: async (jobId) =>
      runDetached(async () => {
        while (goesOn(await runner().execute(jobId)));
      }, keep),
    watch: watchAttempt,
    cancel: async (jobId) => {
      abortAttempts([jobId]);
    },
  };
}

/**
 * Whether a call of this tool goes to the background unasked: it was slow lately, or nobody has seen it
 * answer yet, so that its first call is not lost to the deadline of a request either.
 */
export function mayTakeLong(tool: CatalogTool, now: number): boolean {
  return tool.lastUsedAt === null || (tool.slowAt !== null && now - tool.slowAt < SLOW_FOR_MS);
}

/** Whether a call of this principal can run without its token: an organization's client is checked live. */
export const mayDetach = (principal: Principal): boolean =>
  principal.kind === 'user' || principal.kind === 'delegated' || principal.kind === 'service';

export interface BackgroundCall {
  connectionId: string;
  /** Whether the tool only reads, so an interrupted call may be made again. */
  read: boolean;
  /** Names the exact call under the caller's idempotency key, if it gave one. */
  key?: string | undefined;
  invocationId: string;
  alias?: string | undefined;
  /** Set when a very large answer is cut as its caller collects it. */
  cut?: { repeatable: boolean } | undefined;
}

export interface CallAnswer {
  result: CallToolResult;
  /** Whether it is the upstream tool's own answer. */
  upstream: boolean;
}

const own = (result: CallToolResult): CallAnswer => ({ result, upstream: false });

/**
 * Run the call in the background and wait a little for it. Null when it was not taken there, and
 * certainly will not run there: the caller then makes the call within its request, as before.
 */
export async function callInBackground(
  ctx: GatewayContext,
  principal: Principal,
  input: InvokeInput,
  request: ServerContext,
  call: BackgroundCall,
): Promise<CallAnswer | null> {
  if (!ctx.callBackground) return null;
  const { background: asked, ...made } = input;
  const sealed: SealedCall = {
    v: 1,
    input: made,
    requester: requesterFields(principal),
    invocationId: call.invocationId,
    ...(call.alias === undefined ? {} : { alias: call.alias }),
    ...(call.cut === undefined ? {} : { cut: call.cut }),
  };
  if (call.read && call.key !== undefined) {
    // Best effort: a read that finds no earlier one is simply made.
    const running = await runningCall(ctx, principal, call.key, request).catch((error: unknown) => {
      logFailure('gateway.tool', 'running_call_not_read', error, { invocationId: call.invocationId });
      return null;
    });
    if (running) return running;
  }
  const answer = await detach(ctx, principal, request, {
    kind: TOOL_CALL_JOB,
    target: call.connectionId,
    params: {
      read: call.read,
      tool: input.tool,
      ...(call.key === undefined ? {} : { key: call.key }),
      call: JSON.stringify(
        await ctx.vault.sealData(sealed, { owner: principal.subject, connectionId: BINDING }, PURPOSE),
      ),
    },
    invocationId: call.invocationId,
    waitMs: asked ? ASKED_WAIT_MS : CALL_WAIT_MS,
  });
  return answer === 'key_taken' ? null : answer;
}

/** Work that goes to the background as one job, in one attempt. */
export interface DetachedWork extends Pick<NewJob, 'kind' | 'target' | 'params' | 'idempotencyKey'> {
  /** Names the call or run in the log. */
  invocationId: string;
  waitMs: number;
}

/**
 * Store the work, start it and wait a little for it. Null when it was not taken and certainly will not
 * run; `key_taken` when another job has its idempotency key.
 */
export async function detach(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  work: DetachedWork,
): Promise<CallAnswer | 'key_taken' | null> {
  const background = ctx.callBackground;
  if (!background) return null;
  const { kind, target, params, idempotencyKey, invocationId, waitMs } = work;
  const id = newJobId();
  let job: Job;
  try {
    const created = await createJob(
      ctx.db,
      {
        id,
        principal: jobPrincipal(principal),
        requiredScope: SCOPES.mcpInvoke,
        kind,
        target,
        params,
        idempotencyKey,
        origin: 'mcp',
        ttlMs: CALL_TTL_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
        statusMessage: 'Running',
        maxActivePerOwner: MAX_BACKGROUND_CALLS,
      },
      ctx.now(),
    );
    if (!created.ok) return created.reason === 'idempotency_conflict' ? 'key_taken' : null;
    job = created.job;
  } catch (error) {
    logFailure('gateway.tool', 'background_call_not_stored', error, { invocationId });
    // It may be stored all the same. Nobody was handed its id, and only that starts a call, so the
    // request may make it; taking it back frees its place.
    await withdrawJob(ctx.db, id, ctx.now()).catch(() => undefined);
    return null;
  }
  try {
    await background.start(job.id);
  } catch (error) {
    logFailure('gateway.tool', 'background_call_not_started', error, { invocationId });
    try {
      // A job nobody claimed is taken back and can never start; one that did start goes on.
      if (await withdrawJob(ctx.db, id, ctx.now())) return null;
    } catch (unread) {
      logFailure('gateway.tool', 'background_call_not_withdrawn', unread, { invocationId });
      return answerOf(ctx, job, request);
    }
  }
  return awaitCall(ctx, principal, job, request, waitMs);
}

/** The answer of the call still running under this idempotency key, or null when none is. */
export async function runningCall(
  ctx: GatewayContext,
  principal: Principal,
  key: string,
  request: ServerContext,
): Promise<CallAnswer | null> {
  const job = await findRunningCall(ctx.db, jobPrincipal(principal), key, ctx.now());
  return job ? comeBack(ctx, principal, job, request) : null;
}

/** What is known of a run that left no answer: it was cancelled, or its runtime could not go on. */
function lostRun(job: Job): CallToolResult {
  if (job.attempts === 0) return toolError('cancelled', 'The run was cancelled before it started');
  const cancelled = job.status === 'cancelled';
  return toolError(
    cancelled ? 'cancelled' : 'outcome_unknown',
    `The run ${cancelled ? 'was cancelled' : 'stopped without an answer'}; the step it was at may have taken effect`,
    'Check what its steps changed before you start it again.',
    { outcome: 'unknown', retryable: false },
  );
}

/** The answer of a run that got further than its job could tell. */
async function furtherRun(ctx: GatewayContext, job: Job): Promise<CallToolResult | null> {
  const run = await getRunToCarryOn(ctx.db, job.owner, String(job.params.runId));
  if (run?.jobId !== job.id || (run.status !== 'completed' && run.status !== 'blocked')) return null;
  return recordedAnswer(ctx, job.owner, run);
}

/** What there is for a caller that came back for its call, once a call whose runtime stopped goes on. */
export async function comeBack(
  ctx: GatewayContext,
  principal: Principal,
  job: Job,
  request: ServerContext,
): Promise<CallAnswer> {
  const polled = await pollJob(gatewayJobRunner(ctx), job, ctx.now(), JOB_START_GRACE_MS, () =>
    resumeCall(ctx, job.id),
  );
  // Found by its key: the callId works only for the sign-in that started the run.
  if (!isTerminal(polled.status) && polled.grantId !== jobPrincipal(principal).grantId) return own(RUNS_ELSEWHERE(job));
  return isTerminal(polled.status) ? answerOf(ctx, polled) : awaitCall(ctx, principal, polled, request, CALL_WAIT_MS);
}

/** Wait for the call to end, passing its progress on to the caller, and answer with what there is. */
export async function awaitCall(
  ctx: GatewayContext,
  principal: Principal,
  job: Job,
  request: ServerContext,
  waitMs: number,
): Promise<CallAnswer> {
  const jobId = job.id;
  const { signal } = request.mcpReq;
  const token = request.mcpReq._meta?.progressToken;
  const until = Date.now() + Math.min(waitMs, ctx.callBackgroundWaitMs ?? waitMs);
  const left = new Promise<null>((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  let seen = 0;
  while (ctx.callBackground && !signal.aborted) {
    const remaining = until - Date.now();
    if (remaining <= 0) break;
    let news: AttemptNews | null;
    try {
      news = await Promise.race([ctx.callBackground.watch(jobId, { waitMs: remaining, seen }), left]);
    } catch (error) {
      logFailure('gateway.tool', 'background_call_not_watched', error);
      break;
    }
    // Too large to keep, so it is given to whoever waits right now.
    if (news?.handedOver) return news.handedOver as CallAnswer;
    if (!news || news.ended) break;
    seen = news.seen;
    if (news.progress && token !== undefined) {
      request.mcpReq
        .notify({ method: 'notifications/progress', params: { progressToken: token, ...news.progress } })
        .catch(() => undefined);
    }
  }
  try {
    const found = await findJobForPrincipal(ctx.db, jobPrincipal(principal), jobId, ctx.now());
    return found.found ? await answerOf(ctx, found.job, request) : own(NO_SUCH_CALL());
  } catch (error) {
    // The call goes on whether or not its row can be read now, and the caller has to know that.
    logFailure('gateway.tool', 'background_call_not_read', error);
    return answerOf(ctx, job, request);
  }
}

/** What the caller knows the running job by. */
function namesOf({ kind, params }: Job): Record<string, unknown> {
  if (kind === WORKFLOW_RUN_JOB) return { workflow: params.workflow, runId: params.runId };
  if (kind !== CODE_RUN_JOB || params.function === undefined) return { tool: params.tool };
  return { tool: params.tool, function: params.function };
}

const RUNS_ELSEWHERE = (job: Job) =>
  jsonResult({
    status: 'running',
    ...namesOf(job),
    startedAt: new Date(job.createdAt).toISOString(),
    retryAfterSeconds: POLL_INTERVAL_MS / 1000,
    message:
      'The run was started before you signed in again, and goes on. Get its result by repeating this same request with the same idempotencyKey; that does not start it again.',
  });

const NO_SUCH_CALL = () =>
  toolError(
    'not_found',
    'There is no such call of yours',
    'Use the callId exactly as the call returned it, with the same client. A result is kept for 24 hours.',
  );

/** What the job has for its caller: the call's own answer, why there is none, or that it still runs. */
async function answerOf(ctx: GatewayContext, job: Job, request?: ServerContext): Promise<CallAnswer> {
  if (job.status === 'completed') {
    const kept = await openCallResult(ctx, job);
    return kept ?? own(lostResult());
  }
  // Code left nothing but the records of its calls.
  if (job.kind === CODE_RUN_JOB && isTerminal(job.status)) return own(await stoppedCode(ctx, job));
  const code = job.kind === CODE_RUN_JOB;
  const run = job.kind === WORKFLOW_RUN_JOB;
  if (run && (job.status === 'failed' || job.status === 'cancelled'))
    return own((await furtherRun(ctx, job)) ?? lostRun(job));
  const read = job.params.read === true;
  if (job.status === 'failed') {
    if (!read) return own(lostResult());
    return own(
      toolError(
        String(job.error?.data?.reason ?? 'internal'),
        job.error?.message ?? 'The call did not finish',
        'The tool only reads, so calling it again is safe.',
        { retryable: true },
      ),
    );
  }
  if (job.status === 'cancelled') {
    const maybe = !read && job.attempts > 0;
    return own(
      toolError(
        'cancelled',
        maybe ? 'The call was cancelled while it ran, and may have taken effect' : 'The call was cancelled',
        maybe ? 'Check whether its effect happened before making it again.' : undefined,
        maybe ? { outcome: 'unknown', retryable: false } : undefined,
      ),
    );
  }
  if (ctx.config.mcpTasksEnabled && request && clientDeclaresTasks(request)) {
    // Justified cast: a call may answer `CreateTaskResult` to a client that declared the extension.
    return own(createTaskResult(job) as unknown as CallToolResult);
  }
  return own(
    jsonResult({
      status: 'running',
      callId: job.id,
      ...namesOf(job),
      startedAt: new Date(job.createdAt).toISOString(),
      state: job.statusMessage,
      retryAfterSeconds: POLL_INTERVAL_MS / 1000,
      message:
        `The ${run || code ? 'run' : 'call'} goes on without you. Do not ${run || code ? 'start' : 'make'} it again: get its result with mcp_get_call_result and this ` +
        'callId, now or within 24 hours, even after a disconnect.',
    }),
  );
}

/**
 * A finished job's answer as its caller is handed it. The job keeps a tool's answer whole, so the
 * projection the call asked for and the cut of a very large one are applied here.
 */
export async function collected(ctx: GatewayContext, job: Job, answer: CallAnswer): Promise<CallToolResult> {
  if (job.kind !== TOOL_CALL_JOB || !answer.upstream) return answer.result;
  const call = (await openCall(ctx, job))?.call;
  const asked = call?.input.rest?.projection;
  return deliver(answer.result, {
    projection: asked ? compileProjection(asked.syntax, asked.expression) : undefined,
    cut: call ? call.cut : { repeatable: false },
  });
}

/** The kept answer of a finished call, or null when it cannot be read. */
export async function openCallResult(ctx: GatewayContext, job: Job): Promise<CallAnswer | null> {
  const sealed = job.result?.sealed;
  const kept = typeof sealed === 'string' ? await openKeptResult(ctx, job.owner, job.id, sealed) : null;
  return kept ? { result: kept.result, upstream: kept.upstream } : null;
}

async function openCall(ctx: GatewayContext, job: Job): Promise<{ call: SealedCall; principal: Principal } | null> {
  try {
    const call = (await ctx.vault.openData(
      JSON.parse(String(job.params.call)) as EncryptedCredential,
      { owner: job.owner, connectionId: BINDING },
      PURPOSE,
    )) as Partial<SealedCall> | null;
    if (call?.v !== 1 || !call.input || !call.requester || !call.invocationId) return null;
    const principal = { ...call.requester, subject: job.owner, scopes: [SCOPES.mcpInvoke], expiresAt: 0 };
    return mayDetach(principal) ? { call: call as SealedCall, principal } : null;
  } catch {
    return null;
  }
}

/** Who the records of a job are about, when the call itself cannot be read. */
export const requesterOf = (job: Job): Principal => ({
  subject: job.owner,
  clientId: job.clientId,
  scopes: [],
  expiresAt: 0,
  kind: 'system',
  ...(job.grantId ? { grantId: job.grantId } : {}),
});

/** A tool call in the background. Only a read is made again after an interruption. */
export function toolCallKind(gateway: GatewayContext): JobKind {
  return {
    kind: TOOL_CALL_JOB,
    long: true,
    idempotent: (job) => job.params.read === true,
    maxAttempts: 2,
    // The call's own deadline comes first, so its record and its answer say what happened.
    timeoutMs: BACKGROUND_CALL_TIMEOUT_MS + MINUTE_MS,
    async visible(job) {
      return job.target !== null && (await gateway.connections.get(job.owner, job.target)) !== null;
    },
    async run(job, signal, { report, handOver }) {
      const late = gateway.now() - job.createdAt > CALL_START_WINDOW_MS;
      const opened = late ? null : await openCall(gateway, job);
      let result: CallToolResult;
      if (opened === null) {
        result = toolError(
          'unavailable',
          late ? 'The gateway could not make this call in time' : 'The gateway could not read this call',
          job.attempts > 1
            ? 'It was interrupted before. The tool only reads, so calling it again is safe.'
            : 'Nothing was sent upstream; make the call again.',
          { retryable: true },
        );
      } else {
        const { call, principal } = opened;
        try {
          result = await invokeTool(
            serviceScopedContext(gateway, principal),
            principal,
            call.input,
            detachedRequest(signal, report),
            {
              // The request that made the call was already counted.
              limitConsumed: true,
              invocationId: call.invocationId,
              detached: true,
              ...(call.alias === undefined ? {} : { alias: call.alias }),
            },
          );
        } catch (error) {
          logFailure('gateway.tool', 'background_call_failed', error, { invocationId: call.invocationId });
          result = lostResult();
        }
      }
      const upstream = isUpstreamAnswer(result);
      if (isTooLargeToKeep(result)) handOver({ result, upstream } satisfies CallAnswer);
      return {
        sealed: await sealKeptResult(gateway, job.owner, job.id, result, upstream),
        isError: result.isError === true,
      };
    },
    async interrupted(job) {
      const opened = await openCall(gateway, job);
      const idempotencyKey = opened?.call.input.idempotencyKey;
      if (opened && idempotencyKey !== undefined) {
        const { invocationId } = opened.call;
        // So a repeat under its key hears at once that nobody knows, instead of that it still runs.
        await loseKey(gateway.db, {
          owner: job.owner,
          clientId: job.clientId,
          idempotencyKey,
          invocationId,
        }).catch((error) =>
          logFailure('gateway.tool', 'call_key_not_settled', error, { connectionId: job.target ?? '' }),
        );
      }
      await gateway.audit.record(opened?.principal ?? requesterOf(job), {
        action: 'gateway.tool.invoke',
        outcome: 'error',
        target: `${job.target}/${job.params.tool}`,
        detail: {
          connectionId: job.target ?? '',
          tool: String(job.params.tool),
          code: 'outcome_unknown',
          outcomeUnknown: true,
          background: 'true',
          ...(opened ? { invocationId: opened.call.invocationId } : {}),
        },
      });
    },
  };
}

/** The call a person approved, sent by the gateway (ADR 0053), when it may take longer than a decision. */
export function approvedCallKind(gateway: GatewayContext): JobKind {
  const approvalOf = (job: Job) => String(job.params.approvalId);
  return {
    kind: APPROVED_CALL_JOB,
    long: true,
    idempotent: false,
    maxAttempts: 1,
    timeoutMs: BACKGROUND_CALL_TIMEOUT_MS + MINUTE_MS,
    visible: async () => true,
    async run(job, signal, { report }) {
      // The approval stays the agent's to use; the gateway sends nothing long after the decision.
      if (gateway.now() - job.createdAt > CALL_START_WINDOW_MS) return { sent: false };
      const sent = await runApprovedCall(gateway, job.owner, approvalOf(job), { signal, report });
      return { sent: sent !== null };
    },
    async interrupted(job) {
      const kept = await sealKeptResult(gateway, job.owner, approvalOf(job), lostResult(), false);
      await gateway.approvals.keepResult(job.owner, approvalOf(job), kept, 'unknown');
    },
  };
}

/**
 * Send the call a person just approved in the background and wait a moment for it. Null when it cannot
 * run there, and the decision's own request has to send it.
 */
export async function runApprovedInBackground(
  ctx: GatewayContext,
  principal: Principal,
  approval: Approval,
): Promise<{ approval: Approval | null } | null> {
  if (!ctx.callBackground) return null;
  try {
    // Only the agent can send this one.
    if ((await ctx.approvals.sealedCall(principal.subject, approval.id)) === null) return { approval: null };
    const created = await createJob(
      ctx.db,
      {
        principal: jobPrincipal(principal),
        requiredScope: SCOPES.mcpManage,
        kind: APPROVED_CALL_JOB,
        target: approval.connectionId,
        params: { approvalId: approval.id },
        origin: 'rest',
        ttlMs: CALL_TTL_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
        statusMessage: 'Running',
        maxActivePerOwner: MAX_BACKGROUND_CALLS,
      },
      ctx.now(),
    );
    if (!created.ok) return null;
    // Started twice, the call is still sent once: its approval is used up by the first.
    await ctx.callBackground.start(created.job.id);
    const until = Date.now() + DECISION_WAIT_MS;
    for (let seen = 0; ; ) {
      const waitMs = until - Date.now();
      if (waitMs <= 0) break;
      const news = await ctx.callBackground.watch(created.job.id, { waitMs, seen });
      if (news.ended) break;
      seen = news.seen;
    }
    return { approval: await ctx.approvals.get(principal.subject, approval.id) };
  } catch (error) {
    logFailure('gateway.approval', 'approved_call_not_in_background', error, { approvalId: approval.id });
    return null;
  }
}

/** `mcp_get_call_result`: come back for a call that went on without its caller, or stop it. */
export function registerCallResultTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  server.registerTool(
    'mcp_get_call_result',
    {
      title: 'Get the result of a long call',
      description:
        'Get the result of a call or run that answered {status:"running", callId}. Waits up to 20 seconds; if the call ' +
        'still runs it says so, and you ask again. cancel stops it.',
      inputSchema: z
        .object({
          callId: z.string().min(1).max(128),
          cancel: z.boolean().optional().describe('Stop the call; what it already did stays done'),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ callId, cancel }, request) =>
      guarded(async () => {
        const ctx = await load();
        const found = await findJobForPrincipal(ctx.db, jobPrincipal(principal), callId, ctx.now());
        if (!found.found || !hasCallResult(found.job.kind)) return NO_SUCH_CALL();
        const { job } = found;
        const runner = gatewayJobRunner(ctx);
        if (!(await runner.kinds.get(job.kind)?.visible(job))) return NO_SUCH_CALL();
        if (cancel && !isTerminal(job.status)) {
          const left = await runner.cancel(job.id);
          await ctx.audit.record(principal, {
            action: 'gateway.job.cancel',
            outcome: 'success',
            target:
              job.kind === TOOL_CALL_JOB
                ? `${job.target}/${job.params.tool}`
                : String(job.target ?? job.params.codeRun),
          });
          if (left && isTerminal(left.status)) return collected(ctx, left, await answerOf(ctx, left));
          return collected(ctx, job, await awaitCall(ctx, principal, left ?? job, request, CANCEL_WAIT_MS));
        }
        return collected(ctx, job, await comeBack(ctx, principal, job, request));
      }),
  );
}

/** Start a call whose runtime stopped again; the claim is fenced, so a duplicate does nothing. */
export function resumeCall(ctx: GatewayContext, jobId: string): void {
  const started = ctx.callBackground?.start(jobId).catch((error: unknown) => {
    logFailure('gateway.tool', 'background_call_not_started', error);
  });
  if (started) ctx.background?.(started);
}

/** Most interrupted calls one pass takes up. */
const RESUME_BATCH = 20;

/**
 * Take up the calls a stopped process left behind: a read is made again, a write is recorded as unknown.
 * For a process that runs its calls itself; a Durable Object is woken again by its own alarm.
 */
export async function resumeAbandonedCalls(ctx: GatewayContext): Promise<void> {
  for (const { id, cancelled } of await abandonedCalls(ctx.db, ctx.now(), RESUME_BATCH)) {
    if (!cancelled) resumeCall(ctx, id);
    else {
      // One that fails is tried again by the next run.
      await gatewayJobRunner(ctx)
        .execute(id)
        .catch((error: unknown) => logFailure('gateway.tool', 'cancelled_call_not_settled', error));
    }
  }
}
