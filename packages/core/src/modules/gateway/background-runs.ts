import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import { enterpriseScopedContext } from '../../enterprise/ema-scope.js';
import { logFailure } from '../../observability/log-line.js';
import { argsDigest } from '../../policy/approvals.js';
import { JOB_HEARTBEAT_MS, type JobKind, JobPaused } from '../../tasks/job-runner.js';
import {
  createJob,
  findJobForPrincipal,
  findRunByKey,
  freeKey,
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
import {
  continueWorkflow,
  endLeftRun,
  NOT_BEGUN_WAIT_MS,
  type RunAttempt,
  recordedAnswer,
  sleep,
} from './workflow-runner.js';
import { getRunToCarryOn, type RunToCarryOn } from './workflow-store.js';

/**
 * Workflow runs that outlive the request that started them (ADR 0066). The run is a durable job in the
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
 * D1 queries of one attempt apart from its steps, and at most of one call of a step: for an organization's
 * client, with its record and with the renewal of its connection's sign-in. Pinned in
 * `gateway-background-runs.test.ts` and `gateway-ema.test.ts`. Each alarm of a Durable Object has its own allowance, so an attempt
 * leaves what may not fit in the plan's to the next one; on Workers Free that is every entry but its first.
 */
export const RUN_ATTEMPT_QUERIES = 10;
export const RUN_STEP_QUERIES = 26;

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
  key?: RunKey | undefined;
  /**
   * Store the run with its first checkpoint, once its job exists and before anything runs it. An answer
   * means that it cannot run, and that nothing was stored.
   */
  store(jobId: string): Promise<CallToolResult | null>;
  /** Make it as if `store` had not been, for a job that never ran. */
  undo(jobId: string): Promise<void>;
}

/** What an `idempotencyKey` stands for. */
export interface RunKey {
  name: string;
  /** Digest of what it was first used for. */
  about: string;
}

export const runKey = async (
  { id, revision }: { id: string; revision: number },
  name: string,
  inputs: Record<string, unknown>,
): Promise<RunKey> => ({ name, about: await argsDigest({ workflow: id, revision, inputs }) });

/** The answer of the run this key started, once it is there; null when the key is new. */
export async function runOfKey(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  key: RunKey,
): Promise<CallToolResult | null> {
  const job = await findRunByKey(ctx.db, jobPrincipal(principal), key.name, ctx.now());
  if (!job) return null;
  if (job.kind !== WORKFLOW_RUN_JOB || job.params.about !== key.about) return KEY_CONFLICT();
  if (job.status === 'cancelled' && job.attempts === 0) {
    // Nothing ran, so the key protects nothing any more.
    await freeKey(ctx.db, job.id);
    return null;
  }
  const run = await getRunToCarryOn(ctx.db, principal.subject, String(job.params.runId));
  // Resumed after an approval, the run went on as a later job, or in the request that resumed it.
  if (run && run.jobId !== job.id) {
    return (await comeBackToRun(ctx, principal, request, run, true)) ?? recordedAnswer(ctx, principal.subject, run);
  }
  return (
    (run && (await comeBackToRun(ctx, principal, request, run, true))) ??
    (await comeBack(ctx, principal, job, request)).result
  );
}

/** The answer of a run by its latest job, once it is there; null when it has none, or not this client's. */
export async function comeBackToRun(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  run: RunToCarryOn,
  /** The caller named the run by its key, which holds under every sign-in of its client. */
  byKey = false,
): Promise<CallToolResult | null> {
  if (run.jobId === null) return null;
  const found = await findJobForPrincipal(ctx.db, jobPrincipal(principal), run.jobId, ctx.now(), byKey);
  if (!found.found || found.job.kind !== WORKFLOW_RUN_JOB || found.job.params.runId !== run.id) return null;
  return (await comeBack(ctx, principal, found.job, request)).result;
}

/**
 * Hand a run to the background and wait a little for it. Null when it was not taken there and certainly will
 * not run there: nothing is stored of it, and the request may carry it out itself.
 */
