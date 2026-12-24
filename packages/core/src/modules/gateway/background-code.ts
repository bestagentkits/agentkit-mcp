import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import { BACKGROUND_RETRY_MS } from '../../codemode/run-admission.js';
import type { GatewayConfig } from '../../config.js';
import { logFailure } from '../../observability/log-line.js';
import { argsDigest } from '../../policy/approvals.js';
import { JOB_HEARTBEAT_MS, type JobKind, type JobProgress } from '../../tasks/job-runner.js';
import { CALL_START_WINDOW_MS, CODE_RUN_JOB, findRunByKey, freeKey, type Job } from '../../tasks/job-store.js';
import { toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import {
  CALL_WAIT_MS,
  comeBack,
  detach,
  mayDetach,
  type Requester,
  requesterFields,
  requesterOf,
} from './background-calls.js';
import { jobPrincipal } from './catalog-refresh-jobs.js';
import { CODE_CALL_FETCHES, codeRunCallLimit, MAX_CODE_CALLS } from './code-mode-broker.js';
import { runCode } from './code-run.js';
import { endedBeforeItsCalls, recordCutOff, stoppedCode } from './code-run-record.js';
import type { GatewayContext } from './context.js';
import { detachedRequest } from './detached-request.js';
import { callFunction, type FunctionCall, functionToCall } from './function-call.js';
import { isTooLargeToKeep, sealKeptResult } from './held-call.js';
import { CALL_MAX_REDIRECTS, MAX_BACKGROUND_CALLS, MAX_BACKGROUND_CODE_MS, MINUTE_MS } from './limits.js';
import { type RunCost, runBudgetFor, UNBOUNDED_RUN_BUDGET } from './run-budget.js';
import { serviceScopedContext } from './service-access.js';
import { sleep } from './workflow-runner.js';

/**
 * Code Mode runs and function calls that outlive the request that started them (ADR 0067). Each is one
 * durable job in the place of a long tool call (ADR 0064), carried out in one attempt: what code did lives
 * in its interpreter, so an attempt that is cut off is never made again. Its answer then names the calls
 * the run had made.
 */

/**
 * Longest it tries: what the 15 minutes of a Durable Object's alarm leave, and in a process, where a
 * person's long runs take turns, as long as a call may wait to start.
 */
const roomWaitMs = (gateway: GatewayContext) => (inProcess(gateway) ? CALL_START_WINDOW_MS : 2 * MINUTE_MS);
/** The run's own limit comes first, so its record and its answer say what happened. */
const attemptMs = (gateway: GatewayContext) => roomWaitMs(gateway) + MAX_BACKGROUND_CODE_MS + MINUTE_MS;
/** Where a job runs: only a process that keeps its own background (Node) has no limit per invocation. */
const inProcess = (gateway: GatewayContext) => gateway.callBackground !== undefined;
/** D1 queries of a run in the background apart from its calls; pinned in `gateway-background-code.test.ts`. */
export const CODE_ATTEMPT_QUERIES = 10;

const PURPOSE = 'gateway.background_code';
const BINDING = 'background-code';

/** What the run is asked to do. */
export type CodeWork =
  | { tool: 'mcp_run_code'; input: { code: string; timeoutMs: number } }
  | { tool: 'mcp_call_function'; input: FunctionCall };

/** The run as its job keeps it, sealed. */
interface SealedCode {
  v: 1;
  requester: Requester;
  work: CodeWork;
}

/** What a run that is carried out in the background has there. */
export interface BackgroundTurn {
  /** For the whole run, within what its runtime has. */
  budget: RunCost;
  /** Wait a little for a sandbox to become free; false when it waited long enough. */
  waitForRoom(): Promise<boolean>;
  /** Stream resumes left to all calls of the run, beyond the requests each is counted with. */
  resumes: { left: number };
  /** The run ended before its code ran. */
  nothingRan(): void;
  /** Note that the code makes another call, and tell whoever waits. */
  called(): void;
  /** Calls the code made so far. */
  readonly calls: number;
}

/**
 * Whether code of this principal can go on without its request. On Workers Free it stays there: the
 * upkeep of a long job takes more of an invocation's database queries than it leaves to the code.
 */
export const mayDetachCode = (config: GatewayConfig, principal: Principal, inProcess: boolean): boolean =>
  config.backgroundCallsEnabled && mayDetach(principal) && (inProcess || config.scheduledRunBudget === 'paid');

/** What an `idempotencyKey` of a run stands for. */
export interface CodeKey {
  name: string;
  about: string;
}

export const codeKey = async (name: string, work: CodeWork): Promise<CodeKey> => ({
  name,
  about: await argsDigest({ tool: work.tool, input: JSON.parse(JSON.stringify(work.input)) }),
});

/** The answer of the run this key started, once it is there; null when the key is new. */
export async function codeOfKey(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  key: CodeKey,
): Promise<CallToolResult | null> {
  const job = await findRunByKey(ctx.db, jobPrincipal(principal), key.name, ctx.now());
  if (!job) return null;
  if (job.kind !== CODE_RUN_JOB || job.params.about !== key.about) return KEY_CONFLICT();
  if (job.result?.ran === false || (await endedBeforeItsCalls(ctx, job))) {
    // It did nothing, so its key protects nothing any more: the repeat is the run.
    await freeKey(ctx.db, job.id);
    return null;
  }
  return (await comeBack(ctx, principal, job, request)).result;
}

const KEY_CONFLICT = () =>
  toolError(
    'idempotency_conflict',
    'This idempotencyKey already stands for another call',
    'Use a new idempotencyKey for a new run, or repeat the first one exactly.',
  );

/** For a run that needs the background and did not get it. */
export const NO_ROOM_IN_BACKGROUND = () =>
  toolError(
    'unavailable',
    'The gateway could not take this run in the background',
    `Nothing ran. You can have ${MAX_BACKGROUND_CALLS} calls and runs there at once; start it again when one has ended.`,
    { retryable: true },
  );

/** Hand a run to the background and wait a little for it. Null when it certainly will not run there. */
export async function codeInBackground(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  run: { id: string; work: CodeWork; key?: CodeKey | undefined },
): Promise<CallToolResult | null> {
  const { id, work, key } = run;
  const sealed: SealedCode = { v: 1, requester: requesterFields(principal), work };
  const answer = await detach(ctx, principal, request, {
    kind: CODE_RUN_JOB,
    target: null,
    params: {
      tool: work.tool,
      codeRun: id,
      ...(work.tool === 'mcp_call_function' ? { function: work.input.name } : {}),
      ...(key ? { about: key.about } : {}),
      call: JSON.stringify(
        await ctx.vault.sealData(sealed, { owner: principal.subject, connectionId: BINDING }, PURPOSE),
      ),
    },
    idempotencyKey: key?.name,
    invocationId: id,
    waitMs: CALL_WAIT_MS,
  });
  // The same key came in twice at once: the other one has the run.
  if (answer === 'key_taken') return (key && (await codeOfKey(ctx, principal, request, key))) || KEY_CONFLICT();
  return answer?.result ?? null;
}

async function openCode(ctx: GatewayContext, job: Job): Promise<{ work: CodeWork; principal: Principal } | null> {
  try {
    const code = (await ctx.vault.openData(
      JSON.parse(String(job.params.call)) as EncryptedCredential,
      { owner: job.owner, connectionId: BINDING },
      PURPOSE,
    )) as Partial<SealedCode> | null;
    if (code?.v !== 1 || !code.requester || !code.work) return null;
    // The run's time limit ends it; nothing here outlives that.
    const principal = { ...code.requester, subject: job.owner, scopes: [SCOPES.mcpInvoke], expiresAt: 0 };
    return mayDetach(principal) ? { work: code.work, principal } : null;
  } catch {
    return null;
  }
}

function backgroundTurn(
  gateway: GatewayContext,
  signal: AbortSignal,
  report: (progress: JobProgress) => void,
): BackgroundTurn & { ran: boolean } {
  const until = Date.now() + roomWaitMs(gateway);
  const plan = inProcess(gateway) ? UNBOUNDED_RUN_BUDGET : runBudgetFor(gateway.config.scheduledRunBudget);
  const upkeep = CODE_ATTEMPT_QUERIES + Math.ceil(attemptMs(gateway) / JOB_HEARTBEAT_MS);
  let calls = 0;
  return {
    ran: true,
    get calls() {
      return calls;
    },
    nothingRan() {
      this.ran = false;
    },
    resumes: { left: Math.floor((plan.fetches - MAX_CODE_CALLS * CODE_CALL_FETCHES) / (CALL_MAX_REDIRECTS + 1)) },
    budget: { queries: Math.max(0, plan.queries - upkeep), fetches: plan.fetches },
    async waitForRoom() {
      if (signal.aborted || Date.now() + BACKGROUND_RETRY_MS > until) return false;
      await sleep(BACKGROUND_RETRY_MS, signal);
      return !signal.aborted;
    },
    called() {
      calls += 1;
      report({ progress: calls, message: `${calls} tool calls made` });
    },
  };
}

async function carryOut(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  id: string,
  work: CodeWork,
  turn: BackgroundTurn,
): Promise<CallToolResult> {
  if (work.tool === 'mcp_run_code') {
    const { code, timeoutMs } = work.input;
    const limits = {
      timeoutMs,
      maxCalls: codeRunCallLimit(turn.budget),
      maxResultBytes: ctx.config.upstreamMaxResultBytes,
    };
    return runCode(ctx, principal, request, { runId: id, code, limits }, turn);
  }
  // Read again: the version may have been withdrawn since.
  const target = await functionToCall(ctx, principal, id, work.input);
  if (!target.ok) {
    turn.nothingRan();
    return target.refusal;
  }
  return callFunction(ctx, principal, request, { callId: id, input: work.input, found: target.found }, turn);
}

/** A Code Mode run or function call in the background, in one attempt. */
export function codeRunKind(gateway: GatewayContext): JobKind {
  return {
    kind: CODE_RUN_JOB,
    long: true,
    idempotent: false,
    maxAttempts: 1,
    timeoutMs: attemptMs(gateway),
    visible: async () => true,
    async run(job, signal, { report, handOver }) {
      const late = gateway.now() - job.createdAt > CALL_START_WINDOW_MS;
      const opened = late ? null : await openCode(gateway, job);
      const turn = backgroundTurn(gateway, signal, report);
      let result: CallToolResult;
      if (opened === null) {
        turn.nothingRan();
        result = toolError(
          'unavailable',
          late ? 'The gateway could not start this run in time' : 'The gateway could not read this run',
          'Nothing ran; start it again.',
          { retryable: true },
        );
      } else {
        const { work, principal } = opened;
        try {
          result = await carryOut(
            serviceScopedContext(gateway, principal),
            principal,
            detachedRequest(signal),
            String(job.params.codeRun),
            work,
            turn,
          );
        } catch (error) {
          logFailure('gateway.code', 'background_code_failed', error, { jobId: job.id });
          result = await stoppedCode(gateway, job);
        }
      }
      if (isTooLargeToKeep(result)) handOver({ result, upstream: false });
      return {
        sealed: await sealKeptResult(gateway, job.owner, job.id, result, false),
        isError: result.isError === true,
        ran: turn.ran,
      };
    },
    async interrupted(job) {
      await recordCutOff(gateway, (await openCode(gateway, job))?.principal ?? requesterOf(job), job);
    },
  };
}
