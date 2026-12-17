import { afterEach, describe, expect, it, vi } from 'vitest';
import { echoFunction, type FunctionSetup, setupFunctions } from './function-harness.js';
import { auditRows, type Payload } from './gateway-harness.js';

/**
 * Calling a function again after a person approved a held nested call (ADR 0043): the calls that
 * completed before the hold are answered from the sealed continuation instead of being sent again,
 * the offered approval ids are resolved once, up front, and an approval is used only for the exact
 * server, tool and arguments it was given for.
 */

afterEach(() => vi.restoreAllMocks());

const WRITE_SOURCE = `async function main(input, tools) {
  const read = await tools.call('upstream', 'echo', { text: input.text });
  const write = await tools.call(input.server ?? 'upstream', 'hop_meta', { text: input.text });
  if (!write.ok) return { said: 'held:' + write.error.code };
  return { said: read.content[0].text + '+' + write.content[0].text };
}`;

const INPUT = {
  type: 'object',
  properties: { text: { type: 'string' }, server: { type: 'string' } },
  required: ['text'],
  additionalProperties: false,
};

const writer = (servers: string[] = ['upstream']) =>
  echoFunction({
    name: 'writer',
    source: WRITE_SOURCE,
    inputSchema: INPUT,
    tools: [{ server: 'upstream', tool: 'echo' }, ...servers.map((server) => ({ server, tool: 'hop_meta' }))],
  });

async function approveAll(h: FunctionSetup): Promise<string[]> {
  const pending = (await h.api('GET', '/approvals?status=pending', h.manager)).json.items as Payload[];
  for (const item of pending) {
    expect((await h.api('POST', `/approvals/${item.id}/decision`, h.manager, { decision: 'approved' })).status).toBe(
      200,
    );
  }
  return pending.map((item) => item.id as string);
}

