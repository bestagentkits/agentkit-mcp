import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ApiKey, Json, RecordedCall } from './fake-api-kit.js';

/** One reference step: an operation of an API and the gateway tool arguments for it. */
export interface TaskStep {
  api: ApiKey;
  operation: string;
  arguments: Record<string, Json>;
}

export interface RequestCheck {
  api: ApiKey;
  method: string;
  /** An anchored regular expression over the request path. */
  path: string;
  /** A subset the JSON body must hold (strings: case-insensitive containment). */
  body?: Json;
}

export interface BetaTask {
  id: string;
  apis: ApiKey[];
  prompt: string;
  reference: TaskStep[];
  checks: {
    /** Each entry must appear in the final answer; `a|b` accepts either spelling. */
    answer?: string[];
    /** Each must match a request the API answered with 2xx. */
    requests?: RequestCheck[];
    /** The exact number of successful state-changing requests across all APIs. */
    writes: number;
  };
}

export function loadTasks(): BetaTask[] {
  const raw = readFileSync(fileURLToPath(new URL('./tasks.json', import.meta.url)), 'utf8');
  return (JSON.parse(raw) as { tasks: BetaTask[] }).tasks;
}

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, ' ');

/** Whether `actual` holds `expected`: objects by key, arrays by element, strings by containment. */
export function holds(actual: Json, expected: Json): boolean {
  if (typeof expected === 'string')
    return typeof actual === 'string' && normalize(actual).includes(normalize(expected));
  if (typeof expected === 'number' || typeof expected === 'boolean' || expected === null) return actual === expected;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && expected.every((item) => actual.some((candidate: Json) => holds(candidate, item)));
  }
  if (typeof expected === 'object') {
    if (typeof actual !== 'object' || actual === null) return false;
    return Object.entries(expected).every(([key, value]) => holds(actual[key], value));
  }
  return false;
}

export function answerHas(answer: string, expected: string): boolean {
  const text = normalize(answer);
  return expected.split('|').some((option) => text.includes(normalize(option)));
}

export interface TaskVerdict {
  success: boolean;
  failures: string[];
}

/** Scores one task from the final answer and the requests the APIs saw, deterministically. */
export function scoreTask(task: BetaTask, answer: string, calls: readonly RecordedCall[]): TaskVerdict {
  const failures: string[] = [];
  for (const expected of task.checks.answer ?? []) {
    if (!answerHas(answer, expected)) failures.push(`answer lacks "${expected}"`);
  }
  for (const check of task.checks.requests ?? []) {
    const path = new RegExp(`^${check.path}$`);
    const found = calls.some(
      (call) =>
        call.api === check.api &&
        call.method === check.method &&
        path.test(call.path) &&
        call.status < 300 &&
        (check.body === undefined || holds(call.body, check.body)),
    );
    if (!found) failures.push(`no successful ${check.method} ${check.api} ${check.path} matching the body`);
  }
  const writes = calls.filter((call) => call.effect).length;
  if (writes !== task.checks.writes) failures.push(`expected ${task.checks.writes} state changes, saw ${writes}`);
  return { success: failures.length === 0, failures };
}
