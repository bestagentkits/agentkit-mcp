import { afterEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod/v4';
import type { AuditEvent } from '../../src/audit/audit.js';
import type { FirstPartyApiTarget } from '../../src/modules/first-party-api/delegation.js';
import { createFirstPartyApiModule } from '../../src/modules/first-party-api/first-party-module.js';
import { MAX_STRUCTURED_RESULT_CHARS, tool, WRITE } from '../../src/modules/first-party-api/tool-kit.js';
import { connectClient, createTestApp } from '../helpers.js';
import { ACCOUNT_AUDIENCE, CLIENT_ID, CLIENT_SECRET, createFakeAccountApi } from './fake-account-api.js';

const TARGET: FirstPartyApiTarget = {
  moduleId: 'account',
  label: 'Account API',
  audienceVariable: 'ACCOUNT_API_AUDIENCE',
  baseUrl: (config) => config.accountApiUrl,
  audience: (config) => config.accountApiAudience,
};

/** A module whose tools return a result of the requested size, or fail with an unexpected error. */
async function harness() {
  const fake = createFakeAccountApi();
  const events: AuditEvent[] = [];
  const tools = [
    tool({
      name: 'account_probe_size',
      title: 'Probe Size',
      description: 'Returns an object of about `chars` characters.',
      inputSchema: z.object({ chars: z.number().int().min(0) }),
      annotations: WRITE,
      scopes: ['account:read'],
      run: async (_session, { chars }) => ({ blob: 'x'.repeat(chars) }),
    }),
    tool({
      name: 'account_probe_failure',
      title: 'Probe Failure',
      description: 'Fails with an error the gateway does not know.',
      inputSchema: z.object({}),
      annotations: WRITE,
      scopes: ['account:read'],
      run: async (_session, _input, call) => {
        call.attach({ requestId: 'probe-request' });
        throw new RangeError('unexpected');
      },
    }),
  ];
  const module = createFirstPartyApiModule({
    target: TARGET,
    description: 'probe',
    scopes: ['account:read'],
    tools,
    options: { fetch: fake.fetch },
  });
  const { issuer, fetchApp } = await createTestApp(
    {
      MODULES: 'account',
      AGENTKIT_MCP_GATEWAY_CLIENT_ID: CLIENT_ID,
      AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: CLIENT_SECRET,
      ACCOUNT_API_AUDIENCE: ACCOUNT_AUDIENCE,
    },
    {
      modules: [module],
      audit: {
        async record(_principal, event) {
          events.push(event);
        },
      },
    },
  );
  const bearer = await issuer.sign({ scope: 'account:read', sub: 'user-1', client_id: 'client-1', grant_id: 'g-1' });
  return { client: await connectClient(fetchApp, bearer), events };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('first-party tool results', () => {
  it('sends a small object as text and structured content, and a large one as text only', async () => {
    const { client } = await harness();
    const small = await client.callTool({ name: 'account_probe_size', arguments: { chars: 10 } });
    expect(small.structuredContent).toEqual({ blob: 'x'.repeat(10) });
    const large = await client.callTool({
      name: 'account_probe_size',
      arguments: { chars: MAX_STRUCTURED_RESULT_CHARS + 1 },
    });
    expect(large.structuredContent).toBeUndefined();
    const content = large.content as { type: string; text: string }[];
    expect(content).toHaveLength(1);
    expect(JSON.parse(content[0]?.text ?? '').blob).toHaveLength(MAX_STRUCTURED_RESULT_CHARS + 1);
  });

  it('logs an unexpected error once, audits it, and replies with the typed envelope and attached fields', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { client, events } = await harness();
    const result = await client.callTool({ name: 'account_probe_failure', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? '';
    expect(JSON.parse(text).error).toMatchObject({ code: 'internal_error', requestId: 'probe-request' });
    expect(logged.mock.calls).toEqual([['Account API call failed', 'RangeError']]);
    expect(events.at(-1)).toMatchObject({ outcome: 'error', detail: { code: 'internal_error' } });
    expect(JSON.stringify(events)).not.toContain('probe-request');
  });
});
