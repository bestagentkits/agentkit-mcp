import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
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
  createJob,
  findJobForPrincipal,
  findRunningCall,
  isTerminal,
  type Job,
  TOOL_CALL_JOB,
} from '../../tasks/job-store.js';
import { clientDeclaresTasks, createTaskResult, runDetached } from '../../tasks/mcp-tasks.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { DECISION_WAIT_MS, runApprovedCall } from './approved-call.js';
import { gatewayJobRunner, jobPrincipal, pollJob } from './catalog-refresh-jobs.js';
import type { CallBackground, GatewayContext } from './context.js';
import { detachedRequest } from './detached-request.js';
import { lostResult, openKeptResult, sealKeptResult } from './held-call.js';
import { type InvokeInput, invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import { BACKGROUND_CALL_TIMEOUT_MS, DAY_MS, MAX_BACKGROUND_CALLS, MINUTE_MS } from './limits.js';
import { guarded } from './meta-shared.js';
import { serviceScopedContext } from './service-access.js';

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
const CALL_TTL_MS = DAY_MS;
/** A call not started, or not resumed, by then is not sent any more: its caller has moved on. */
const START_WINDOW_MS = 15 * MINUTE_MS;
/** Suggested wait between looks at a running call. */
const POLL_INTERVAL_MS = 5_000;
/** How long a tool counts as slow after a slow call. */
const SLOW_FOR_MS = 30 * DAY_MS;

const PURPOSE = 'gateway.background_call';
const BINDING = 'background-call';

/** The call as its job keeps it, sealed: who made it, with what, and the ids its records carry. */
interface SealedCall {
  v: 1;
  input: InvokeInput;
  requester: Pick<Principal, 'clientId' | 'kind' | 'grantId' | 'actors' | 'serviceOwner' | 'agentAccess'>;
  invocationId: string;
  alias?: string;
}

/** The background of a process that outlives its requests: Node, or the Durable Object of a call. */
export function inProcessBackground(
  runner: () => JobRunner,
  keep: ((work: Promise<unknown>) => void) | undefined,
): CallBackground {
  return {
    start: async (jobId) => runDetached(() => runner().execute(jobId), keep),
    watch: watchAttempt,
    cancel: async (jobId) => abortAttempts([jobId]),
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
  const background = ctx.callBackground;
  if (!background) return null;
  const { background: asked, ...made } = input;
  const sealed: SealedCall = {
    v: 1,
    input: made,
    requester: {
      clientId: principal.clientId,
      kind: principal.kind,
      ...(principal.grantId === undefined ? {} : { grantId: principal.grantId }),
      ...(principal.actors === undefined ? {} : { actors: principal.actors }),
      ...(principal.serviceOwner === undefined ? {} : { serviceOwner: principal.serviceOwner }),
      ...(principal.agentAccess === undefined ? {} : { agentAccess: principal.agentAccess }),
    },
    invocationId: call.invocationId,
    ...(call.alias === undefined ? {} : { alias: call.alias }),
  };
  let job: Job;
  try {
    const created = await createJob(
      ctx.db,
      {
        principal: jobPrincipal(principal),
        requiredScope: SCOPES.mcpInvoke,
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
        origin: 'mcp',
        ttlMs: CALL_TTL_MS,
        pollIntervalMs: POLL_INTERVAL_MS,
        statusMessage: 'Running',
        maxActivePerOwner: MAX_BACKGROUND_CALLS,
      },
      ctx.now(),
    );
    if (!created.ok) return null;
    job = created.job;
  } catch (error) {
    logFailure('gateway.tool', 'background_call_not_stored', error, { invocationId: call.invocationId });
    return null;
  }
  try {
    await background.start(job.id);
  } catch (error) {
    logFailure('gateway.tool', 'background_call_not_started', error, { invocationId: call.invocationId });
    // A job nobody claimed is cancelled at once and can never start; one that did start goes on.
    const left = await gatewayJobRunner(ctx).cancel(job.id);
    if (left?.status === 'cancelled' && left.attempts === 0) return null;
  }
  return awaitCall(ctx, principal, job.id, request, asked ? ASKED_WAIT_MS : CALL_WAIT_MS);
}

/** The answer of the call still running under this idempotency key, or null when none is. */
export async function runningCall(
  ctx: GatewayContext,
  principal: Principal,
  key: string,
  request: ServerContext,
): Promise<CallAnswer | null> {
  const job = await findRunningCall(ctx.db, jobPrincipal(principal), key, ctx.now());
  return job ? awaitCall(ctx, principal, job.id, request, CALL_WAIT_MS) : null;
}

/** Wait for the call to end, passing its progress on to the caller, and answer with what there is. */
async function awaitCall(
  ctx: GatewayContext,
  principal: Principal,
  jobId: string,
  request: ServerContext,
  waitMs: number,
): Promise<CallAnswer> {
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
    if (!news || news.ended) break;
    seen = news.seen;
    if (news.progress && token !== undefined) {
      request.mcpReq
        .notify({ method: 'notifications/progress', params: { progressToken: token, ...news.progress } })
        .catch(() => undefined);
    }
  }
  const found = await findJobForPrincipal(ctx.db, jobPrincipal(principal), jobId, ctx.now());
  return found.found ? answerOf(ctx, found.job, request) : own(NO_SUCH_CALL());
}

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
      tool: job.params.tool,
      startedAt: new Date(job.createdAt).toISOString(),
      state: job.statusMessage,
      retryAfterSeconds: POLL_INTERVAL_MS / 1000,
      message:
        'The call goes on without you. Do not make it again: get its result with mcp_get_call_result and this ' +
        'callId, now or within 24 hours, even after a disconnect.',
    }),
  );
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
const requesterOf = (job: Job): Principal => ({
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
    async run(job, signal, { report }) {
      const opened = gateway.now() - job.createdAt > START_WINDOW_MS ? 'late' : await openCall(gateway, job);
      let result: CallToolResult;
      if (opened === 'late' || opened === null) {
        result = toolError(
          'unavailable',
          opened === 'late' ? 'The gateway could not start this call in time' : 'The gateway could not read this call',
          'Nothing was sent upstream; make the call again.',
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
      return {
        sealed: await sealKeptResult(gateway, job.owner, job.id, result, isUpstreamAnswer(result)),
        isError: result.isError === true,
      };
    },
    async interrupted(job) {
      const opened = await openCall(gateway, job);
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
      if (gateway.now() - job.createdAt > START_WINDOW_MS) return { sent: false };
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
        'Get the result of a call that answered {status:"running", callId}. Waits up to 20 seconds; if the call ' +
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
        const runner = gatewayJobRunner(ctx);
        const found = await findJobForPrincipal(ctx.db, jobPrincipal(principal), callId, ctx.now());
        if (!found.found || found.job.kind !== TOOL_CALL_JOB) return NO_SUCH_CALL();
        if (!(await toolCallKind(ctx).visible(found.job))) return NO_SUCH_CALL();
        let { job } = found;
        if (cancel && !isTerminal(job.status)) {
          await runner.cancel(job.id);
          await ctx.audit.record(principal, {
            action: 'gateway.job.cancel',
            outcome: 'success',
            target: `${job.target}/${job.params.tool}`,
          });
          return (await awaitCall(ctx, principal, job.id, request, CANCEL_WAIT_MS)).result;
        }
        job = await pollJob(runner, job, ctx.now(), JOB_START_GRACE_MS, () => resumeCall(ctx, job.id));
        if (isTerminal(job.status)) return (await answerOf(ctx, job)).result;
        return (await awaitCall(ctx, principal, job.id, request, CALL_WAIT_MS)).result;
      }),
  );
}

/** Start a call whose runtime stopped again; the claim is fenced, so a duplicate does nothing. */
export function resumeCall(ctx: GatewayContext, jobId: string): void {
  ctx.callBackground?.start(jobId).catch((error: unknown) => {
    logFailure('gateway.tool', 'background_call_not_started', error);
  });
}
