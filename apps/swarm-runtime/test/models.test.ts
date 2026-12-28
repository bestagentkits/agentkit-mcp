import { exampleAssignment } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.js';
import { isPeak, resolveModel, sessionHeaders, settledCost, worstCase } from '../src/models.js';

const go = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const flash = { provider: 'deepseek', model: 'deepseek-flash' };
const withEnv = (values: Partial<Env>) => values as Env;
const MONDAY = Date.UTC(2026, 11, 21);
const at = (hour: number, day = 0) => MONDAY + (day * 24 + hour) * 3_600_000;

describe('the model catalog', () => {
  const keys = { OPENCODE_API_KEY: 'x', DEEPSEEK_API_KEY: 'y' };

  it.each([
    ['nobody is named', undefined, 'owner-1'],
    ['the name is empty', '', ''],
    ['the name is blank', ' ', ' '],
    ['another person is named', 'owner-1', 'owner-2'],
    ['the name only starts the same', 'owner-1', 'owner-10'],
    ['the case differs', 'owner-1', 'Owner-1'],
    ['an earlier release stored no owner', 'owner-1', undefined],
  ])('refuses OpenCode Go when %s, although there is a key', (_name, named, owner) => {
    const env = withEnv(named === undefined ? keys : { ...keys, SWARM_OPENCODE_OWNER: named });
    const refused = resolveModel(go, owner, env);
    expect(refused).toMatchObject({ ok: false, error: { code: 'provider_denied' } });
    expect(JSON.stringify(refused)).not.toContain('owner-1');
  });

  it('denies private work on both providers even with keys and the right subscriber', () => {
    const env = withEnv({ ...keys, SWARM_OPENCODE_OWNER: 'owner-1' });
    for (const model of [go, flash]) {
      expect(resolveModel(model, 'owner-1', env, 'private')).toMatchObject({
        ok: false,
        error: { code: 'invalid_request' },
      });
    }
  });

  it('allows OpenCode Go to the person it is set up for, with its own key only', () => {
    // A secret typed into a terminal may end with a line break.
    const env = withEnv({ ...keys, SWARM_OPENCODE_OWNER: 'owner-1\n' });
    const allowed = resolveModel(go, 'owner-1', env);
    expect(allowed).toMatchObject({ ok: true, apiKey: 'x', entry: { model: { id: 'deepseek-v4.1-flash' } } });
    expect(resolveModel(flash, 'owner-1', env)).toMatchObject({ ok: true, apiKey: 'y' });
    expect(resolveModel(flash, 'owner-2', env)).toMatchObject({ ok: true, apiKey: 'y' });
    const noKey = withEnv({ SWARM_OPENCODE_OWNER: 'owner-1', DEEPSEEK_API_KEY: 'y' });
    expect(resolveModel(go, 'owner-1', noKey)).toMatchObject({ ok: false, error: { code: 'credential_missing' } });
  });

  it('counts OpenCode Go at the peak price at every hour', () => {
    const found = resolveModel(go, 'owner-1', withEnv({ ...keys, SWARM_OPENCODE_OWNER: 'owner-1' }));
    if (!found.ok) throw new Error('unreachable');
    expect(found.entry.offPeak).toEqual(found.entry.peak);
    expect(found.entry.peak).toEqual({ cachedInput: 6_000, input: 300_000, output: 1_200_000 });
  });

  it('gives one conversation one opaque id, for OpenCode Go only', async () => {
    const env = withEnv({ ...keys, SWARM_OPENCODE_OWNER: 'owner-1' });
    const [subscribed, usual] = [resolveModel(go, 'owner-1', env), resolveModel(flash, 'owner-1', env)];
    if (!subscribed.ok || !usual.ok) throw new Error('unreachable');
    const work = (runId: string, id: string) => ({ runId, assignment: exampleAssignment(id) });
    const first = await sessionHeaders(subscribed.entry, work('swr_one', 'issue-1'));
    expect(first).toEqual({ 'x-opencode-session': expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await sessionHeaders(subscribed.entry, work('swr_one', 'issue-1'))).toEqual(first);
    expect(await sessionHeaders(subscribed.entry, work('swr_one', 'issue-2'))).not.toEqual(first);
    expect(await sessionHeaders(subscribed.entry, work('swr_two', 'issue-1'))).not.toEqual(first);
    expect(await sessionHeaders(usual.entry, work('swr_one', 'issue-1'))).toEqual({});
  });

  it('reserves at the peak price and never below what the call can cost', () => {
    const found = resolveModel(flash, 'owner-1', withEnv({ DEEPSEEK_API_KEY: 'x' }));
    if (!found.ok) throw new Error('unreachable');
    const { entry } = found;
    const usage = {
      input: 1_000_000,
      output: 1_000_000,
      cacheRead: 1_000_000,
      cacheWrite: 0,
      totalTokens: 3_000_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    expect(settledCost(entry, usage, at(12), at(12))).toBe(150_000 + 3_000 + 600_000);
    expect(settledCost(entry, usage, at(2), at(2))).toBe(300_000 + 6_000 + 1_200_000);
    // A call that crosses into peak hours is counted at the higher price.
    expect(settledCost(entry, usage, at(5), at(6))).toBe(1_506_000);
    expect(worstCase(entry, 'x'.repeat(10_000)).micros).toBeGreaterThanOrEqual(10_000 * 0.3 + 32_768 * 1.2);
    expect(worstCase(entry, 'x'.repeat(5_000_000)).micros).toBe(300_000 + Math.ceil(32_768 * 1.2));
    // Input is capped at the context window, output at the limit the request is sent with.
    expect(worstCase(entry, 'x'.repeat(5_000_000)).tokens).toBe(entry.model.contextWindow + 32_768);
  });

  it('knows the peak hours', () => {
    expect([0, 1, 3, 4, 5, 6, 9, 10].map((hour) => isPeak(at(hour)))).toEqual([
      false,
      true,
      true,
      false,
      false,
      true,
      true,
      false,
    ]);
    expect(isPeak(at(2, 5))).toBe(false);
  });
});
