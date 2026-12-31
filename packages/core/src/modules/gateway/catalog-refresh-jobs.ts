import type { AuthInfo, CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES, type Scope } from '../../auth/scopes.js';
import { type Principal, principalOf } from '../../auth/verifier.js';
import { swarmRunKind } from '../../swarm/job-kind.js';
import { createJobRunner, JobDeferred, type JobKind, type JobRunner } from '../../tasks/job-runner.js';
import {
  CODE_RUN_JOB,
  type CreateJobResult,
  createJob,
  findJobForPrincipal,
  hasCallResult,
  isCallJob,
  type Job,
  type JobOrigin,
  type JobPrincipal,
} from '../../tasks/job-store.js';
import { clientDeclaresTasks, createTaskResult, runInBackground, type TaskAccess } from '../../tasks/mcp-tasks.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { approvedCallKind, collected, openCallResult, resumeCall, toolCallKind } from './background-calls.js';
import { codeRunKind } from './background-code.js';
import { workflowRunKind } from './background-runs.js';
import { stoppedTask } from './code-run-record.js';
import type { GatewayContext } from './context.js';
import { diagnosticsExportKind } from './diagnostics-export.js';
import { lostResult } from './held-call.js';
import { enabledServer, guarded, isToolResult, ServerRef } from './meta-shared.js';
import { refuseStopped } from './owner-stop.js';
import { auditRateLimited, rateLimitedToolResult } from './rate-limit.js';
import { connectionWarnings, withRenewal } from './rest-connections.js';
import type { RunCost } from './run-budget.js';
import {
  SCHEDULED_CONNECTION_QUERIES,
  SCHEDULED_EVENT_QUERIES,
  SCHEDULED_MAX_RESPONSE_BYTES,
  SCHEDULED_REFRESH_DEFAULTS,
  scheduledConnectionCost,
} from './scheduled-refresh.js';
import { storedHostConnection } from './service-access.js';
import {
  auditRefresh,
  BUDGET_EXCEEDED,
  isRenewalBusy,
  type OpFailure,
  RENEWAL_BUSY_RETRY_AFTER_S,
  refreshConnection,
  SCHEDULED_TOO_LARGE,
} from './upstream-ops.js';
import { connectionView } from './views.js';

/** The job kind of a catalog refresh (upstream discovery). */
export const CATALOG_REFRESH_JOB = 'catalog_refresh';
/** Every job kind the management API can create. */
export const JOB_KINDS = [CATALOG_REFRESH_JOB] as const;

/** Most unexpired `working` jobs one owner may hold; a creation past it is refused. */
export const MAX_ACTIVE_JOBS_PER_OWNER = 5;
/** How long a job and its result are kept from creation (the task's `ttlMs`). */
export const JOB_TTL_MS = 60 * 60 * 1000;
/** Suggested wait between status polls of a running catalog refresh. */
export const REFRESH_POLL_INTERVAL_MS = 2_000;
/** Deadline of one catalog refresh attempt, connect plus every list. */
export const REFRESH_JOB_TIMEOUT_MS = 60_000;
/** Attempts of a catalog refresh interrupted by a runtime stop before it gives up. */
const REFRESH_MAX_ATTEMPTS = 3;
/** Upstream deadline inside one attempt, leaving the rest for an OAuth renewal and the writes. */
const REFRESH_UPSTREAM_TIMEOUT_MS = 30_000;

/**
 * Worst case of the scheduled run's job upkeep batch (expire, settle cancellations, purge), each
 * of its 3 statements counted as a query.
 */
export const JOB_MAINTENANCE_COST: RunCost = { queries: 3, fetches: 0 };

/**
 * Worst case of resuming one abandoned catalog refresh job inside a scheduled run: the query for a
 * recoverable job, the claim, the connection read and the settlement (or release) next to what a
 * scheduled connection refresh costs at worst. A bounded attempt keeps to the scheduled request,
 * redirect and byte limits, so its fetches are a scheduled connection's; its catalog read, catalog
 * batch, connection update, bookkeeping and audit row match the scheduled refresh's, and its
 * renewal has the same lease waits and compare-and-swap rounds. Catalog refreshes are the only job
 * kind a scheduled run resumes: a diagnostics export takes a single attempt, so the bounded
 * recovery query never selects it. A costlier resumable kind must raise this.
 */
export const JOB_RECOVERY_COST: RunCost = {
  queries: 1 + 1 + 1 + 1 + SCHEDULED_CONNECTION_QUERIES,
  fetches: scheduledConnectionCost().fetches,
};

