import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env.js';
import { isPeak, resolveModel, settledCost, worstCase } from '../src/models.js';

const go = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
const flash = { provider: 'deepseek', model: 'deepseek-flash' };
const withEnv = (values: Partial<Env>) => values as Env;
const MONDAY = Date.UTC(2026, 11, 21);
const at = (hour: number, day = 0) => MONDAY + (day * 24 + hour) * 3_600_000;

describe('the model catalog', () => {
  it('allows OpenCode Go only when its subscriber runs the runtime', () => {
    const key = { OPENCODE_GO_API_KEY: 'x', DEEPSEEK_API_KEY: 'y' };
    for (const flag of [undefined, '', 'false', '1']) {
      const values = flag === undefined ? key : { ...key, SELF_HOST_OPENCODE_GO: flag };
      expect(resolveModel(go, withEnv(values))).toMatchObject({ ok: false, error: { code: 'provider_denied' } });
    }
    const allowed = resolveModel(go, withEnv({ ...key, SELF_HOST_OPENCODE_GO: 'true' }));
    expect(allowed).toMatchObject({ ok: true, apiKey: 'x', entry: { model: { id: 'deepseek-v4.1-flash' } } });
    expect(resolveModel(go, withEnv({ SELF_HOST_OPENCODE_GO: 'true', DEEPSEEK_API_KEY: 'y' }))).toMatchObject({
      ok: false,
      error: { code: 'credential_missing' },
    });
  });

  it('reserves at the peak price and never below what the call can cost', () => {
    const found = resolveModel(flash, withEnv({ DEEPSEEK_API_KEY: 'x' }));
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
    expect(worstCase(entry, 'x'.repeat(10_000))).toBeGreaterThanOrEqual(10_000 * 0.3 + 32_768 * 1.2);
    expect(worstCase(entry, 'x'.repeat(5_000_000))).toBe(300_000 + Math.ceil(32_768 * 1.2));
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
