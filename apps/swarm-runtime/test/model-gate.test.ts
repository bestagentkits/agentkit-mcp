import type { Provider } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env.js';
import { meteredProvider } from '../src/model-gate.js';
import { resolveModel } from '../src/models.js';

describe('a metered model call', () => {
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