/**
 * {@link JOB_RECOVERY_COST}, plus the statements of the event a resumed refresh may commit when
 * `events` are on ({@link SCHEDULED_EVENT_QUERIES}).
 */
export function jobRecoveryCost(events: boolean): RunCost {
  return events
    ? { queries: JOB_RECOVERY_COST.queries + SCHEDULED_EVENT_QUERIES, fetches: JOB_RECOVERY_COST.fetches }
    : JOB_RECOVERY_COST;
}

/** Idempotency keys: 1 to 128 visible ASCII characters. */
export const IdempotencyKey = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[\x21-\x7e]+$/)
  .describe('Reuse the same key to retry a creation safely: the same principal gets the first job back');

/** The principal a job is bound to: token subject, client and grant. */
export function jobPrincipal(principal: Principal): JobPrincipal {
  return { owner: principal.subject, clientId: principal.clientId, grantId: principal.grantId ?? null };
}

/**
 * A principal for the audit trail of a job run. The run has no live token (it may resume in
 * another runtime), so it is the gateway acting for the job's owner (`system`), with the client and
 * grant that created the job.
 */
function auditPrincipal(job: Job): Principal {
  return {
    subject: job.owner,
    clientId: job.clientId,
    scopes: [],
    expiresAt: 0,
    kind: 'system',
    ...(job.grantId ? { grantId: job.grantId } : {}),
  };
}

/**
 * Whether a bounded attempt that failed this way is given back rather than settled: the scheduled
 * limits stopped it, another runtime is renewing its grant, or its OAuth grant needs a renewal.
 */
function boundedDeferral(connection: UpstreamConnection, failure: OpFailure): boolean {
  if (failure.code === BUDGET_EXCEEDED.code || failure.code === SCHEDULED_TOO_LARGE.code) return true;
  if (isRenewalBusy(failure)) return true;
  return failure.code === 'auth_required' && connection.authType === 'oauth';
}

/** How long after a successful refresh an agent's refresh of the same connection answers without one. */
export const REFRESH_COOLDOWN_MS = 30_000;

/**
 * How much later than `lastRefreshedAt` the store may stamp `updatedAt` for the refresh's own write.
 * A later `updatedAt` means the connection changed after its catalog was read (a new credential, a
 * recorded failure, a status change), so the cooldown no longer applies.
 */
const REFRESH_WRITE_SLACK_MS = 1_000;

/**
 * The answer for a refresh asked within {@link REFRESH_COOLDOWN_MS} of the connection's last
 * successful one, while nothing about the connection has changed since: the catalog is current, so
 * the upstream is not contacted again. Undefined outside the cooldown. Bounds what one agent's
 * refreshes can send to a single upstream. It carries the connection's warnings, as a refresh does.
 */
function refreshedJustNow(
  gateway: GatewayContext,
  connection: UpstreamConnection,
  now: number,
): CallToolResult | undefined {
  const at = connection.lastRefreshedAt;
  if (at === null || now - at >= REFRESH_COOLDOWN_MS || now < at) return undefined;
  if (connection.status !== 'connected' || connection.updatedAt > at + REFRESH_WRITE_SLACK_MS) return undefined;
  const retryAfter = Math.max(1, Math.ceil((at + REFRESH_COOLDOWN_MS - now) / 1000));
  return jsonResult({
    server: connection.name,
    connection: connectionView(connection),
    catalog: null,
    refreshedRecently: true,
    retryAfter,
    message: `The catalog was refreshed ${Math.floor((now - at) / 1000)} s ago and is current; refresh again in ${retryAfter} s to re-read the upstream.`,
    ...connectionWarnings(gateway, connection),
  });
}

/**
 * One catalog refresh of the owner's connection, as `mcp_refresh_catalog` answers it: the refreshed
 * connection and catalog summary, or a tool error. The connection is looked up again on every call,
 * so a resumed attempt never refreshes a connection that was deleted or disabled meanwhile.
 */
