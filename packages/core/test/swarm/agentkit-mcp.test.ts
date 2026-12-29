import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { createGatewayApp } from '../../src/http-app.js';
import { createSkillLibrary, LIBRARY_COLD_BUILDS_PER_LIST } from '../../src/skills/skill-library.js';
import type { SkillxClient } from '../../src/skillx/client.js';
import { runSkillSources } from '../../src/swarm/run-skills.js';
import type { WorkStart } from '../../src/swarm/terms.js';
import { KEYRING } from '../gateway/gateway-harness.js';
import { createLibraryRegistry } from '../skills/library-registry.js';
import { agent, createFilesHarness, interrupting, owner, SWARM_ON, T0, task, value } from './swarm-harness.js';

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
async function setup(skillxClient?: SkillxClient, pauseAt?: string) {
  const h = await createFilesHarness([], [{ do: 'hang' }], { skills: await runSkillSources(undefined) });
  Object.defineProperty(h.link.runtime, 'web', { value: async () => ({ ok: true, search: null, agentkitMcp: true }) });
  const db = pauseAt
    ? interrupting(
        h.db,
        (sql) => sql.includes(pauseAt),
        async () => {
          await h.db.prepare('UPDATE swarm_runs SET owner_paused = 1').run();
        },
      ).db
    : h.db;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => h.clock.now);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const app = createGatewayApp({
    config,
    db,
    skills: await runSkillSources(undefined),
    ...(skillxClient ? { skillxClient } : {}),
  });
  const request = (
    runId: string,
    method: string,
    params: Record<string, unknown> = {},
    overrides: Record<string, unknown> = {},
  ) =>
    app.swarmMcp({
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
    });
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
  it('continues a cold library listing on later exchanges and excludes another owner', async () => {
    const registry = await createLibraryRegistry(['1.0.0']);
    const h = await setup(registry.client);
    const installer = createSkillLibrary({ db: h.db, client: registry.client });
    const slugs = Array.from({ length: LIBRARY_COLD_BUILDS_PER_LIST + 1 }, (_, i) => `s${i}`);
    for (const slug of slugs) {
      await registry.publish(`@acme/${slug}`, '1.0.0');
      await installer.install(principal.subject, `@acme/${slug}`);
    }
    await installer.install('another-owner', '@acme/notes');
    const id = await h.started(task(), principal);
    const list = async () =>
      JSON.stringify(await h.request(id, 'tools/call', { name: 'skills_list_available', arguments: {} }));
    const last = `skill://acme/${slugs.at(-1)}/SKILL.md`;
    expect(await list()).not.toContain(last);
    const next = await list();
    for (const slug of slugs) expect(next).toContain(`skill://acme/${slug}/SKILL.md`);
    expect(next).not.toContain('skill://acme/notes/SKILL.md');
    const read = (uri: string) => h.request(id, 'tools/call', { name: 'skills_read', arguments: { uri } });
    expect(JSON.stringify(await read(last))).toContain('Notes 1.0.0');
    expect(await read('skill://acme/notes/SKILL.md')).toMatchObject({ result: { isError: true } });
  });
  it('records denial when a pause interrupts skill discovery', async () => {
    const h = await setup(undefined, 'FROM skill_installations');
    const id = await h.started(task(), principal);
    expect(await h.request(id, 'tools/call', { name: 'skills_list_available', arguments: {} })).toMatchObject({
      result: { isError: true },
    });
    expect(await h.rows("SELECT outcome FROM audit_events WHERE action = 'swarm.mcp.read'")).toEqual([
      { outcome: 'denied' },
    ]);
  });
  it('withholds the authorized reply if the run stops during the audit write', async () => {
    const h = await setup(undefined, 'INSERT INTO audit_events');
    const id = await h.started(task(), principal);
    expect(await h.request(id, 'tools/call', { name: 'skills_list_available', arguments: {} })).toMatchObject({
      result: { isError: true },
    });
    expect(await h.rows("SELECT outcome FROM audit_events WHERE action = 'swarm.mcp.read'")).toEqual([
      { outcome: 'success' },
    ]);
  });
  it('withholds skill reads for client-paused runs without consuming the read allowance', async () => {
    const h = await setup();
    const id = await h.started(task(), principal);
    await h.db.prepare("UPDATE swarm_runs SET state='paused' WHERE id=?").bind(id).run();
    expect(await h.request(id, 'tools/call', { name: 'skills_list_available', arguments: {} })).toBeNull();
    expect(await h.rows('SELECT tool_calls FROM swarm_runs')).toEqual([{ tool_calls: 0 }]);
    await h.db.prepare("UPDATE swarm_runs SET state='active' WHERE id=?").bind(id).run();
    expect(await h.request(id, 'tools/list')).not.toBeNull();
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
