import { SCOPES } from '../auth/scopes.js';
import type { JobKind } from '../tasks/job-runner.js';
import { isTerminal } from '../tasks/job-store.js';
import { SWARM_RUN_JOB } from './reconciler.js';

/**
 * The job of a Swarm run, so its owner can read and cancel it like any other task. The Swarm
 * reconciler claims and settles it; a job runner never does the work. It is shown only once
 * claimed, so a poll cannot start the one attempt the reconciler is about to take.
 */
export const swarmRunKind: JobKind = {
  kind: SWARM_RUN_JOB,
  // Reading a run takes `swarm:read`; ending one over MCP tasks takes what `swarm_control` takes.
  cancelScope: SCOPES.swarmRun,
  idempotent: false,
  maxAttempts: 1,
  timeoutMs: 1_000,
  visible: async (job) => job.attempts > 0 || isTerminal(job.status),
  run: () => Promise.reject(new Error('a Swarm run is driven by its reconciler')),
};
