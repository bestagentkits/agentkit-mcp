import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { swarmMcp } from '../../src/swarm/agentkit-mcp.js';
import { runSkillSources } from '../../src/swarm/run-skills.js';
import type { WorkStart } from '../../src/swarm/terms.js';
import { KEYRING } from '../gateway/gateway-harness.js';
import { agent, createFilesHarness, owner, SWARM_ON, T0, task, value } from './swarm-harness.js';

const principal = agent({ scopes: ['swarm:read', 'swarm:run', 'skills:read'], expiresAt: T0 / 1000 + 3600 });
const config = parseConfig(
  {
    OAUTH_ISSUER: 'https://as.test',
    MCP_RESOURCE_URL: 'https://gw.test/mcp',
    MODULES: 'gateway',
    DATA_ENCRYPTION_KEYS: KEYRING,
    ...SWARM_ON,
    SWARM_SKILLS_ENABLED: 'true',
    SKILL_LIBRARY_ENABLED: 'true',
  },
  { version: '1' },
);
async function setup() {
  const h = await createFilesHarness([], [{ do: 'hang' }], { skills: await runSkillSources(undefined) });
  Object.defineProperty(h.link.runtime, 'web', { value: async () => ({ ok: true, search: null, agentkitMcp: true }) });
  const services = {
    db: h.db,
    config,
    audit: sqlAuditSink(h.db),
    authenticate: async () => new Response(null, { status: 401 }),
  };
  const request = (
    runId: string,
    method: string,
    params: Record<string, unknown> = {},
    overrides: Record<string, unknown> = {},
  ) =>
    swarmMcp(
      services,
      {
        runId,
        assignmentId: 'main',
        message: {
          jsonrpc: '2.0',
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'agentkit-swarm', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        },
        ...overrides,
      },
      () => h.clock.now,
    );
  return { ...h, request };
}
describe('AgentKit MCP in Pi', () => {
  it('discovers the skill tools only and reads guidance on demand without passing a bearer token', async () => {
    const h = await setup();
    expect(value(await h.service.preview(principal, task())).plan?.join(' ')).toContain('AgentKit MCP');
    const id = await h.started(task(), principal);
    expect(await h.request(id, 'server/discover')).toMatchObject({
      result: { _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'agentkit-mcp' } } },
    });
    const list = (await h.request(id, 'tools/list')) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name).sort()).toEqual([
      'skills_list_available',
      'skills_read',
      'skills_search',
      'skills_store_read',
      'skills_store_search',
    ]);
    const search = await h.request(id, 'tools/call', {
      name: 'skills_search',
      arguments: { query: 'conventional commits' },
    });
    expect(JSON.stringify(search)).toContain('skill://conventional-commits/SKILL.md');
    const answer = await h.request(id, 'tools/call', {
      name: 'skills_read',
      arguments: { uri: 'skill://mcp-tool-design/SKILL.md' },
    });
    expect(answer).toMatchObject({
      result: { content: [{ type: 'text', text: expect.stringContaining('mcp-tool-design') }] },
    });
    expect(await h.rows('SELECT tool_calls FROM swarm_runs')).toEqual([{ tool_calls: 2 }]);
    for (const name of ['skills_install', 'swarm_start', 'gateway_call'])
      expect(await h.request(id, 'tools/call', { name, arguments: {} })).toBeNull();
    expect(await h.request(id, 'tools/list', {}, { owner: 'other' })).toBeNull();
    expect(await h.request(id, 'tools/list', {}, { assignmentId: 'other' })).toBeNull();
    h.clock.now += 3600_000;
    expect(await h.request(id, 'tools/list')).toBeNull();
  });
  it('stops serving the run when the owner stops it', async () => {
    const h = await setup();
    const id = await h.started(task(), principal);
    expect(await h.request(id, 'tools/list')).not.toBeNull();
    await h.db.prepare('UPDATE swarm_runs SET owner_paused = 1 WHERE id = ?').bind(id).run();
    expect(await h.request(id, 'tools/list')).toBeNull();
  });
  it('binds approval to the disclosed grant and refuses to start with a narrower token', async () => {
    const h = await setup();
    await h.asking(principal);
    const answer = value(await h.service.start(principal, task(), 'mcp'));
    if (answer.status !== 'approval_required') throw new Error('Expected an approval');
    expect(answer.approval.plan?.join(' ')).toContain('AgentKit MCP');
    value(await h.service.decideApproval(owner(), answer.approval.approvalId, 'approved'));
    expect(await h.service.start(agent(), task(), 'mcp')).toMatchObject({
      ok: false,
      error: { code: 'approval_mismatch' },
    });
    const id = await h.started(task(), principal);
    expect(await h.request(id, 'tools/list')).not.toBeNull();
  });
  it('respects explicit skill choices and never assumes the missing scope or uses delegated access', async () => {
    for (const [who, work] of [
      [agent(), task()],
      [principal, { ...task(), skills: [] }],
      [principal, { ...task(), skills: ['skill://conventional-commits/SKILL.md'] }],
      [{ ...principal, kind: 'delegated', actors: ['delegate'] }, task()],
    ] satisfies [typeof principal, WorkStart][]) {
      const h = await setup();
      const preview = await h.service.preview(who, work);
      if (preview.ok) expect(preview.value.plan?.join(' ') ?? '').not.toContain('AgentKit MCP');
      const answer = await h.service.start(who, work, 'mcp');
      if (answer.ok && answer.value.status === 'started')
        expect(await h.request(answer.value.run.runId, 'tools/list')).toBeNull();
      else expect(who.kind).toBe('delegated');
    }
  });
});
