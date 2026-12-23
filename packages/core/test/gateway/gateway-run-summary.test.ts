import { describe, expect, it } from 'vitest';
import { auditRows, createGatewayHarness, payload } from './gateway-harness.js';

const ON = { OBSERVABILITY_ENABLED: 'true' };
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const READ = 'observability:read';

describe('run summary surface', () => {
  it('tells the person what an agent did, with the same answer over MCP and REST', async () => {
    const h = await createGatewayHarness(ON);
    expect((await h.addConnection(await h.token(MANAGE, 'user-1', 'console'))).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'nightly-job'));
    const call = (tool: string) =>
      agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool, arguments: { text: 'a private sentence' } },
      });
    expect((await call('echo')).isError).toBeFalsy();
    expect(payload(await call('fails')).status).toBe('approval_required');
    expect((await auditRows(h, 'gateway.tool.invoke')).map((row) => row.detail.effect)).toEqual(
      expect.arrayContaining(['read', 'unknown']),
    );

    const bearer = await h.token(READ, 'user-1', 'reader');
    const window = {
      since: new Date(Date.now() - 3_600_000).toISOString(),
      until: new Date(Date.now()).toISOString(),
    };
    const query = new URLSearchParams(window).toString();
    const rest = await h.api('GET', `/observability/runs?${query}`, bearer);
    expect(rest.status).toBe(200);
    expect(rest.json).toMatchObject({
      swarm: 'off',
      stoppedAt: null,
      needsYou: [{ kind: 'approval', count: 1, names: ['fails'] }],
      runs: [
        {
          kind: 'agent',
          app: 'nightly-job',
          ongoing: true,
          headline: 'nightly-job made 1 call: nothing was changed.',
          calls: { total: 1, succeeded: 1, waited: 1 },
        },
      ],
    });
    expect(JSON.stringify(rest.json)).not.toContain('private sentence');
    const reader = await h.mcp(bearer);
    const tool = payload(await reader.callTool({ name: 'observability_get_run_summary', arguments: window }));
    expect(tool).toEqual(rest.json);
    // Another person sees nothing of it.
    const other = await h.api('GET', `/observability/runs?${query}`, await h.token(READ, 'user-2'));
    expect(other.json).toMatchObject({ runs: [], needsYou: [] });
  });

  it('needs observability:read and refuses what it does not know', async () => {
    const h = await createGatewayHarness(ON);
    expect((await h.api('GET', '/observability/runs', await h.token(`${MANAGE} ${AGENT}`))).status).toBe(403);
    const bearer = await h.token(READ);
    for (const query of ['limit=0', 'limit=51', 'owner=user-2', 'since=yesterday']) {
      expect((await h.api('GET', `/observability/runs?${query}`, bearer)).status, query).toBe(400);
    }
  });
});