async function refreshCatalog(
  context: GatewayContext,
  owner: string,
  connectionId: string,
  principal: Principal,
  signal?: AbortSignal,
  { bounded = false, cooldown = false }: { bounded?: boolean; cooldown?: boolean } = {},
): Promise<CallToolResult> {
  // A scheduled run holds no caller's token, so the tenant's stored host limit applies.
  const { gateway, connection } = bounded
    ? await storedHostConnection(context, owner, connectionId)
    : { gateway: context, connection: await context.connections.get(owner, connectionId) };
  if (!connection?.enabled) {
    return toolError(
      'server_not_found',
      'The server no longer exists or is disabled',
      'List servers with mcp_list_servers.',
    );
  }
  if (cooldown) {
    const recent = refreshedJustNow(gateway, connection, gateway.now());
    if (recent) return recent;
  }
  const options = { timeoutMs: REFRESH_UPSTREAM_TIMEOUT_MS, renewedBy: principal, ...(signal ? { signal } : {}) };
  // A bounded attempt (a scheduled run's recovery) refreshes once within the scheduled refresh's
  // limits, as the scheduled refresh does: an upstream 401 is not renewed and retried within the
  // run, since the retry would get a second request allowance and a second renewal.
  const outcome = bounded
    ? await refreshConnection(gateway, connection, {
        ...options,
        maxRequests: SCHEDULED_REFRESH_DEFAULTS.maxRequests,
        maxResponseBytes: SCHEDULED_MAX_RESPONSE_BYTES,
      })
    : await withRenewal(gateway, connection, (current) => refreshConnection(gateway, current, options), principal);
  // Another runtime holds the grant's renewal: nothing was sent and nothing changed, so, as in the
  // scheduled refresh, a paused attempt writes no refresh audit row.
  if (bounded && !outcome.ok && isRenewalBusy(outcome.error)) throw new JobDeferred(outcome.error.message);
  await auditRefresh(gateway, principal, outcome);
  if (bounded && !outcome.ok && boundedDeferral(connection, outcome.error)) {
    // The scheduled limits stopped it, or its grant needs a renewal the run does not make: give the
    // job back for the next poll, which renews and retries without those limits. The connection
    // records the reason, so the attempt is audited as the scheduled refresh audits it.
    throw new JobDeferred(outcome.error.message);
  }
  if (outcome.ok) {
    return jsonResult({
      server: outcome.connection.name,
      connection: connectionView(outcome.connection),
      catalog: outcome.summary,
      ...connectionWarnings(gateway, outcome.connection),
    });
  }
  if (isRenewalBusy(outcome.error)) {
    return toolError(outcome.error.code, outcome.error.message, 'Retry in a few seconds.', {
      retryAfter: RENEWAL_BUSY_RETRY_AFTER_S,
    });
  }
  return toolError(outcome.error.code, outcome.error.message);
}

/**
 * The catalog refresh as a job kind: idempotent (it replaces the catalog as a whole), so resumable.
 * A bounded attempt that the scheduled limits stop, or whose OAuth upstream answers 401, is
 * deferred, not settled: the connection shows the reason a scheduled refresh records, and the next
 * status poll resumes the job without those limits, renewing the grant first.
 */
function catalogRefreshKind(gateway: GatewayContext): JobKind {
  return {
    kind: CATALOG_REFRESH_JOB,
    idempotent: true,
    maxAttempts: REFRESH_MAX_ATTEMPTS,
    timeoutMs: REFRESH_JOB_TIMEOUT_MS,
    async visible(job) {
      return job.target !== null && (await gateway.connections.get(job.owner, job.target)) !== null;
    },
    async run(job, signal, { bounded }) {
      if (job.target === null) return toolError('server_not_found', 'The task names no server');
      // An agent's task answers from the cooldown on its first attempt, as its synchronous refresh
      // would; a resumed attempt refreshes for real.
      const cooldown = !bounded && job.origin === 'mcp' && job.attempts === 1;
      return refreshCatalog(gateway, job.owner, job.target, auditPrincipal(job), signal, {
        bounded,
        cooldown,
      }) as unknown as Record<string, unknown>;
    },
  };
}

const runners = new WeakMap<GatewayContext, JobRunner>();

/** The job runner of a gateway context (one per runtime), with every gateway job kind. */
export function gatewayJobRunner(gateway: GatewayContext): JobRunner {
  let runner = runners.get(gateway);
  if (!runner) {
    runner = createJobRunner({
      db: gateway.db,
      kinds: [
        catalogRefreshKind(gateway),
        diagnosticsExportKind(gateway),
        toolCallKind(gateway),
        approvedCallKind(gateway),
        workflowRunKind(gateway),
        codeRunKind(gateway),
        ...(gateway.config.swarmEnabled ? [swarmRunKind] : []),
      ],
      now: gateway.now,
      abortElsewhere: async (job) => {
        if (isCallJob(job.kind)) await gateway.callBackground?.cancel(job.id);
      },
    });
    runners.set(gateway, runner);
  }
  return runner;
}

