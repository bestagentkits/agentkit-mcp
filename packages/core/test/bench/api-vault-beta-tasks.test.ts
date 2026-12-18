import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeApis } from './api-vault-beta/fake-api-kit.js';
import { loadTasks, scoreTask } from './api-vault-beta/task-checks.js';
import { BETA_APIS, callGatewayTool, createWorld, findCanaries, rawOperationCall } from './api-vault-beta/world.js';

/**
 * The beta qualification's 30 fixed tasks, replayed without a model: each task's reference steps
 * run through both arms (the gateway's `mcp_call_tool`, and plain HTTP with the API's credential),
 * in a fresh world per task. This proves every task is solvable on both arms and every check is
 * right, and it is the canary-leak check across all 30 tasks: no form of any API credential may
 * appear in anything the model would see through the gateway (the tool listing, every tool result)
 * or in any log line. The raw arm is the positive control: two of its APIs echo the credential, so
 * the same scan must find it there.
 */

const tasks = loadTasks();

function captureLogs(): string[] {
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    });
  }
  return logs;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('API Vault beta tasks: fixtures', () => {
  it('holds 30 tasks with unique ids over all five APIs', () => {
    expect(tasks).toHaveLength(30);
    expect(new Set(tasks.map((task) => task.id)).size).toBe(30);
    const used = new Set(tasks.flatMap((task) => task.apis));
    expect([...used].sort()).toEqual(BETA_APIS.map((api) => api.key).sort());
    for (const task of tasks) {
      expect(task.reference.length).toBeGreaterThan(0);
      expect((task.checks.answer?.length ?? 0) + (task.checks.requests?.length ?? 0)).toBeGreaterThan(0);
    }
  });
});

describe('API Vault beta tasks: reference replay through the gateway', () => {
  it.each(tasks.map((task) => [task.id, task] as const))(
    '%s succeeds through mcp_call_tool with no credential exposed',
    { timeout: 60_000 },
    async (_id, task) => {
      const logs = captureLogs();
      const world = await createWorld();
      const listing = JSON.stringify(await world.agent.listTools());
      const outputs: string[] = [];
      for (const step of task.reference) {
        outputs.push(
          await callGatewayTool(world.agent, 'mcp_call_tool', {
            server: step.api,
            tool: step.operation,
            arguments: step.arguments,
          }),
        );
      }
      const verdict = scoreTask(task, outputs.join('\n'), world.fake.calls);
      expect(verdict.failures).toEqual([]);
      // Model-visible output (listing and every result) and every log line hold no credential form.
      expect(findCanaries([listing, ...outputs, ...logs])).toEqual([]);
      // Management answers of the setup (import, credential, approvals) hold none either.
      expect(findCanaries(world.h.bodies)).toEqual([]);
    },
  );
});

describe('API Vault beta tasks: reference replay over raw HTTP', () => {
  it('solves every task with plain requests, and its scan finds the echoed credentials', async () => {
    const leaked = new Set<string>();
    for (const task of tasks) {
      const fake = createFakeApis(BETA_APIS);
      const outputs: string[] = [];
      for (const step of task.reference) outputs.push(await rawOperationCall(fake, step));
      const verdict = scoreTask(task, outputs.join('\n'), fake.calls);
      expect({ task: task.id, failures: verdict.failures }).toEqual({ task: task.id, failures: [] });
      for (const api of findCanaries(outputs)) leaked.add(`${task.id}:${api}`);
    }
    // Positive control: without the gateway, the APIs that echo a credential hand it to the model.
    expect([...leaked].sort()).toEqual(['cloudharness-04:cloudharness', 'cross-01:cloudharness', 'dewee-05:dewee']);
  });
});
