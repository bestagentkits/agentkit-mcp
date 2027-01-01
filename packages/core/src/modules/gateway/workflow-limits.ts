import { DAY_MS, HOUR_MS, MINUTE_MS } from './limits.js';

/**
 * Bounds of saved gateway workflows (ADR 0030). Every one is enforced when a definition is saved or
 * a run starts, so a workflow can never ask the gateway for more work than these allow.
 */

/** Most saved workflows one owner may hold. */
export const MAX_WORKFLOWS_PER_OWNER = 50;
/** Earlier definitions of one workflow kept after it was replaced, the newest first. */
export const MAX_WORKFLOW_REVISIONS = 20;
/** Most steps in one workflow, counting every step of every parallel group. */
export const MAX_WORKFLOW_STEPS = 20;
/** Most steps in one parallel group; they are also the most upstream calls one run makes at once. */
export const MAX_PARALLEL_STEPS = 4;
/** Largest saved definition (name, description, inputs and steps as JSON, UTF-8). */
export const MAX_WORKFLOW_DEFINITION_BYTES = 32 * 1024;
/** Longest description. */
export const MAX_WORKFLOW_DESCRIPTION_CHARS = 1024;
/** Longest reference path (`inputs.q`, `steps.fetch.structuredContent.items[0].id`). */
export const MAX_REF_LENGTH = 256;
/** Most segments after the root of one reference path. */
export const MAX_REF_SEGMENTS = 16;
/** Largest array index a reference may name. */
export const MAX_REF_INDEX = 9_999;
/** Deepest nesting of `and`, `or` and `not` in one step condition. */
export const MAX_CONDITION_DEPTH = 4;
/** Most nodes (comparisons and connectives) in one step condition. */
export const MAX_CONDITION_NODES = 32;
/** Deepest nesting of one step's argument template. */
export const MAX_TEMPLATE_DEPTH = 8;
/** Most references in one step (its argument template and its condition together). */
export const MAX_STEP_REFS = 64;
export const MIN_STEP_TIMEOUT_MS = 100;
export const MAX_STEP_TIMEOUT_MS = 10 * MINUTE_MS;
export const MIN_RUN_DEADLINE_MS = 1_000;
export const MAX_RUN_DEADLINE_MS = HOUR_MS;

/** The time a step and a whole run get: `fallback` when the workflow names none, never more than `most`. */
export interface RunTimes {
  step: { fallback: number; most: number };
  run: { fallback: number; most: number };
}

/** In the background, where a run outlives its request (ADR 0066). */
export const BACKGROUND_TIMES: RunTimes = {
  step: { fallback: 5 * MINUTE_MS, most: MAX_STEP_TIMEOUT_MS },
  run: { fallback: 30 * MINUTE_MS, most: MAX_RUN_DEADLINE_MS },
};
/** Within one MCP request. */
export const REQUEST_TIMES: RunTimes = {
  step: { fallback: 30_000, most: 2 * MINUTE_MS },
  run: { fallback: 2 * MINUTE_MS, most: 5 * MINUTE_MS },
};

/** What `wanted` comes to within `times`. */
export const timeWithin = (times: RunTimes['run'], wanted: number | undefined): number =>
  Math.min(wanted ?? times.fallback, times.most);

/** Most automatic retries of one read-only step; other steps are never retried. */
export const MAX_STEP_RETRIES = 2;
/** Pause before retry `n` (1-based) of a read-only step: `n` times this. */
export const STEP_RETRY_BACKOFF_MS = 250;
/** How long a blocked run can be resumed; its sealed step outputs are dropped afterwards. */
export const WORKFLOW_RESUME_TTL_MS = 24 * HOUR_MS;
/** Largest sealed state of a run (inputs and referenced step outputs, canonical JSON, UTF-8). */
export const MAX_RESUME_STATE_BYTES = 512 * 1024;
/** Days a run and its step history are kept. */
export const WORKFLOW_RUN_RETENTION_DAYS = 30;
export const WORKFLOW_RUN_RETENTION_MS = WORKFLOW_RUN_RETENTION_DAYS * DAY_MS;
/**
 * Most finished runs one owner keeps; starting another drops the oldest finished ones beyond it.
 * Running and blocked runs are never dropped by the cap.
 */
export const MAX_RUNS_PER_OWNER = 500;
/** Rows one scheduled retention statement touches at most. */
export const WORKFLOW_PURGE_LIMIT = 500;
/**
 * A run still marked `running` this long after a runtime claimed it (started it, or resumed it after
 * an approval) was abandoned by a stopped runtime (no run or resume outlives its deadline); the
 * scheduled purge records it as failed with `interrupted`.
 */
export const ABANDONED_RUN_AFTER_MS = REQUEST_TIMES.run.most + 5 * MINUTE_MS;
/** The same for a run in the background, counted from its deadline: its own runtime ends it long before. */
export const ABANDONED_BACKGROUND_RUN_AFTER_MS = 30 * MINUTE_MS;
