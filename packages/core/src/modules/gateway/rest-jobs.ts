import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { SCOPES } from '../../auth/scopes.js';
import { JOB_START_GRACE_MS } from '../../tasks/job-runner.js';
import {
  findOwnedJob,
  isCallJob,
  isTerminal,
  type Job,
  listOwnedJobs,
  WORKFLOW_RUN_JOB,
} from '../../tasks/job-store.js';
import { runDetached } from '../../tasks/mcp-tasks.js';
import { resumeCall } from './background-calls.js';
import {
  CATALOG_REFRESH_JOB,
  createRefreshJob,
  gatewayJobRunner,
  IdempotencyKey,
  JOB_KINDS,
  pollJob,
  startJob,
} from './catalog-refresh-jobs.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, readBody } from './rest-helpers.js';

export const NewJobBody = z
  .object({
    kind: z.enum(JOB_KINDS).describe('What to run; `catalog_refresh` re-reads one connection catalog'),
    connectionId: z.string().min(1).max(64).describe('The connection the job acts on'),
    idempotencyKey: IdempotencyKey.optional(),
  })
  .strict();

/** A job as the management API shows it; `result` and `error` only on the job's own read. */
export function jobView(job: Job, detail = false) {
  return {
    id: job.id,
    kind: job.kind,
    // A workflow run uses the connections of its steps.
    connectionId: job.kind === WORKFLOW_RUN_JOB ? null : job.target,
    origin: job.origin,
    status: job.status,
    statusMessage: job.statusMessage,
    attempts: job.attempts,
    cancelRequested: job.cancelRequestedAt !== null,
    pollIntervalMs: isTerminal(job.status) ? null : job.pollIntervalMs,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    expiresAt: job.expiresAt,
    // What a tool answered is for the client that called it, not for whoever manages the account.
    ...(detail && job.status === 'completed' && !isCallJob(job.kind) ? { result: job.result } : {}),
    ...(detail && job.status === 'failed' ? { error: job.error } : {}),
  };
}

/** Keep the job's attempt alive past the response: the Workers `waitUntil`; Node outlives the request. */
export function keepAlive(c: Pick<ApiContext, 'executionCtx'>) {
  return (_authInfo: unknown, work: () => Promise<unknown>) => {
    let waitUntil: ((promise: Promise<unknown>) => void) | undefined;
    try {
      const ctx = c.executionCtx;
      waitUntil = (promise) => ctx.waitUntil(promise);
    } catch {
      // Node has no execution context; the process outlives the request.
    }
    runDetached(work, waitUntil);
  };
}

/** The owner's job when it is still visible (its connection exists), else a refusal. */
async function visibleJob(c: ApiContext): Promise<Job | Response> {
  const { gateway, principal } = c.var;
  const found = await findOwnedJob(gateway.db, principal.subject, c.req.param('id') ?? '', gateway.now());
  if (!found.found) {
    return found.expired
      ? apiError(c, 410, 'job_expired', 'The job expired; its result is no longer kept')
      : apiError(c, 404, 'not_found', 'No such job');
  }
  const kind = gatewayJobRunner(gateway).kinds.get(found.job.kind);
  if (!kind || !(await kind.visible(found.job))) return apiError(c, 404, 'not_found', 'No such job');
  return found.job;
}

/**
 * Durable background jobs; mounted behind the `mcp:manage` gate. A manager sees and cancels every
 * job of the token subject, whichever client created it; changes need a token without `mcp:invoke`.
 */
export function registerJobRoutes(api: Hono<ApiEnv>): void {
  api.get('/jobs', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const { gateway, principal } = c.var;
    const result = await listOwnedJobs(gateway.db, principal.subject, page, gateway.now());
    return c.json({ items: result.jobs.map((job) => jobView(job)), nextOffset: result.nextOffset });
  });

  api.post('/jobs', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, NewJobBody);
    if (body instanceof Response) return body;
    const connection = await gateway.connections.get(principal.subject, body.connectionId);
    if (!connection) return apiError(c, 404, 'not_found', 'No such connection');
    if (!connection.enabled) {
      return apiError(c, 409, 'connection_disabled', 'The connection is disabled; enable it before refreshing');
    }
    const created = await createRefreshJob(gateway, principal, connection, {
      origin: 'rest',
      requiredScope: SCOPES.mcpManage,
      idempotencyKey: body.idempotencyKey,
    });
    if (!created.ok) {
      await gateway.audit.record(principal, {
        action: 'gateway.job.create',
        outcome: 'denied',
        target: connection.id,
        detail: { kind: CATALOG_REFRESH_JOB, reason: created.reason },
      });
      return created.reason === 'quota_exceeded'
        ? apiError(c, 409, 'limit_reached', 'Too many jobs are running; wait for one to finish or cancel one')
        : apiError(c, 409, 'idempotency_conflict', 'This idempotency key was already used for a different request');
    }
    if (created.created) {
      await gateway.audit.record(principal, {
        action: 'gateway.job.create',
        outcome: 'success',
        target: created.job.id,
        detail: { kind: CATALOG_REFRESH_JOB, connectionId: connection.id },
      });
    }
    startJob(gatewayJobRunner(gateway), created.job, keepAlive(c), undefined);
    return c.json({ job: jobView(created.job) }, created.created ? 202 : 200);
  });

  api.get('/jobs/:id', async (c) => {
    const job = await visibleJob(c);
    if (job instanceof Response) return job;
    // A poll that finds the job abandoned by a stopped runtime resumes it in the background, or
    // finishes the cancellation that runtime could no longer honour.
    const runner = gatewayJobRunner(c.var.gateway);
    const polled = await pollJob(runner, job, c.var.gateway.now(), JOB_START_GRACE_MS, () => {
      // Looking at a call never sends it: one that never started is left to the client that made it.
      if (isCallJob(job.kind)) {
        if (job.attempts > 0) resumeCall(c.var.gateway, job.id);
      } else startJob(runner, job, keepAlive(c), undefined);
    });
    return c.json({ job: jobView(polled, true) });
  });

  api.post('/jobs/:id/cancel', async (c) => {
    const { gateway, principal } = c.var;
    const job = await visibleJob(c);
    if (job instanceof Response) return job;
    if (job.status === 'completed' || job.status === 'failed') {
      return apiError(c, 409, 'job_finished', `The job already ended as ${job.status}`);
    }
    if (job.status === 'cancelled') return c.json({ job: jobView(job, true) });
    const after = await gatewayJobRunner(gateway).cancel(job.id);
    if (after) {
      await gateway.audit.record(principal, { action: 'gateway.job.cancel', outcome: 'success', target: job.id });
      return c.json({ job: jobView(after, true) });
    }
    // The job ended between the read and the cancel: report it as it now stands.
    const current = await visibleJob(c);
    if (current instanceof Response) return current;
    if (current.status !== 'cancelled') {
      return apiError(c, 409, 'job_finished', `The job already ended as ${current.status}`);
    }
    return c.json({ job: jobView(current, true) });
  });
}