/** Create (or, with a reused idempotency key, find) a catalog refresh job for the owner's connection. */
export function createRefreshJob(
  gateway: GatewayContext,
  principal: Principal,
  connection: UpstreamConnection,
  options: { origin: JobOrigin; requiredScope: Scope; idempotencyKey?: string | undefined; reuseActive?: boolean },
): Promise<CreateJobResult> {
  return createJob(
    gateway.db,
    {
      principal: jobPrincipal(principal),
      requiredScope: options.requiredScope,
      kind: CATALOG_REFRESH_JOB,
      target: connection.id,
      params: {},
      idempotencyKey: options.idempotencyKey,
      origin: options.origin,
      ttlMs: JOB_TTL_MS,
      pollIntervalMs: REFRESH_POLL_INTERVAL_MS,
      statusMessage: `Refreshing the catalog of ${connection.name}`,
      maxActivePerOwner: MAX_ACTIVE_JOBS_PER_OWNER,
      ...(options.reuseActive ? { reuseActive: true } : {}),
    },
    gateway.now(),
  );
}

/** Whether a working job looks abandoned: its lease ran out, or it never started within the grace. */
export function needsRecovery(job: Job, now: number, startGraceMs: number): boolean {
  if (job.status !== 'working' || job.cancelRequestedAt !== null) return false;
  return job.leaseUntil === null ? job.createdAt <= now - startGraceMs : job.leaseUntil <= now;
}

/**
 * Whether a cancellation was recorded for an active job whose attempt no runtime holds any more (its
 * lease ran out, or it never started): nothing is left to stop, so the job can be settled now.
 */
export function needsCancelSettled(job: Job, now: number): boolean {
  if (job.status !== 'working' && job.status !== 'input_required') return false;
  return job.cancelRequestedAt !== null && (job.leaseUntil === null || job.leaseUntil <= now);
}

/**
 * What a status poll does to a job it may read: finishes a cancellation whose attempt was abandoned,
 * or resumes an abandoned job through `start`. Returns the job as the poll should report it.
 */
export async function pollJob(
  runner: JobRunner,
  job: Job,
  now: number,
  startGraceMs: number,
  start: () => void,
): Promise<Job> {
  if (needsCancelSettled(job, now)) return (await runner.cancel(job.id)) ?? job;
  if (needsRecovery(job, now, startGraceMs)) start();
  return job;
}

/**
 * MCP access to the caller's tasks. A task is the caller's only when owner, client and grant all
 * match the token, the token still holds the scope the creating tool needed, and the resource the
 * job acted on still exists; anything else reads as not found. Cancelling may need a further scope
 * that the job's kind names. A poll that finds a job abandoned by
 * a stopped runtime starts recovery in the background, or settles it when it was being cancelled.
 */
export function gatewayTaskAccess(load: () => Promise<GatewayContext>, startGraceMs: number): TaskAccess {
  async function lookup(taskId: string, ctx: ServerContext) {
    const authInfo = ctx.http?.authInfo;
    const principal = principalOf(authInfo);
    if (!principal) return undefined;
    const gateway = await load();
    const found = await findJobForPrincipal(gateway.db, jobPrincipal(principal), taskId, gateway.now());
    if (!found.found) return found.expired ? ('expired' as const) : undefined;
    const { job } = found;
    if (!principal.scopes.includes(job.requiredScope)) return undefined;
    const runner = gatewayJobRunner(gateway);
    const kind = runner.kinds.get(job.kind);
    if (!kind || !(await kind.visible(job))) return undefined;
    return { job, kind, principal, gateway, runner, authInfo };
  }
  return {
    async get(taskId, ctx) {
      const found = await lookup(taskId, ctx);
      if (found === undefined || found === 'expired') return found;
      const { job, gateway, runner, authInfo } = found;
      const polled = await pollJob(runner, job, gateway.now(), startGraceMs, () =>
        isCallJob(job.kind) ? resumeCall(gateway, job.id) : runInBackground(authInfo, () => runner.execute(job.id)),
      );
      // A call's answer is kept sealed; its caller gets it as the call would have answered.
      if (polled.kind === CODE_RUN_JOB && (polled.status === 'failed' || polled.status === 'cancelled')) {
        return stoppedTask(gateway, polled);
      }
      if (polled.status !== 'completed' || !hasCallResult(polled.kind)) return polled;
      const kept = await openCallResult(gateway, polled);
      const result = kept ? await collected(gateway, polled, kept) : lostResult();
      return { ...polled, result: result as unknown as Record<string, unknown> };
    },
    async cancel(taskId, ctx) {
      const found = await lookup(taskId, ctx);
      if (found === undefined || found === 'expired') return false;
      const { cancelScope } = found.kind;
      if (cancelScope && !found.principal.scopes.includes(cancelScope)) return false;
      // Cancelling changes only the job's own state, through the same binding a read needs; it never
      // reaches the upstream or the catalog beyond stopping the attempt in flight.
      await found.runner.cancel(found.job.id);
      return true;
    },
  };
}

