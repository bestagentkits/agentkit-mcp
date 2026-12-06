import { describe, expect, it } from 'vitest';
import { createLibraryRegistry, PACKAGE } from '../skills/library-registry.js';
import { auditRows, createGatewayHarness } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const ITEM = '/skills/library/acme/notes';
const SKILL = 'skill://acme/notes/SKILL.md';

async function setup(env: Record<string, string> = { SKILL_LIBRARY_ENABLED: 'true' }) {
  const registry = await createLibraryRegistry();
  const h = await createGatewayHarness(env, {}, { skillxClient: registry.client });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  return { ...h, registry, manager };
}

describe('skill library API', () => {
  it('answers skill_library_unavailable on every route while the library is off', async () => {
    const h = await setup({});
    for (const [method, path, body] of [
      ['GET', '/skills/library', undefined],
      ['POST', '/skills/library', { identity: PACKAGE }],
      ['GET', ITEM, undefined],
      ['PATCH', ITEM, { enabled: false }],
      ['POST', `${ITEM}/update`, {}],
      ['POST', `${ITEM}/rollback`, {}],
      ['DELETE', ITEM, undefined],
    ] as const) {
      const res = await h.api(method, path, h.manager, body);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.json.error).toBe('skill_library_unavailable');
    }
  });

  it('installs, lists, updates, rolls back, disables and removes a package, auditing each change', async () => {
    const h = await setup();
    const installed = await h.api('POST', '/skills/library', h.manager, { identity: PACKAGE, version: '1.0.0' });
    expect(installed.status).toBe(201);
    expect(installed.json.skill).toMatchObject({ identity: PACKAGE, version: '1.0.0', uri: SKILL, revision: 1 });
    const retried = await h.api('POST', '/skills/library', h.manager, { identity: PACKAGE, version: '1.0.0' });
    expect(retried.status).toBe(200);

    const listed = await h.api('GET', '/skills/library', h.manager);
    expect(listed.json).toMatchObject({ items: [{ identity: PACKAGE }], nextOffset: null });

    const updated = await h.api('POST', `${ITEM}/update`, h.manager, { revision: 1 });
    expect(updated.json.skill).toMatchObject({ version: '1.3.0', revision: 2 });
    const stale = await h.api('PATCH', ITEM, h.manager, { enabled: false, revision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('conflict');

    const rolled = await h.api('POST', `/skills/library/@acme/notes/rollback`, h.manager, {});
    expect(rolled.json.skill).toMatchObject({ version: '1.0.0', previous: [{ version: '1.3.0' }] });
    const disabled = await h.api('PATCH', ITEM, h.manager, { enabled: false });
    expect(disabled.json.skill.enabled).toBe(false);
    const read = await h.api('GET', ITEM, h.manager);
    expect(read.json.skill.enabled).toBe(false);

    const removed = await h.api('DELETE', `${ITEM}?revision=${read.json.skill.revision}`, h.manager);
    expect(removed.status).toBe(204);
    expect((await h.api('GET', ITEM, h.manager)).status).toBe(404);

    for (const action of ['install', 'update', 'rollback', 'uninstall']) {
      const rows = await auditRows(h, `gateway.skill.${action}`);
      expect(
        rows.map((row) => row.outcome),
        action,
      ).toEqual(['success']);
      expect(rows[0]?.target).toBe(PACKAGE);
    }
    // The stale disable was refused and audited as denied before the accepted one.
    const disables = await auditRows(h, 'gateway.skill.disable');
    expect(disables.map((row) => row.outcome)).toEqual(['denied', 'success']);
    expect(disables[0]?.detail).toMatchObject({ reason: 'conflict' });
    expect(disables[1]?.detail).toMatchObject({ version: '1.0.0' });
  });

  it('keeps libraries apart and refuses changes from a token that can invoke tools', async () => {
    const h = await setup();
    await h.api('POST', '/skills/library', h.manager, { identity: PACKAGE });
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', '/skills/library', other)).json.items).toEqual([]);
    expect((await h.api('GET', ITEM, other)).status).toBe(404);
    expect((await h.api('DELETE', ITEM, other)).status).toBe(404);

    const agent = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent');
    const refused = await h.api('POST', '/skills/library', agent, { identity: PACKAGE, version: '1.0.0' });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('separation_of_duties');
  });

  it('refuses bad bodies and reserved packages, and maps registry failures', async () => {
    const h = await setup();
    expect((await h.api('POST', '/skills/library', h.manager, { identity: 'notes' })).status).toBe(400);
    expect((await h.api('POST', '/skills/library', h.manager, { identity: PACKAGE, extra: 1 })).status).toBe(400);
    const reserved = await h.api('POST', '/skills/library', h.manager, { identity: '@agentkit/engineer' });
    expect(reserved.status).toBe(403);
    expect(reserved.json.error).toBe('entitlement_required');
    expect((await h.api('DELETE', `${ITEM}?revision=abc`, h.manager)).status).toBe(400);
    h.registry.state.offline = true;
    const offline = await h.api('POST', '/skills/library', h.manager, { identity: PACKAGE });
    expect(offline.status).toBe(503);
    expect(offline.json.error).toBe('registry_unavailable');
  });

  it("serves an installed skill to the owner's MCP sessions next to the built-in skills", async () => {
    const h = await setup();
    await h.api('POST', '/skills/library', h.manager, { identity: PACKAGE });
    const reader = await h.token('skills:read', 'user-1', 'host');
    const client = await h.mcp(reader);
    const read = await client.readResource({ uri: SKILL });
    const first = read.contents[0];
    expect(first && 'text' in first ? first.text : '').toContain('Notes skill 1.3.0.');

    const stranger = await h.mcp(await h.token('skills:read', 'user-2', 'host'));
    await expect(stranger.readResource({ uri: SKILL })).rejects.toThrow();
  });
});
