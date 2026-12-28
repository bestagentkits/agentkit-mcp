import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FUNCTION_APPROVED_CALL_QUERIES,
  FUNCTION_CALL_OVERHEAD_QUERIES,
  FUNCTION_NESTED_CALL_QUERIES,
  FUNCTION_OFFERED_APPROVALS_QUERIES,
} from '../../src/modules/gateway/function-runner.js';
import { WORKERS_FREE_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { echoFunction, type FunctionSetup, setupFunctions } from './function-harness.js';
import type { Payload } from './gateway-harness.js';
import { onlyAgentSends } from './gateway-harness.js';

/**
 * D1 queries of a function call (ADR 0043), measured with `countingDatabase`: the constants the
 * broker charges before each nested call are the measured costs, so a call refused for its budget
 * is refused before it would have spent past the deployment's per-request ceiling.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

const PAID = { GATEWAY_FUNCTIONS_ENABLED: 'true', SCHEDULED_RUN_BUDGET: 'paid' };

const looping = (count: number, tool = 'echo') => `async function main(input, tools) {
  const codes = [];
  for (let i = 0; i < ${count}; i += 1) {
    const r = await tools.call('upstream', '${tool}', { text: 'x' });
    codes.push(r.ok ? 'ok' : r.error.code);
  }
  return { said: codes.join(',') };
}`;

async function measure(h: FunctionSetup, args: Record<string, unknown>) {
  const before = h.queries();
  const result = await h.call(args);
  return { queries: h.queries() - before, result: result.structuredContent as Payload };
}

describe('reusable functions: D1 budget', () => {
  it('pins the overhead of a call and the cost of each nested call', async () => {
    const h = await setupFunctions(PAID);
    for (const count of [0, 1, 3]) {
      await h.saveApproved(echoFunction({ name: `loop_${count}`, source: looping(count) }));
    }
    const none = await measure(h, { name: 'loop_0', input: { text: 'x' } });
    const one = await measure(h, { name: 'loop_1', input: { text: 'x' } });
    const three = await measure(h, { name: 'loop_3', input: { text: 'x' } });
    expect(none.queries).toBe(FUNCTION_CALL_OVERHEAD_QUERIES);
    const read = one.queries - none.queries;
    expect(read).toBe(11);
    expect(three.queries - none.queries).toBe(3 * read);
    expect(read).toBeLessThanOrEqual(FUNCTION_NESTED_CALL_QUERIES);

    // A write held for approval, then the call that consumes the approval.
    await h.saveApproved(
      echoFunction({
        name: 'write',
        source: looping(1, 'hop_meta'),
        tools: [{ server: 'upstream', tool: 'hop_meta' }],
      }),
    );
    const held = await measure(h, { name: 'write', input: { text: 'x' } });
    expect(held.result.status).toBe('approval_required');
    expect(held.queries - FUNCTION_CALL_OVERHEAD_QUERIES).toBe(FUNCTION_NESTED_CALL_QUERIES);
    const approvalId = held.result.approvals[0].approvalId as string;
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${approvalId}/decision`, h.manager, { decision: 'approved' });
    const consumed = await measure(h, { name: 'write', input: { text: 'x' }, approvals: [approvalId] });
    expect(consumed.result.status).toBe('completed');
    // The offered ids are resolved once, before the run, by one charged query.
    expect(consumed.queries - FUNCTION_CALL_OVERHEAD_QUERIES - FUNCTION_OFFERED_APPROVALS_QUERIES).toBe(
      FUNCTION_APPROVED_CALL_QUERIES,
    );
    // A call the gateway sent itself once it was approved costs no more to collect.
    const again = await measure(h, { name: 'write', input: { text: 'x' } });
    const sentId = again.result.approvals[0].approvalId as string;
    await h.api('POST', `/approvals/${sentId}/decision`, h.manager, { decision: 'approved' });
    const collected = await measure(h, { name: 'write', input: { text: 'x' }, approvals: [sentId] });
    expect(collected.result.status).toBe('completed');
    expect(collected.queries - FUNCTION_CALL_OVERHEAD_QUERIES - FUNCTION_OFFERED_APPROVALS_QUERIES).toBeLessThanOrEqual(
      FUNCTION_APPROVED_CALL_QUERIES,
    );
  });

  it('refuses the nested call that would pass the Workers Free budget, before it is sent', async () => {
    const h = await setupFunctions();
    const fits = Math.floor(
      (WORKERS_FREE_RUN_BUDGET.queries - FUNCTION_CALL_OVERHEAD_QUERIES) / FUNCTION_NESTED_CALL_QUERIES,
    );
    expect(fits).toBe(3);
    await h.saveApproved(echoFunction({ name: 'many', source: looping(fits + 1), maxToolCalls: 25 }));
    const run = await measure(h, { name: 'many', input: { text: 'x' } });
    expect(run.result.output).toEqual({ said: [...Array(fits).fill('ok'), 'budget_exceeded'].join(',') });
    expect(h.upstreamCalls).toEqual(Array(fits).fill('echo'));
    expect(run.queries).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries);
    const refused = (run.result.calls as Payload[]).at(-1);
    expect(refused).toMatchObject({ status: 'refused', code: 'budget_exceeded' });
  });
});