describe('reusable functions: resuming after approval', () => {
  it('answers the calls before the hold from the continuation, so a retry sends no write twice', async () => {
    const h = await setupFunctions();
    await h.saveApproved(writer());
    const held = (await h.call({ name: 'writer', input: { text: 'w' } })).structuredContent as Payload;
    expect(held.status).toBe('approval_required');
    expect(typeof held.continuation).toBe('string');
    expect(held.message).toContain('continuation');
    expect(h.upstreamCalls).toEqual(['echo']);

    // Not decided yet: held again, still without sending the first call again.
    const again = (
      await h.call({
        name: 'writer',
        input: { text: 'w' },
        approvals: [held.approvals[0].approvalId],
        continuation: held.continuation,
      })
    ).structuredContent as Payload;
    expect(again.status).toBe('approval_required');
    expect(again.calls.map((call: Payload) => call.status)).toEqual(['replayed', 'approval_required']);
    expect(h.upstreamCalls).toEqual(['echo']);

    const [latest] = (await approveAll(h)).slice(-1);
    const done = (
      await h.call({
        name: 'writer',
        input: { text: 'w' },
        approvals: [latest],
        continuation: again.continuation,
      })
    ).structuredContent as Payload;
    expect(done).toMatchObject({ status: 'completed', output: { said: 'w+meta' } });
    expect(done.calls.map((call: Payload) => call.status)).toEqual(['replayed', 'ok']);
    expect(done.calls[0].invocationId).toBe(held.calls[0].invocationId);
    expect(h.upstreamCalls).toEqual(['echo', 'hop_meta']);
  });

  it('refuses a continuation for another input, another caller, or one that was altered', async () => {
    const h = await setupFunctions();
    await h.saveApproved(writer());
    const held = (await h.call({ name: 'writer', input: { text: 'w' } })).structuredContent as Payload;
    const token = held.continuation as string;
    const tampered = `${token.slice(0, -8)}AAAAAAAA`;
    for (const args of [
      { input: { text: 'other' }, continuation: token },
      { input: { text: 'w' }, continuation: tampered },
      { input: { text: 'w' }, continuation: 'not-a-continuation' },
    ]) {
      const refused = await h.call({ name: 'writer', ...args });
      expect(refused.isError).toBe(true);
      expect(h.payload(refused).error).toMatchObject({ code: 'continuation_invalid' });
    }
    const otherAgent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'user-1', 'other-agent'));
    const stolen = await otherAgent.callTool({
      name: 'mcp_call_function',
      arguments: { name: 'writer', input: { text: 'w' }, continuation: token },
    });
    expect(h.payload(stolen).error).toMatchObject({ code: 'continuation_invalid' });
    expect(h.upstreamCalls).toEqual(['echo']);
  });

  it('reads offered approval ids once, in one charged query, however many are offered', async () => {
    const h = await setupFunctions();
    await h.saveApproved(
      echoFunction({
        name: 'three',
        maxToolCalls: 25,
        source: `async function main(input, tools) {
          const codes = [];
          for (let i = 0; i < 3; i += 1) { const r = await tools.call('upstream', 'echo', { text: 'x' }); codes.push(r.ok ? 'ok' : r.error.code); }
          return { said: codes.join(',') };
        }`,
      }),
    );
    const measure = async (args: Record<string, unknown>) => {
      const before = h.queries();
      const result = (await h.call(args)).structuredContent as Payload;
      return { queries: h.queries() - before, result };
    };
    const plain = await measure({ name: 'three', input: { text: 'x' } });
    const bogus = Array.from({ length: 10 }, () => crypto.randomUUID());
    const offered = await measure({ name: 'three', input: { text: 'x' }, approvals: bogus });
    expect(offered.result.output).toEqual({ said: 'ok,ok,ok' });
    expect(offered.queries).toBe(plain.queries + 1);
  });

  it('offers an approval only to a call on the server it was given for', async () => {
    const h = await setupFunctions();
    expect((await h.addConnection(h.manager, 'mirror')).status).toBe(201);
    await h.saveApproved(writer(['upstream', 'mirror']));
    // A held write on the mirror, approved by a person.
    const mirrored = (await h.call({ name: 'writer', input: { text: 'w', server: 'mirror' } }))
      .structuredContent as Payload;
    expect(mirrored.approvals[0]).toMatchObject({ server: 'mirror', tool: 'hop_meta' });
    const [mirrorApproval] = await approveAll(h);
    // The same tool and arguments on another server: not covered, so that call is held again
    // instead of failing on an approval for another connection, and the approval stays unused.
    const other = (await h.call({ name: 'writer', input: { text: 'w' }, approvals: [mirrorApproval] }))
      .structuredContent as Payload;
    expect(other.status).toBe('approval_required');
    expect(other.approvals[0]).toMatchObject({ server: 'upstream', tool: 'hop_meta' });
    const mirroredAgain = (
      await h.call({
        name: 'writer',
        input: { text: 'w', server: 'mirror' },
        approvals: [mirrorApproval],
      })
    ).structuredContent as Payload;
    expect(mirroredAgain).toMatchObject({ status: 'completed', output: { said: 'w+meta' } });
    expect((await auditRows(h, 'gateway.approval.consume')).map((row) => row.target)).toEqual([mirrorApproval]);
  });

  it("refuses an owner's second run at once as runtime_busy, retryable, audited as denied", async () => {
    const h = await setupFunctions();
    await h.saveApproved(echoFunction());
    let release: () => void = () => undefined;
    h.hook.current = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const first = h.call({ name: 'say', input: { text: 'one' } });
    await vi.waitFor(() => expect(h.upstreamCalls).toEqual(['echo']));
    const busy = await h.call({ name: 'say', input: { text: 'two' } });
    expect(busy.isError).toBe(true);
    expect(h.payload(busy).error).toMatchObject({ code: 'runtime_busy', retryable: true });
    h.hook.current = null;
    release();
    expect((await first).structuredContent).toMatchObject({ status: 'completed', output: { said: 'one' } });
    const calls = await auditRows(h, 'gateway.function.call');
    expect(calls.map((row) => [row.outcome, row.detail.reason ?? null])).toEqual([
      ['denied', 'runtime_busy'],
      ['success', null],
    ]);
  });
});
