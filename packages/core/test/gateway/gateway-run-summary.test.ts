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

  it('tells each saved workflow run once, by how it went', async () => {
    const h = await createGatewayHarness({ ...ON, GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const manager = await h.token(MANAGE, 'user-1', 'console');
    expect((await h.addConnection(manager)).status).toBe(201);
    const steps = (tool: string) => [{ id: 'only', server: 'upstream', tool, arguments: { text: 'x' } }];
    const save = async (name: string, tool: string) =>
      (await h.api('POST', '/workflows', manager, { name, steps: steps(tool) })).json.workflow.id as string;
    await save('reads', 'echo');
    const changing = await save('changing', 'fails');
    await save('waiting', 'fails');
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'nightly-job'));
    const run = async (args: Record<string, unknown>) =>
      payload(await agent.callTool({ name: 'mcp_run_workflow', arguments: args }));
    expect((await run({ workflow: 'reads' })).status).toBe('completed');
    expect((await run({ workflow: 'reads' })).status).toBe('completed');
    const held = await run({ workflow: 'changing' });
    expect((await run({ workflow: 'waiting' })).status).toBe('blocked');
    await h.api('PUT', `/workflows/${changing}`, manager, { name: 'changing', steps: steps('echo') });
    expect((await run({ runId: held.runId, approvalId: held.approvalId })).error.code).toBe('workflow_changed');

    // A window that starts 7 days before the moment the request was made is not too long.
    const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const answer = await h.api('GET', `/observability/runs?since=${since}`, await h.token(READ, 'user-1', 'reader'));
    expect(answer.status).toBe(200);
    const [seen] = answer.json.runs;
    const told = seen.workflows.map((item: { name: string; status: string; count: number; errorCode: string }) => [
      item.name,
      item.status,
      item.count,
      item.errorCode,
    ]);
    expect(told).toHaveLength(3);
    expect(told).toEqual(
      expect.arrayContaining([
        ['reads', 'completed', 2, null],
        ['changing', 'failed', 1, 'workflow_changed'],
        ['waiting', 'blocked', 1, null],
      ]),
    );
    expect(seen.problems).toEqual([]);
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
