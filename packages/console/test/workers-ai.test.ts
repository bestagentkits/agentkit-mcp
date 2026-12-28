import type { DecisionProviderView } from '@agentkit-mcp/core/console-api';
import { describe, expect, it } from 'vitest';
import { workersAiUpdate } from '../src/app/pages/workers-ai.js';

const account = 'a'.repeat(32);
const model = '@cf/meta/llama-3.1-8b-instruct';
const view: DecisionProviderView = {
  providerVersion: crypto.randomUUID(),
  available: true,
  configured: true,
  providers: [
    {
      provider: 'openai_compatible',
      baseUrl: 'https://models.example/v1',
      model: 'custom',
      keySet: true,
      keyHint: 'hint',
    },
    { provider: 'workers_ai', accountId: account, model, keySet: true, keyHint: 'hint' },
  ],
  maxCandidates: 7,
  maxCallsPerDay: 42,
  rerankByDefault: false,
  timeoutMs: 2500,
  revision: 3,
  updatedAt: null,
  usedToday: 1,
  lastFailure: null,
};

describe('Workers AI dashboard', () => {
  it('updates the model without copying hints, changing limits, or moving existing credentials', () => {
    expect(workersAiUpdate(view, 1, account, 'updated', '')).toEqual({
      providers: [
        { provider: 'openai_compatible', baseUrl: 'https://models.example/v1', model: 'custom' },
        { provider: 'workers_ai', accountId: account, model: 'updated' },
      ],
      revision: 3,
      providerVersion: view.providerVersion,
      maxCandidates: 7,
      maxCallsPerDay: 42,
      rerankByDefault: false,
      timeoutMs: 2500,
    });
  });
  it('requires a token for a different account or a new fallback and never replaces a different provider', () => {
    expect(workersAiUpdate(view, 0, account, model, 'placeholder')).toBeNull();
    expect(workersAiUpdate(view, 1, 'b'.repeat(32), model, '')).toBeNull();
    expect(workersAiUpdate(view, 2, account, model, '')).toBeNull();
    const appended = workersAiUpdate(view, 2, account, model, 'placeholder');
    expect(appended?.providers[2]).toEqual({ provider: 'workers_ai', model, accountId: account, key: 'placeholder' });
    expect(view.providers).toHaveLength(2);
  });
  it('does not overwrite settings that could not be read', () => {
    expect(workersAiUpdate({ ...view, configured: false, providers: [] }, 0, account, model, 'placeholder')).toBeNull();
  });
});
