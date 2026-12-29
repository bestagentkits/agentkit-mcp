import type { CallToolResult } from '@modelcontextprotocol/server';
import { endStoppedJobsStatement } from '../../apivault/device/device-store.js';
import { type AuditEvent, durableCommit } from '../../audit/audit.js';
import { type Principal, serviceOwnerLabel } from '../../auth/principal.js';
import { logFailure } from '../../observability/log-line.js';
import { STOPPED_BY_OWNER, STOPPED_HINT, STOPPED_MESSAGE, stoppedAt } from '../../policy/owner-stop.js';
import { ownerScope } from '../../store/owner-scope.js';
import { batchChanges, batchRows } from '../../store/sql.js';
import { stopRunsStatements } from '../../swarm/store.js';
import { abortAttempts } from '../../tasks/job-runner.js';
import {
  CODE_RUN_JOB,
  cancelOwnerJobsStatement,
  findOwnedJob,
  isCallJob,
  TOOL_CALL_JOB,
  WORKFLOW_RUN_JOB,
} from '../../tasks/job-store.js';
import { toolError } from '../../tools/tool-results.js';
import { gatewayJobRunner } from './catalog-refresh-jobs.js';
import type { GatewayContext } from './context.js';
import { MAX_BACKGROUND_CALLS } from './limits.js';
import { endRunsStatements } from './workflow-store.js';

/**
 * Stopping every agent of a person, and letting them work again (ADR 0061). Any client acting for the
 * person may stop: it can only refuse work. Only the person, signed in directly, resumes.
 */

export const STOP_ACTION = 'gateway.agents.stop';
export const RESUME_ACTION = 'gateway.agents.resume';
/** Calls with an unknown outcome, and runs left between two attempts, that one stop records one by one. */
const MAX_RECORDED = 5;

interface StoppedJob {
  id: string;
  owner: string;
  kind: string;
  status: string;
  attempts: number;
  /** 1 for a tool call that only reads, 0 for any other one. */
  read: number | null;
  /** The workflow run a job carries. */
  run: string | null;
}

/** Whether the principal may stop the person's agents: the person, or a client acting for them. */
export const mayStop = (principal: Principal): boolean => principal.kind === 'user' || principal.kind === 'delegated';

export interface StopResult {
  stoppedAt: number;
  /** Background tasks told to stop; an attempt this process runs is aborted at once. */
  tasks: number;
  /** Swarm runs told to stop. */
  swarmRuns: number;
}

/**
 * Stops everything in one transaction with its audit record: the stop itself, which every later call
 * reads, the background tasks of the person and of their service clients, and their Swarm runs with
 * the approvals those would start from. Calls already sent to a server cannot be taken back.
 */
export async function stopAgents(ctx: GatewayContext, principal: Principal): Promise<StopResult> {
  const owner = principal.subject;
  const now = ctx.now();
  const everyTenant = ownerScope(owner, serviceOwnerLabel({ type: 'user', id: owner }));
  const results = await durableCommit(ctx.db, ctx.audit, principal, {
    action: STOP_ACTION,
    outcome: 'success',
    target: '*',
  })([
    // A repeated stop keeps the time of the first, and still ends whatever is left.
    ctx.db
      .prepare('INSERT INTO owner_stops (owner, stopped_at) VALUES (?, ?) ON CONFLICT (owner) DO NOTHING')
      .bind(owner, now),
    cancelOwnerJobsStatement(ctx.db, everyTenant, now),
    ...stopRunsStatements(ctx.db, { owner, by: owner }, now),
    endStoppedJobsStatement(ctx.db, owner, now),
    ctx.db
      .prepare(`UPDATE ssh_jobs SET status=CASE WHEN sent IS NULL THEN 'cancelled' ELSE 'outcome_unknown' END, code='stopped_by_owner', finished=?
    WHERE owner=? AND issuer=? AND status IN ('pending_approval','queued','dispatched','cancel_requested')`)
      .bind(now, owner, ctx.config.issuer),
  ]);
  const tasks = batchRows<StoppedJob>(results[1]);
  const here = abortAttempts(tasks.map(({ id }) => id));
  // A call that runs elsewhere hears of it at its next heartbeat anyway.
  const calls = tasks
    .filter(({ kind, status }) => isCallJob(kind) && status === 'working')
    .slice(0, MAX_BACKGROUND_CALLS);
  await Promise.allSettled(calls.map(({ id }) => ctx.callBackground?.cancel(id)));
  // A call whose runtime had stopped before is ended here, so what is unknown about it is recorded here.
  const dead = tasks.filter(
    ({ id, kind, status, attempts, read }) =>
      status === 'cancelled' &&
      !here.has(id) &&
      (kind === WORKFLOW_RUN_JOB ||
        (kind === CODE_RUN_JOB && attempts > 0) ||
        (kind === TOOL_CALL_JOB && attempts > 0 && read === 0)),
  );
  if (dead.length > MAX_RECORDED) {
    logFailure('gateway.stop', 'interrupted_calls_not_recorded', new Error(`${dead.length - MAX_RECORDED} left out`));
    const left = dead
      .slice(MAX_RECORDED)
      .flatMap(({ owner: of, run }) => (run === null ? [] : [{ owner: of, id: run }]));
    if (left.length > 0) await ctx.db.batch(endRunsStatements(ctx.db, left, now));
  }
  await Promise.allSettled(
    dead.slice(0, MAX_RECORDED).map(async ({ id, owner: of }) => {
      const found = await findOwnedJob(ctx.db, of, id, now);
      if (found.found) await gatewayJobRunner(ctx).recordCancelled(found.job);
    }),
  );
  const swarmRuns = batchChanges(results[2]);
  if (swarmRuns > 0) await ctx.endStoppedWork?.(owner);
  return {
    stoppedAt: (await stoppedAt(ctx.db, principal)) ?? now,
    tasks: tasks.length,
    swarmRuns,
  };
}

/** Lets agents work again under the rules the person had. What was stopped stays stopped. */
export async function resumeAgents(ctx: GatewayContext, principal: Principal): Promise<void> {
  await durableCommit(ctx.db, ctx.audit, principal, { action: RESUME_ACTION, outcome: 'success', target: '*' })([
    ctx.db.prepare('DELETE FROM owner_stops WHERE owner = ?').bind(principal.subject),
  ]);
}

export const stoppedResult = (): CallToolResult => toolError(STOPPED_BY_OWNER, STOPPED_MESSAGE, STOPPED_HINT);

/**
 * The audited refusal of work that is not a tool call of its own (code, a function, a saved workflow)
 * while the owner's stop holds, or null. The calls inside such work are refused by the call path.
 */
export async function refuseStopped(
  ctx: GatewayContext,
  principal: Principal,
  event: Pick<AuditEvent, 'action' | 'target' | 'detail'>,
): Promise<CallToolResult | null> {
  if ((await stoppedAt(ctx.db, principal)) === null) return null;
  await ctx.audit.record(principal, {
    ...event,
    outcome: 'denied',
    detail: { ...event.detail, reason: STOPPED_BY_OWNER },
  });
  return stoppedResult();
}

/** The console, where the person lets agents work again; null when this instance serves none. */
export const resumeUrl = (ctx: GatewayContext): string | null =>
  ctx.config.consoleEnabled ? `${new URL(ctx.config.resourceUrl).origin}/console` : null;
