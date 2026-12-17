import { writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { type Arm, runArm } from './api-vault-beta/arms.js';
import { baseUrlOf } from './api-vault-beta/fake-api-kit.js';
import { type AgentRun, type ChatAnswer, type ChatMessage, modelKeyPresent } from './api-vault-beta/model-agent.js';
import { type BetaTask, loadTasks, scoreTask } from './api-vault-beta/task-checks.js';
import { apiByKey, findCanaries } from './api-vault-beta/world.js';

/**
 * The beta qualification's model runs (issue #166): the same model, data and permissions with and
 * without the gateway, over the 30 fixed tasks (arms.ts). A task succeeds only by its deterministic
 * checks (task-checks.ts). Everything the model saw, and every log line of the gateway arm, is
 * scanned for every encoded form of every credential.
 *
 * The model runs are opt-in and billed to the caller's account: `API_VAULT_TASKS=1` with the model
 * key set; run them through `scripts/api-vault-beta-tasks.mjs`. Environment:
 * `API_VAULT_TASKS_MODEL` (default gpt-5.4-mini), `API_VAULT_TASKS_ARMS` (default `gateway,raw`),
 * `API_VAULT_TASKS_IDS` (comma-separated task ids, default all), `API_VAULT_TASKS_REASONING`
 * (reasoning effort, default low; empty to omit), `API_VAULT_TASKS_OUT` (result JSON), and the
 * endpoint variables of model-agent.ts.
 *
 * Always run: a scripted model that replays reference calls through the same runner, so the runner
 * itself (tool conversion, loop, scoring, leak scan) is tested without spending.
 */

const ENABLED = process.env.API_VAULT_TASKS === '1' && modelKeyPresent();
const MODEL = process.env.API_VAULT_TASKS_MODEL ?? 'gpt-5.4-mini';
const ARMS = (process.env.API_VAULT_TASKS_ARMS ?? 'gateway,raw').split(',').map((arm) => arm.trim()) as Arm[];
const IDS = process.env.API_VAULT_TASKS_IDS?.split(',').map((id) => id.trim());
const REASONING = process.env.API_VAULT_TASKS_REASONING ?? 'low';
const OUT = process.env.API_VAULT_TASKS_OUT;

interface TaskResult {
  task: string;
  arm: Arm;
  success: boolean;
  failures: string[];
  turns: number;
  toolCalls: number;
  tools: string[];
  usage: AgentRun['usage'];
  /** Characters of the first request's tool definitions, system prompt and task. */
  firstPromptChars: number;
  canaryLeaks: string[];
  answer: string;
  error?: string;
}

const results: TaskResult[] = [];
const transcripts: { task: string; arm: string; steps: AgentRun['steps']; answer: string }[] = [];

function writeResults() {
  if (!OUT || results.length === 0) return;
  const summary = (arm: string) => {
    const own = results.filter((result) => result.arm === arm);
    return {
      runs: own.length,
      successes: own.filter((result) => result.success).length,
      providerErrors: own.filter((result) => result.error?.startsWith('Model provider answered')).length,
      canaryLeakRuns: own.filter((result) => result.canaryLeaks.length > 0).length,
      promptTokens: own.reduce((sum, result) => sum + result.usage.promptTokens, 0),
      completionTokens: own.reduce((sum, result) => sum + result.usage.completionTokens, 0),
      toolCalls: own.reduce((sum, result) => sum + result.toolCalls, 0),
    };
  };
  const document = {
    model: MODEL,
    reasoningEffort: REASONING || null,
    at: new Date().toISOString(),
    summary: Object.fromEntries(ARMS.map((arm) => [arm, summary(arm)])),
    results,
  };
  writeFileSync(OUT, `${JSON.stringify(document, null, 2)}\n`);
  // Transcripts hold the raw arm's echoed (synthetic) credentials: kept beside the results, never in git.
  writeFileSync(OUT.replace(/\.json$/, '.transcripts.json'), `${JSON.stringify(transcripts, null, 2)}\n`);
}

function resultOf(task: BetaTask, arm: Arm, run: AgentRun, calls: Parameters<typeof scoreTask>[2], logs: string[]) {
  const verdict = scoreTask(task, run.answer, calls);
  const result: TaskResult = {
    task: task.id,
    arm,
    success: verdict.success && !run.error,
    failures: run.error ? [run.error, ...verdict.failures] : verdict.failures,
    turns: run.turns,
    toolCalls: run.steps.length,
    tools: run.steps.map((step) => step.tool),
    usage: run.usage,
    firstPromptChars: run.visible.slice(0, 3).join('').length,
    canaryLeaks: findCanaries([...run.visible, ...logs]),
    answer: run.answer.slice(0, 600),
    ...(run.error ? { error: run.error } : {}),
  };
  return result;
}

/**
 * A scripted "model": one tool call per reference step (through `mcp_call_tool` on the gateway arm,
 * `http_request` on the raw arm), then a final answer made of the tool results it saw.
 */
function scriptedModel(task: BetaTask, arm: Arm) {
  let step = 0;
  return async (body: Record<string, unknown>): Promise<ChatAnswer> => {
    const messages = body.messages as ChatMessage[];
    const reference = task.reference[step];
    if (!reference) {
      const seen = messages.filter((message) => message.role === 'tool').map((message) => message.content);
      return { choices: [{ message: { role: 'assistant', content: seen.join('\n') }, finish_reason: 'stop' }] };
    }
    step += 1;
    let name = 'mcp_call_tool';
    let args: Record<string, unknown> = {
      server: reference.api,
      tool: reference.operation,
      arguments: reference.arguments,
    };
    if (arm === 'raw') {
      const api = apiByKey(reference.api);
      const route = api.create().find((entry) => entry.operationId === reference.operation);
      let path = route?.path ?? '';
      const query = new URLSearchParams();
      for (const param of route?.params ?? []) {
        const value = reference.arguments[param.name];
        if (value === undefined) continue;
        if (param.in === 'path') path = path.replace(`{${param.name}}`, encodeURIComponent(String(value)));
        else query.set(param.name, String(value));
      }
      name = 'http_request';
      args = {
        method: route?.method,
        url: `${baseUrlOf(api)}${path}${query.size > 0 ? `?${query}` : ''}`,
        ...(reference.arguments.body ? { body: reference.arguments.body } : {}),
      };
    }
    return {
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: `call_${step}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    };
  };
}

const allTasks = loadTasks();
const tasks = allTasks.filter((task) => !IDS || IDS.includes(task.id));

describe('API Vault beta: runner self-test with a scripted model', () => {
  it.each(
    (['gateway', 'raw'] as const).flatMap((arm) =>
      allTasks.filter((_, index) => index % 6 === 0).map((task) => [task.id, arm, task] as const),
    ),
  )('%s (%s) succeeds through the runner', { timeout: 60_000 }, async (_id, arm, task) => {
    const { run, calls, logs } = await runArm(arm, task, { model: 'scripted', complete: scriptedModel(task, arm) });
    const result = resultOf(task, arm, run, calls, logs);
    expect(result.failures).toEqual([]);
    expect(result.toolCalls).toBe(task.reference.length);
    if (arm === 'gateway') expect(result.canaryLeaks).toEqual([]);
  });
});

afterAll(() => {
  writeResults();
});

describe.skipIf(!ENABLED)('API Vault beta: model runs', () => {
  for (const task of tasks) {
    for (const arm of ARMS) {
      it(`${task.id} (${arm})`, { timeout: 300_000 }, async () => {
        const { run, calls, logs } = await runArm(arm, task, {
          model: MODEL,
          ...(REASONING ? { reasoningEffort: REASONING } : {}),
        });
        const result = resultOf(task, arm, run, calls, logs);
        results.push(result);
        transcripts.push({ task: task.id, arm, steps: run.steps, answer: run.answer });
        writeResults();
        // A provider failure is not a task result; the scorecard reports it separately.
        expect(result.error?.startsWith('Model provider answered') ?? false).toBe(false);
        // The gateway arm never shows a credential to the model or writes one to a log.
        if (arm === 'gateway') expect(result.canaryLeaks).toEqual([]);
      });
    }
  }
});