/** Start one attempt of a working job past the response (claims are fenced, so a duplicate is a no-op). */
export function startJob(
  runner: JobRunner,
  job: Job,
  keepAlive: (authInfo: AuthInfo | undefined, work: () => Promise<unknown>) => void,
  authInfo: AuthInfo | undefined,
): void {
  if (job.status === 'working' && job.cancelRequestedAt === null) keepAlive(authInfo, () => runner.execute(job.id));
}

/**
 * `mcp_refresh_catalog`, registered when `MCP_TASKS_ENABLED` is on. The Tasks extension's methods are
 * attached through the extension registry with {@link gatewayTaskAccess}. A client that declared the
 * extension on the request gets a task (`resultType: "task"`) at once and polls `tasks/get`; any
 * other client gets the refresh synchronously, under the same deadline.
 */
export function registerRefreshTask(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
): void {
  if (!hasScope(principal, SCOPES.mcpDiscover)) return;
  const owner = principal.subject;
  server.registerTool(
    'mcp_refresh_catalog',
    {
      title: 'Refresh a connected MCP server catalog',
      description:
        "Re-read one of your upstream MCP servers' tools, resources and prompts now instead of waiting for the scheduled refresh. " +
        'Changed or new definitions follow the usual approval rules. Hosts that support MCP Tasks get a task to poll; others wait for the result.',
      inputSchema: z.object({ server: ServerRef, idempotencyKey: IdempotencyKey.optional() }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ server: name, idempotencyKey }, ctx) =>
      guarded(async () => {
        const gateway = await load();
        const stopped = await refuseStopped(gateway, principal, {
          action: 'gateway.connection.refresh',
          detail: { server: name },
        });
        if (stopped) return stopped;
        // The owner's refresh budget, spent before either answer mode, so neither a task nor a
        // synchronous refresh can flood upstreams. Not the management budget: an agent must never
        // be able to spend what a person needs to disable a connection or add a deny policy.
        const limited = await gateway.rateLimiter.checkAndConsume(rateLimitKey(principal), 'catalog_refresh');
        if (!limited.ok) {
          await auditRateLimited(gateway.audit, principal, 'gateway.connection.refresh', limited, name);
          return rateLimitedToolResult(limited);
        }
        const connection = await enabledServer(gateway, owner, name);
        if (isToolResult(connection)) return connection;
        if (!clientDeclaresTasks(ctx)) {
          return refreshCatalog(gateway, owner, connection.id, principal, ctx.mcpReq.signal, { cooldown: true });
        }
        const created = await createRefreshJob(gateway, principal, connection, {
          origin: 'mcp',
          requiredScope: SCOPES.mcpDiscover,
          idempotencyKey,
          // A refresh of this connection already pending or running answers for this one too.
          reuseActive: true,
        });
        if (!created.ok) return jobRefusal(created.reason);
        startJob(gatewayJobRunner(gateway), created.job, runInBackground, ctx.http?.authInfo);
        // Justified cast: a task-augmented `tools/call` answers `CreateTaskResult` instead of a
        // `CallToolResult`; the SDK passes a `resultType` other than "complete" through on tools/call.
        return createTaskResult(created.job) as unknown as CallToolResult;
      }),
  );
}

/** The tool error for a refused job creation. */
export function jobRefusal(reason: 'quota_exceeded' | 'idempotency_conflict'): CallToolResult {
  return reason === 'quota_exceeded'
    ? toolError(
        'limit_reached',
        `You already have ${MAX_ACTIVE_JOBS_PER_OWNER} tasks running`,
        'Wait for one to finish or cancel one, then try again.',
      )
    : toolError(
        'idempotency_conflict',
        'This idempotency key was already used for a different request',
        'Use a new key for a new request.',
      );
}
