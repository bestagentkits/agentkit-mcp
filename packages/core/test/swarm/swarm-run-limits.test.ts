import { describeIssues, RunLimitsSchema, swarmError } from '@agentkit-mcp/swarm';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { countLines, planLines } from '../../src/swarm/team.js';
import { StartInput } from '../../src/swarm/terms.js';
import { agent, code, createSwarmHarness, owner, task, value } from './swarm-harness.js';

const COUNTED = { maxTokens: 500_000, maxToolCalls: 40 };

describe('the token and tool call limits of a run', () => {
  it('shows them before the start, in the terms and in words', async () => {
    const h = await createSwarmHarness();
    const { idempotencyKey: _, ...work } = task('key-1', COUNTED);
    expect(value(await h.service.preview(agent(), work)).terms).toMatchObject(COUNTED);
  });

  it('gives them to the runtime and shows each with what is used', async () => {
    const h = await createSwarmHarness();
    const started = value(await h.service.start(agent(), task('key-1', COUNTED), 'mcp'));
    if (started.status !== 'started') throw new Error(started.status);
    expect(started.message).toContain('At most 500,000 model tokens');
    expect(started.message).toContain('At most 40 tool calls');
    expect(h.link.state.submitted.at(-1)?.limits).toMatchObject(COUNTED);
    expect(value(await h.service.status(owner(), started.run.runId)).counts).toEqual({
      tokens: { max: 500_000, used: 0 },
      toolCalls: { max: 40, used: 0 },
    });
  });

  it('keeps a run without them as it was', async () => {
    const h = await createSwarmHarness();
    const run = await h.started(agent(), task());
    expect(run).not.toHaveProperty('counts');
    const sent = h.link.state.submitted.at(-1)?.limits;
    expect(sent).not.toHaveProperty('maxTokens');
    expect(sent).not.toHaveProperty('maxToolCalls');
  });

  it('holds a repeated call to the limits of the first one', async () => {
    const h = await createSwarmHarness();
    await h.started(agent(), task('key-1', COUNTED));
    // Left out they mean those the request already has, like the spending limit.
    expect(code(await h.service.start(agent(), task('key-1'), 'mcp'))).toBe('ok');
    const other = task('key-1', { ...COUNTED, maxToolCalls: 41 });
    expect(code(await h.service.start(agent(), other, 'mcp'))).toBe('idempotency_conflict');
  });

  it('does not add a limit to a request that was made without one', async () => {
    const h = await createSwarmHarness();
    await h.started(agent(), task());
    expect(code(await h.service.start(agent(), task('key-1', COUNTED), 'mcp'))).toBe('idempotency_conflict');
  });

  it('says in a plan that nothing of them is kept for the closing review', () => {
    const note = 'None of these are kept for the closing review.';
    const facts = { tasks: [], capMicros: null, maxDurationMs: 3_600_000, capabilities: [] };
    expect(planLines({ ...facts, maxTokens: 500_000 })).toContain(note);
    expect(planLines({ ...facts, maxToolCalls: 40 })).toContain(note);
    expect(planLines(facts)).not.toContain(note);
    // A run of one agent has no closing review.
    expect(countLines(COUNTED)).not.toContain(note);
  });

  it.each([[{ maxTokens: 500_000 }], [{ maxToolCalls: 40 }], [COUNTED]])(
    'says what to do when the runtime does not know these limits yet: %o',
    async (limits) => {
      // What a runtime accepts that was built before these limits.
      const older = z.object({ limits: RunLimitsSchema.omit({ maxTokens: true, maxToolCalls: true }) });
      const h = await createSwarmHarness();
      let refusal = '';
      h.link.runtime.submit = async (request) => {
        const parsed = older.safeParse(request);
        if (parsed.success) throw new Error('The older schema took the limits');
        refusal = describeIssues(parsed.error);
        return { ok: false, error: swarmError('invalid_request', refusal) };
      };
      const answer = value(await h.service.start(agent(), task('key-1', limits), 'mcp'));
      if (answer.status !== 'started') throw new Error(answer.status);
      expect(refusal).toMatch(/^limits: Unrecognized key/);
      expect(answer.message).toContain('Nothing ran and nothing was spent');
      expect(answer.message).toContain('cannot limit tokens or tool calls yet');
      expect(answer.message).toContain('ask again without that limit, with a new idempotencyKey');
      expect(answer.message).not.toContain('Unrecognized');
      expect(answer.run).toMatchObject({ reason: { code: 'invalid_request' } });
    },
  );

  it('refuses a token limit that no model call fits in', () => {
    const work = { idempotencyKey: 'key-1', goal: 'Compare three sources' };
    expect(StartInput.safeParse({ ...work, maxTokens: 49_999 }).success).toBe(false);
    expect(StartInput.safeParse({ ...work, maxToolCalls: 0 }).success).toBe(false);
  });
});