export async function runInTheBackground(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  run: BackgroundRun,
): Promise<CallToolResult | null> {
  const background = ctx.callBackground;
  if (!background || !mayDetachRun(principal)) return null;
  const { workflow, key } = run;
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
      ...(key ? { about: key.about } : {}),
      run: JSON.stringify(
        await ctx.vault.sealData(sealed, { owner: principal.subject, connectionId: BINDING }, PURPOSE),
      ),
    },
    ...(key ? { idempotencyKey: key.name } : {}),
    origin: 'mcp',
    ttlMs: CALL_TTL_MS,
    pollIntervalMs: POLL_INTERVAL_MS,
    statusMessage: 'Running',
    maxActivePerOwner: MAX_BACKGROUND_CALLS,
  };
  /** Whether the job is certain never to run, so that the request may carry the run out. */
  const takeBack = async () => {
    const withdraw = () => withdrawJob(ctx.db, id, ctx.now());
    try {
      return await withdraw();
    } catch (error) {
      logFailure('gateway.workflow', 'background_run_not_withdrawn', error, { jobId: id });
    }
    try {
      if (await withdraw()) return true;
      // The first time may have counted.
      const found = await findJobForPrincipal(ctx.db, jobPrincipal(principal), id, ctx.now());
      return found.found && found.job.status === 'cancelled' && found.job.attempts === 0;
    } catch {
      return false;
    }
  };
  /** The same with the run stored for it; when that fails, the run ends with its deadline. */
  const undo = async () => {
    if (!(await takeBack())) return false;
    await run.undo(id).catch(() => run.undo(id));
    return true;
  };
  let job: Job;
  try {
    const created = await createJob(ctx.db, wanted, ctx.now());
    if (!created.ok) {
      // The same key came in twice at once: the other one has the run.
      if (created.reason === 'idempotency_conflict') {
        return (key && (await runOfKey(ctx, principal, request, key))) || KEY_CONFLICT();
      }
      // Without its job the key would protect nothing.
      return key ? TOO_MANY() : null;
    }
    job = created.job;
  } catch (error) {
    logFailure('gateway.workflow', 'background_run_not_stored', error, { jobId: id });
    // Nobody was handed the job's id, and only that starts it.
    await takeBack();
    return key ? NOT_STARTED() : null;
  }
  try {
    const refusal = await run.store(id);
    // A job that cannot be taken back was stopped before the run could be stored.
    if (refusal) return (await takeBack()) ? refusal : NOT_BEGUN();
  } catch (error) {
    // It may be stored all the same.
    await undo();
    throw error;
  }
  try {
    await background.start(id);
  } catch (error) {
    logFailure('gateway.workflow', 'background_run_not_started', error, { jobId: id });
    // One that did start goes on, and one nobody can tell about is not carried out twice.
    if (await undo()) return key ? NOT_STARTED() : null;
  }
  return (await awaitCall(ctx, principal, job, request, CALL_WAIT_MS)).result;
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

/** The run was cancelled, or every agent stopped, while it was handed over. */
export const NOT_BEGUN = () => toolError('cancelled', 'The run was cancelled before it started', 'Nothing ran.');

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
  const leftBy = (job: Job) => ({ runId: String(job.params.runId), jobId: job.id });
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
        throw new Error('the run cannot be read');
      }
      let ctx: GatewayContext;
      try {
        ctx = await enterpriseScopedContext(serviceScopedContext(gateway, principal), principal);
      } catch (error) {
        // Nothing of the run was touched yet.
        logFailure('gateway.workflow', 'run_not_taken_up', error, { jobId: job.id });
        await sleep(NOT_BEGUN_WAIT_MS, signal);
        throw new JobPaused();
      }
      const result = await continueWorkflow(ctx, principal, detachedRequest(signal), {
        runId: String(job.params.runId),
        holder: { jobId: job.id, attempt: job.attempts },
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
    async left(job) {
      const code = job.status === 'cancelled' ? 'cancelled' : 'internal_error';
      await endLeftRun(gateway, (await requesterOf(gateway, job)) ?? systemOf(job), leftBy(job), code);
    },
  };
}
