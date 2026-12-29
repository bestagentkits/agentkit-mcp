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
  it.each(['refused', 'revoked'] as const)('sends no summary after a %s reservation', async (reason) => {
    const model = resolveModel({ provider: 'deepseek', model: 'deepseek-flash' }, 'owner', {
      DEEPSEEK_API_KEY: 'x',
    } as Env);
    if (!model.ok) throw Error('model unavailable');
    const inner = fauxProvider({ provider: 'deepseek', models: [{ id: model.entry.model.id }] }).provider as Provider;
    const send = vi.spyOn(inner, 'streamSimple');
    const meter = {
      begin: async () => (reason === 'refused' ? null : 'id'),
      settle: vi.fn(async () => {}),
      answered: vi.fn(async () => {}),
      refused: vi.fn(),
      fail: vi.fn(),
    };
    const provider = meteredProvider(inner, {
      entry: model.entry,
      meter,
      compact: true,
      canSend: () => false,
      timeoutMs: 1000,
    });
    await provider.streamSimple(model.entry.model, { messages: [] } as never).result();
    expect(send).not.toHaveBeenCalled();
    expect(meter.answered).not.toHaveBeenCalled();
    if (reason === 'revoked') expect(meter.settle).toHaveBeenCalledWith('id', { status: 'unsent' });
    else expect(meter.settle).not.toHaveBeenCalled();
  });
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
