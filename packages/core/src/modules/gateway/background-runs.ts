import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import { enterpriseScopedContext } from '../../enterprise/ema-scope.js';
import { logFailure } from '../../observability/log-line.js';
import { argsDigest } from '../../policy/approvals.js';
import { JOB_HEARTBEAT_MS, type JobKind, JobPaused } from '../../tasks/job-runner.js';
import {
  createJob,
  findJobByKey,
  type Job,
  type NewJob,
  newJobId,
  WORKFLOW_RUN_JOB,
  withdrawJob,
} from '../../tasks/job-store.js';
import { toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import {
  awaitCall,
  CALL_TTL_MS,
  CALL_WAIT_MS,
  comeBack,
  mayDetach,
  POLL_INTERVAL_MS,
  type Requester,
  requesterFields,
} from './background-calls.js';
import { jobPrincipal } from './catalog-refresh-jobs.js';
import type { GatewayContext } from './context.js';
import { detachedRequest } from './detached-request.js';
import { isTooLargeToKeep, sealKeptResult } from './held-call.js';
import { MAX_BACKGROUND_CALLS, MINUTE_MS } from './limits.js';
import { runBudgetFor } from './run-budget.js';
import { serviceScopedContext } from './service-access.js';
import { MAX_WORKFLOW_STEPS } from './workflow-limits.js';
import { continueWorkflow, endCancelledRun, type RunAttempt } from './workflow-runner.js';

/**
 * Workflow runs that outlive the request that started them (ADR 0065). The run is a durable job in the
 * same place as a long tool call (ADR 0064). It works in attempts: each carries the run on from its last
 * checkpoint, and gives it back between two entries while there is still time to store where it stands.
 *
 * The job carries who started the run, never a token. Its authority is `mcp:invoke` for that client,
 * ends with the run's deadline, and is asked for again before every entry.
 */

/** One attempt ends before the 15 minutes a Durable Object's alarm has. */
const ATTEMPT_TIMEOUT_MS = 14 * MINUTE_MS;
/** No entry starts in an attempt unless its longest step ends by then; the rest stores how it went. */
const ATTEMPT_WORK_MS = 13 * MINUTE_MS;
/** Twice what a run needs whose every step takes an attempt of its own, so only a crash loop meets it. */
const MAX_ATTEMPTS = 2 * MAX_WORKFLOW_STEPS;
/**
 * D1 queries of one attempt apart from its steps, and of one call of a step with its record, pinned in
 * `gateway-background-runs.test.ts`. Each alarm of a Durable Object has its own allowance, so an attempt
 * that nears the plan's leaves the rest of the run to the next one.
 */
export const RUN_ATTEMPT_QUERIES = 10;
export const RUN_STEP_QUERIES = 14;

const PURPOSE = 'gateway.background_run';
const BINDING = 'background-run';

/** Who started the run, as its job keeps it, sealed. */
interface SealedRun {
  v: 1;
  requester: Requester & Pick<Principal, 'enterprise'>;
}

/**
 * Whether a run of this principal can go on without its token. Unlike a single call, a run asks before
 * every entry whether an organization's grant is still live, so an organization's client can too.
 */
export const mayDetachRun = (principal: Principal): boolean => mayDetach(principal) || principal.kind === 'enterprise';

export interface BackgroundRun {
  runId: string;
  workflow: { id: string; name: string; revision: number };
  resumed: boolean;
  /** Makes starting it repeatable: the same key and inputs name the same run for 24 hours. */
  key?: { name: string; inputs: Record<string, unknown> } | undefined;
  /**
   * Store the run with its first checkpoint, once its job exists and before anything runs it. An answer
   * means that it cannot run.
   */
  store(): Promise<CallToolResult | null>;
}

/** The caller's answer, or whether the run was stored, when the request has to carry it out itself. */
export type HandedOver = { answer: CallToolResult } | { stored: boolean };

/** Hand a run to the background and wait a little for it. */
export async function runInTheBackground(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  run: BackgroundRun,
): Promise<HandedOver> {
  const background = ctx.callBackground;
  if (!background || !mayDetachRun(principal)) return { stored: false };
  const { workflow } = run;
  const about =
    run.key &&
    (await argsDigest({ workflow: workflow.id, revision: workflow.revision, inputs: run.key.inputs, run: 'workflow' }));
  const earlier = async (): Promise<HandedOver | null> => {
    if (!run.key) return null;
    const job = await findJobByKey(ctx.db, jobPrincipal(principal), run.key.name, ctx.now());
    if (!job) return null;
    if (job.kind !== WORKFLOW_RUN_JOB || job.params.about !== about) return { answer: KEY_CONFLICT() };
    return { answer: (await comeBack(ctx, principal, job, request)).result };
  };
  const before = await earlier();
  if (before) return before;
  const id = newJobId();
  const sealed: SealedRun = {
    v: 1,
    requester: {
      ...requesterFields(principal),
      ...(principal.enterprise === undefined ? {} : { enterprise: principal.enterprise }),
    },
  };
  const wanted: NewJob = {
    id,
    principal: jobPrincipal(principal),
    requiredScope: SCOPES.mcpInvoke,
    kind: WORKFLOW_RUN_JOB,
    target: workflow.id,
    params: {
      runId: run.runId,
      workflow: workflow.name,
      resumed: run.resumed,
      ...(about === undefined ? {} : { about }),
      run: JSON.stringify(
        await ctx.vault.sealData(sealed, { owner: principal.subject, connectionId: BINDING }, PURPOSE),
      ),
    },
    ...(run.key ? { idempotencyKey: run.key.name } : {}),
    origin: 'mcp',
    ttlMs: CALL_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    statusMessage: 'Running',
    maxActivePerOwner: MAX_BACKGROUND_CALLS,
  };
  let stored = false;
  /** Whether the job is certain never to run, so that the request may carry the run out. */
  const takeBack = async () => {
    try {
      return await withdrawJob(ctx.db, id, ctx.now());
    } catch (error) {
      logFailure('gateway.workflow', 'background_run_not_withdrawn', error, { jobId: id });
      return false;
    }
  };
  let job: Job;
  try {
    const created = await createJob(ctx.db, wanted, ctx.now());
    if (!created.ok) {
      // The same key came in twice at once: the other one has the run.
      if (created.reason === 'idempotency_conflict') return (await earlier()) ?? { answer: KEY_CONFLICT() };
      // Without its job the key would protect nothing.
      return run.key ? { answer: TOO_MANY() } : { stored };
    }
    job = created.job;
  } catch (error) {
    logFailure('gateway.workflow', 'background_run_not_stored', error, { jobId: id });
    // Nobody was handed the job's id, and only that starts it.
    await takeBack();
    return run.key ? { answer: NOT_STARTED() } : { stored };
  }
  try {
    const refusal = await run.store();
    if (refusal) {
      await takeBack();
      return { answer: refusal };
    }
    stored = true;
  } catch (error) {
    await takeBack();
    throw error;
  }
  try {
    await background.start(id);
  } catch (error) {
    logFailure('gateway.workflow', 'background_run_not_started', error, { jobId: id });
    // One that did start goes on, and one nobody can tell about is not carried out twice.
    if (await takeBack()) {
      if (!run.key) return { stored };
      await endCancelledRun(ctx, principal, run.runId, 'not_started');
      return { answer: NOT_STARTED() };
    }
  }
  return { answer: (await awaitCall(ctx, principal, job, request, CALL_WAIT_MS)).result };
}

const KEY_CONFLICT = () =>
  toolError(
    'idempotency_conflict',
    'This idempotencyKey already stands for another call',
    'Use a new idempotencyKey for a new run, or repeat the first one exactly.',
  );

const TOO_MANY = () =>
  toolError(
    'too_many_calls',
    `You already have ${MAX_BACKGROUND_CALLS} calls and runs in the background`,
    'Nothing ran. Wait for one to end, then start the run again with the same idempotencyKey.',
    { retryable: true },
  );

const NOT_STARTED = () =>
  toolError('unavailable', 'The gateway could not store this run', 'Nothing ran; start it again shortly.', {
    retryable: true,
  });

/** Who the run acts for, or null when it cannot be read any more. */
async function requesterOf(ctx: GatewayContext, job: Job): Promise<Principal | null> {
  try {
    const run = (await ctx.vault.openData(
      JSON.parse(String(job.params.run)) as EncryptedCredential,
      { owner: job.owner, connectionId: BINDING },
      PURPOSE,
    )) as Partial<SealedRun> | null;
    if (run?.v !== 1 || !run.requester) return null;
    // Its deadline ends it; nothing here outlives that.
    const principal = { ...run.requester, subject: job.owner, scopes: [SCOPES.mcpInvoke], expiresAt: 0 };
    return mayDetachRun(principal) ? principal : null;
  } catch {
    return null;
  }
}

/** Whether an attempt has the time, and the queries, for more; what it says yes to counts as used. */
function attemptRoom(gateway: GatewayContext): Pick<RunAttempt, 'until' | 'takes'> {
  const startedAt = Date.now();
  const until = startedAt + ATTEMPT_WORK_MS;
  // Only a process that keeps its own background (Node) has no limit per invocation.
  const queries = gateway.callBackground
    ? Number.POSITIVE_INFINITY
    : runBudgetFor(gateway.config.scheduledRunBudget).queries;
  let used = 0;
  return {
    until,
    takes(calls, ms) {
      const at = Date.now() + ms;
      const beats = Math.ceil((at - startedAt) / JOB_HEARTBEAT_MS);
      const cost = RUN_ATTEMPT_QUERIES + (used + calls) * RUN_STEP_QUERIES + beats;
      // An attempt that did nothing would leave the same work to the next one.
      if (used > 0 && (at > until || cost > queries)) return false;
      used += calls;
      return true;
    },
  };
}

const systemOf = (job: Job): Principal => ({
  subject: job.owner,
  clientId: job.clientId,
  scopes: [],
  expiresAt: 0,
  kind: 'system',
  ...(job.grantId ? { grantId: job.grantId } : {}),
});

/** A workflow run in the background. The run itself knows after an interruption what may be repeated. */
export function workflowRunKind(gateway: GatewayContext): JobKind {
  const runIdOf = (job: Job) => String(job.params.runId);
  return {
    kind: WORKFLOW_RUN_JOB,
    long: true,
    idempotent: true,
    maxAttempts: MAX_ATTEMPTS,
    timeoutMs: ATTEMPT_TIMEOUT_MS,
    visible: async () => true,
    async run(job, signal, { report, handOver }) {
      const room = attemptRoom(gateway);
      const principal = await requesterOf(gateway, job);
      if (!principal) {
        await endCancelledRun(gateway, systemOf(job), runIdOf(job), 'internal_error');
        throw new Error('the run cannot be read');
      }
      const ctx = await enterpriseScopedContext(serviceScopedContext(gateway, principal), principal);
      const result = await continueWorkflow(ctx, principal, detachedRequest(signal), {
        runId: runIdOf(job),
        attempt: job.attempts,
        resumed: job.params.resumed === true,
        ...room,
        report,
      });
      if (result === null) throw new JobPaused();
      if (isTooLargeToKeep(result)) handOver({ result, upstream: false });
      return {
        sealed: await sealKeptResult(gateway, job.owner, job.id, result, false),
        isError: result.isError === true,
      };
    },
    async cancelled(job) {
      await endCancelledRun(gateway, (await requesterOf(gateway, job)) ?? systemOf(job), runIdOf(job), 'cancelled');
    },
  };
}
