import { runInDurableObject } from 'cloudflare:test';
import { env as bindings, exports as services } from 'cloudflare:workers';
import {
  createRuntimeClient,
  DEEPSEEK_PRICE_VERSION,
  type Result,
  type RunAccess,
  type RunSnapshot,
} from '@agentkit-mcp/swarm';
import { exampleAssignment, exampleRun } from '@agentkit-mcp/swarm/testing';
import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai';
import { expect, it } from 'vitest';
import type { Env } from '../../src/env.js';
import { world } from '../worker.js';

// The same local Worker and signed RPC path used by the runtime suite. No real provider.
const env = bindings as unknown as Env;
const worker = (services as unknown as { default: { fetch(request: Request): Promise<Response> } }).default;
const client = createRuntimeClient({
  url: 'https://runtime.test',
  key: env.SWARM_RUNTIME_KEY ?? '',
  fetch: (request) => worker.fetch(request),
});
const owner: RunAccess = { as: 'owner', owner: 'owner-1' };

function checked<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`Runtime refused the probe (${result.error.code})`);
  return result as T;
}

// A WeakMap marks each JS instance without keeping it alive, changing its storage or setting an alarm.
// The immediate repeat below controls for test runners that wrap the object anew on every access.
const generations = new WeakMap<object, number>();
let instances = 0;
function sample(attemptId: string) {
  return runInDurableObject(env.SWARM_AGENT.getByName(attemptId), async (agent, state) => {
    const instance = generations.get(agent) ?? ++instances;
    generations.set(agent, instance);
    return {
      instance,
      sameAttempt: state.storage.kv.get<{ attemptId: string }>('attempt')?.attemptId === attemptId,
      alarm: await state.storage.getAlarm(),
    };
  });
}

async function waitFor(runId: string, state: string): Promise<RunSnapshot> {
  const until = Date.now() + 25_000;
  do {
    const { run } = checked(await client.inspect(owner, runId));
    if (run.assignments[0]?.state === state) return run;
    await scheduler.wait(50);
  } while (Date.now() < until);
  throw new Error(`Timed out before ${state}`);
}

it('observes a parked agent across an idle interval and continues the same attempt', async () => {
  const request = exampleRun({
    runId: `swr_${crypto.randomUUID()}`,
    createdAt: Date.now(),
    profile: 'research',
    capabilities: [],
    assignments: [{ ...exampleAssignment('part'), target: null }],
  });
  request.budget.priceVersion = DEEPSEEK_PRICE_VERSION;
  const { runId } = request;
  world.model = () =>
    fauxAssistantMessage([fauxToolCall('request_approval', { action: 'Continue?' })], { stopReason: 'toolUse' });
  checked(await client.submit(request));
  try {
    const parked = await waitFor(runId, 'waiting_approval');
    const view = checked(await client.events(owner, runId, { after: 0, limit: 100 }));
    const question = view.events.find((event) => event.type === 'approval.requested');
    if (!question?.attemptId || !question.data.requestId) throw new Error('Expected one pending approval');
    expect(view.events.at(-1)?.seq).toBe(parked.lastSeq);
    expect(world.requests).toHaveLength(1);
    const id = question.attemptId;
    // The driver can have one last heartbeat scheduled while the approval is being recorded.
    const deadline = Date.now() + 15_000;
    let first = await sample(id);
    while (first.alarm !== null && Date.now() < deadline) {
      await scheduler.wait(500);
      first = await sample(id);
    }
    expect(first.alarm).toBeNull();
    expect(first.sameAttempt, 'stored attempt before idle').toBe(true);
    expect((await sample(id)).instance).toBe(first.instance);

    // No open stream or outstanding read. Only the test runner waits. Nothing forces an eviction.
    const start = Date.now();
    await scheduler.wait(20_000);
    const idleMs = Date.now() - start;
    const second = await sample(id);
    expect(second.sameAttempt, 'stored attempt after idle').toBe(true);
    const resumed = checked(await client.inspect(owner, runId)).run;
    expect(resumed.spend).toEqual(parked.spend);
    expect(resumed.assignments[0]?.state).toBe('waiting_approval');
    expect(world.requests).toHaveLength(1);
    const after = parked.lastSeq;
    expect(checked(await client.events(owner, runId, { after, limit: 100 })).events).toHaveLength(0);

    world.model = () => fauxAssistantMessage([fauxText('Continued')]);
    checked(
      await client.command(owner, runId, {
        kind: 'resolve_approval',
        commandId: crypto.randomUUID(),
        requestId: String(question.data.requestId),
        decision: 'approved',
      }),
    );
    const done = await waitFor(runId, 'succeeded');
    expect(done.assignments[0]?.attempts).toBe(1);
    expect(done.spend.heldMicros).toBe(0);
    expect(done.spend.unknownMicros).toBe(0);
    expect(world.requests).toHaveLength(2);
    const tail = checked(await client.events(owner, runId, { after, limit: 100 })).events;
    expect(tail[0]).toMatchObject({ seq: after + 1, type: 'approval.resolved' });
    expect(tail.at(-1)?.seq).toBe(done.lastSeq);
    // Approval and state events name the assignment. The ledger identifies the actual caller.
    const calls = await runInDurableObject(env.SWARM_RUN.getByName(runId), (_run, state) =>
      state.storage.sql.exec('SELECT attempt_id, state FROM swarm_call ORDER BY rowid').toArray(),
    );
    expect(calls).toEqual(Array(2).fill({ attempt_id: id, state: 'settled' }));

    const replaced = first.instance !== second.instance;
    console.log(
      JSON.stringify({
        host: 'local workerd',
        idleMs,
        agentRecreated: replaced,
        alarmAtStart: first.alarm !== null,
        sameAttempt: true,
        extraCallsWhileIdle: 0,
        settledCalls: calls.length,
        cursorResumed: true,
      }),
    );
    if (!replaced) throw new Error('Inconclusive. This host kept the idle agent in memory for the whole observation.');
  } finally {
    await client.command(owner, runId, { kind: 'cancel', commandId: crypto.randomUUID() });
  }
});
