import type { Provider } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import { contextPolicy } from '../src/compaction.js';
import type { Env } from '../src/env.js';
import { meteredProvider } from '../src/model-gate.js';
import { resolveModel } from '../src/models.js';

describe('a metered model call', () => {
  it('reserves output and tools before applying 75% per-model with no background summary', () => {
    expect(contextPolicy({ contextWindow: 128000, maxTokens: 16000 })).toEqual({
      enabled: true,
      reserveTokens: 56000,
      keepRecentTokens: 20000,
      backgroundTokens: 0,
    });
    expect(contextPolicy({ contextWindow: 32000, maxTokens: 8000 })).toEqual({
      enabled: true,
      reserveTokens: 17000,
      keepRecentTokens: 5000,
      backgroundTokens: 0,
    });
  });
  it.each(['no balance', 'revoked', 'provider error'] as const)(
    'keeps a failed summary out of the answer path (%s)',
    async (reason) => {
      const model = resolveModel({ provider: 'deepseek', model: 'deepseek-flash' }, 'owner', {
        DEEPSEEK_API_KEY: 'x',
      } as Env);
      if (!model.ok) throw Error('model unavailable');
      const inner = fauxProvider({ provider: 'deepseek', models: [{ id: model.entry.model.id }] }).provider as Provider;
      const send = vi.spyOn(inner, 'streamSimple');
      const meter = {
        begin: async () => (reason === 'no balance' ? null : 'compact:fixture:0'),
        settle: vi.fn(async () => {}),
        answered: vi.fn(async () => {}),
        refused: vi.fn(),
        fail: vi.fn(),
      };
      const provider = meteredProvider(inner, {
        entry: model.entry,
        meter,
        compact: true,
        canSend: () => reason === 'provider error',
        timeoutMs: 1000,
      });
      await provider.streamSimple(model.entry.model, { messages: [] } as never).result();
      expect(meter.answered).not.toHaveBeenCalled();
      if (reason === 'provider error') {
        // A faux provider with no responses queued fails after dispatch.
        expect(send).toHaveBeenCalledOnce();
        expect(meter.settle).toHaveBeenCalledWith('compact:fixture:0', { status: 'unknown' });
        expect(meter.fail).toHaveBeenCalledWith(expect.objectContaining({ code: 'provider_unavailable' }));
        return;
      }
      expect(send).not.toHaveBeenCalled();
      if (reason === 'revoked') expect(meter.settle).toHaveBeenCalledWith('compact:fixture:0', { status: 'unsent' });
      else expect(meter.settle).not.toHaveBeenCalled();
    },
  );
  // The rejection would fail this run as an unhandled error.
  it('leaves no unhandled rejection when its object was reset', async () => {
    const model = resolveModel({ provider: 'deepseek', model: 'deepseek-flash' }, 'owner-1', {
      DEEPSEEK_API_KEY: 'x',
    } as Env);
    if (!model.ok) throw new Error('No model');
    const reset = () => {
      throw new Error('The object was reset');
    };
    const fail = vi.fn(reset);
    const meter = {
      begin: async () => reset(),
      settle: async () => reset(),
      answered: async () => reset(),
      refused: reset,
      fail,
    };
    const inner = fauxProvider({ provider: 'deepseek', models: [{ id: model.entry.model.id }] }).provider as Provider;
    const provider = meteredProvider(inner, { entry: model.entry, meter, timeoutMs: 1_000 });
    provider.streamSimple(model.entry.model, { messages: [] } as never);
    await vi.waitFor(() => expect(fail).toHaveBeenCalledOnce());
    await scheduler.wait(50);
  });
});
