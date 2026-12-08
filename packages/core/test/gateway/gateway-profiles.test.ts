import { describe, expect, it } from 'vitest';
import {
  createProfileStore,
  DEFAULT_HYBRID_LIMIT,
  MAX_HYBRID_LIMIT,
  MAX_PROFILES_PER_OWNER,
} from '../../src/modules/gateway/profile-store.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { auditRows, createGatewayHarness } from './gateway-harness.js';

const MANAGE = 'mcp:manage';

async function setup() {
  const h = await createGatewayHarness();
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  return { ...h, manager, connectionId: added.json.connection.id as string };
}

describe('profiles API', () => {
  it('reports the built-in hybrid default while the owner has stored none', async () => {
    const h = await setup();
    const listed = await h.api('GET', '/profiles', h.manager);
    expect(listed.status).toBe(200);
    expect(listed.json).toMatchObject({
      items: [],
      nextOffset: null,
      effective: {
        id: null,
        builtIn: true,
        isDefault: true,
        mode: 'hybrid',
        hybridLimit: DEFAULT_HYBRID_LIMIT,
        connections: null,
        tools: null,
        pinned: [],
      },
    });
  });

  it('creates, reads, updates and deletes a profile; the first one becomes the default', async () => {
    const h = await setup();
    const created = await h.api('POST', '/profiles', h.manager, {
      name: 'work',
      mode: 'direct',
      connections: [h.connectionId, h.connectionId],
      pinned: [`${h.connectionId}/echo`],
    });
    expect(created.status).toBe(201);
    const work = created.json.profile;
    expect(work).toMatchObject({
      name: 'work',
      builtIn: false,
      isDefault: true,
      mode: 'direct',
      hybridLimit: DEFAULT_HYBRID_LIMIT,
      connections: [h.connectionId],
      tools: null,
      pinned: [`${h.connectionId}/echo`],
    });
    expect((await h.api('GET', `/profiles/${work.id}`, h.manager)).json.profile).toEqual(work);

    const second = await h.api('POST', '/profiles', h.manager, { name: 'quiet', mode: 'on_demand' });
    expect(second.json.profile.isDefault).toBe(false);
    const moved = await h.api('PATCH', `/profiles/${second.json.profile.id}`, h.manager, { isDefault: true });
    expect(moved.json.profile).toMatchObject({ isDefault: true, mode: 'on_demand' });
    expect((await h.api('GET', `/profiles/${work.id}`, h.manager)).json.profile.isDefault).toBe(false);
    expect((await h.api('GET', '/profiles', h.manager)).json.effective.name).toBe('quiet');

    const renamed = await h.api('PATCH', `/profiles/${work.id}`, h.manager, { name: 'focus', hybridLimit: 3 });
    expect(renamed.json.profile).toMatchObject({ name: 'focus', hybridLimit: 3, mode: 'direct' });

    expect((await h.api('DELETE', `/profiles/${second.json.profile.id}`, h.manager)).status).toBe(204);
    // Deleting the default leaves the owner on the built-in default, not on another profile.
    expect((await h.api('GET', '/profiles', h.manager)).json.effective).toMatchObject({ builtIn: true });
    expect((await h.api('DELETE', `/profiles/${second.json.profile.id}`, h.manager)).status).toBe(404);

    const actions = [
      ...(await auditRows(h, 'gateway.profile.add')),
      ...(await auditRows(h, 'gateway.profile.update')),
      ...(await auditRows(h, 'gateway.profile.remove')),
    ];
    expect(actions.map((row) => row.outcome)).toEqual(['success', 'success', 'success', 'success', 'success']);
  });

  it('creates a profile as the new default when asked, moving the default atomically', async () => {
    const h = await setup();
    const first = await h.api('POST', '/profiles', h.manager, { name: 'a' });
    const second = await h.api('POST', '/profiles', h.manager, { name: 'b', isDefault: true });
    expect(second.json.profile.isDefault).toBe(true);
    expect((await h.api('GET', `/profiles/${first.json.profile.id}`, h.manager)).json.profile.isDefault).toBe(false);
    const defaults = await h.db
      .prepare('SELECT COUNT(*) AS n FROM exposure_profiles WHERE owner = ? AND is_default = 1')
      .bind('user-1')
      .first<{ n: number }>();
    expect(defaults?.n).toBe(1);
    // A refused create (name taken) never moves the default.
    expect((await h.api('POST', '/profiles', h.manager, { name: 'a', isDefault: true })).status).toBe(409);
    expect((await h.api('GET', '/profiles', h.manager)).json.effective.name).toBe('b');
  });

  it('refuses invalid names, foreign or malformed references and too many pinned tools', async () => {
    const h = await setup();
    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ name: 'Bad Name' }, 400, 'invalid_name'],
      [{ name: 'p', mode: 'everything' }, 400, 'invalid_request'],
      [{ name: 'p', hybridLimit: MAX_HYBRID_LIMIT + 1 }, 400, 'invalid_request'],
      [{ name: 'p', connections: ['not-mine'] }, 400, 'invalid_target'],
      [{ name: 'p', tools: [`not-mine/echo`] }, 400, 'invalid_target'],
      [{ name: 'p', tools: [h.connectionId] }, 400, 'invalid_target'],
      [{ name: 'p', pinned: [`${h.connectionId}/bad name`] }, 400, 'invalid_target'],
      [{ name: 'p', hybridLimit: 1, pinned: [`${h.connectionId}/a`, `${h.connectionId}/b`] }, 400, 'invalid_request'],
      [{ name: 'p', extra: true }, 400, 'invalid_request'],
    ];
    for (const [body, status, error] of cases) {
      const res = await h.api('POST', '/profiles', h.manager, body);
      expect([res.status, res.json.error]).toEqual([status, error]);
    }
    const ok = await h.api('POST', '/profiles', h.manager, { name: 'p' });
    expect((await h.api('PATCH', `/profiles/${ok.json.profile.id}`, h.manager, {})).status).toBe(400);
    expect(
      (await h.api('PATCH', `/profiles/${ok.json.profile.id}`, h.manager, { connections: ['not-mine'] })).json.error,
    ).toBe('invalid_target');
    expect((await h.api('POST', '/profiles', h.manager, { name: 'p' })).json.error).toBe('name_taken');
    const other = await h.api('POST', '/profiles', h.manager, { name: 'q' });
    const clash = await h.api('PATCH', `/profiles/${other.json.profile.id}`, h.manager, { name: 'p', mode: 'direct' });
    expect([clash.status, clash.json.error]).toEqual([409, 'name_taken']);
    expect((await h.api('GET', `/profiles/${other.json.profile.id}`, h.manager)).json.profile.mode).toBe('hybrid');
  });

  it('keeps a stale connection id from blocking unrelated changes after the connection is deleted', async () => {
    const h = await setup();
    const created = await h.api('POST', '/profiles', h.manager, { name: 'p', connections: [h.connectionId] });
    expect((await h.api('DELETE', `/connections/${h.connectionId}`, h.manager)).status).toBe(204);
    const patched = await h.api('PATCH', `/profiles/${created.json.profile.id}`, h.manager, { mode: 'direct' });
    expect(patched.status).toBe(200);
    expect(patched.json.profile).toMatchObject({ mode: 'direct', connections: [h.connectionId] });
  });

  it(`caps each owner at ${MAX_PROFILES_PER_OWNER} profiles`, async () => {
    const h = await setup();
    for (let i = 0; i < MAX_PROFILES_PER_OWNER; i += 1) {
      expect((await h.api('POST', '/profiles', h.manager, { name: `p${i}` })).status).toBe(201);
    }
    const refused = await h.api('POST', '/profiles', h.manager, { name: 'one-more', isDefault: true });
    expect([refused.status, refused.json.error]).toEqual([409, 'limit_reached']);
    expect((await h.api('GET', '/profiles', h.manager)).json.effective.name).toBe('p0');
    const [denied] = (await auditRows(h, 'gateway.profile.add')).filter((row) => row.outcome === 'denied');
    expect(denied?.detail.reason).toBe('limit_reached');
  });

  it('keeps profiles owner-scoped and changes them only without mcp:invoke', async () => {
    const h = await setup();
    const created = await h.api('POST', '/profiles', h.manager, { name: 'mine' });
    const id = created.json.profile.id as string;
    const stranger = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', `/profiles/${id}`, stranger)).status).toBe(404);
    expect((await h.api('PATCH', `/profiles/${id}`, stranger, { mode: 'direct' })).status).toBe(404);
    expect((await h.api('DELETE', `/profiles/${id}`, stranger)).status).toBe(404);
    expect((await h.api('GET', '/profiles', stranger)).json.items).toEqual([]);

    const agent = await h.token('mcp:manage mcp:invoke', 'user-1', 'agent');
    expect((await h.api('GET', `/profiles/${id}`, agent)).status).toBe(200);
    for (const [method, path, body] of [
      ['POST', '/profiles', { name: 'sneaky', mode: 'direct' }],
      ['PATCH', `/profiles/${id}`, { mode: 'direct' }],
      ['DELETE', `/profiles/${id}`, undefined],
    ] as const) {
      const res = await h.api(method, path, agent, body);
      expect([res.status, res.json.error]).toEqual([403, 'separation_of_duties']);
    }
    expect((await h.api('GET', `/profiles/${id}`, h.manager)).json.profile.mode).toBe('hybrid');
    expect((await h.api('GET', '/profiles', await h.token('mcp:discover mcp:invoke'))).status).toBe(403);
  });

  it('refuses a change on a stale revision with 409 conflict and changes nothing', async () => {
    const h = await setup();
    expect((await h.api('GET', '/profiles', h.manager)).json.effective.revision).toBe(0);
    const created = await h.api('POST', '/profiles', h.manager, { name: 'p' });
    const id = created.json.profile.id as string;
    const read = created.json.profile.revision as number;
    expect(read).toBe(created.json.profile.updatedAt);

    const first = await h.api('PATCH', `/profiles/${id}`, h.manager, { mode: 'direct', revision: read });
    expect(first.status).toBe(200);
    // Every write raises the revision, even two within one millisecond.
    expect(first.json.profile.revision).toBeGreaterThan(read);

    const stale = await h.api('PATCH', `/profiles/${id}`, h.manager, {
      pinned: [`${h.connectionId}/echo`],
      revision: read,
    });
    expect([stale.status, stale.json.error]).toEqual([409, 'conflict']);
    expect((await h.api('GET', `/profiles/${id}`, h.manager)).json.profile).toMatchObject({
      mode: 'direct',
      pinned: [],
      revision: first.json.profile.revision,
    });
    const denied = (await auditRows(h, 'gateway.profile.update')).filter((row) => row.outcome === 'denied');
    expect(denied).toEqual([expect.objectContaining({ target: id, detail: { reason: 'conflict' } })]);

    // A revision alone changes nothing, so it is not an update.
    const empty = await h.api('PATCH', `/profiles/${id}`, h.manager, { revision: first.json.profile.revision });
    expect([empty.status, empty.json.error]).toEqual([400, 'invalid_request']);
    // Without a revision the change applies as before.
    expect((await h.api('PATCH', `/profiles/${id}`, h.manager, { mode: 'hybrid' })).status).toBe(200);
  });

  it('applies the revision inside the write, so a change landing after the read wins over a stale one', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    // A frozen clock: revisions still rise, so a same-millisecond write is never mistaken for the read one.
    const store = createProfileStore(db, () => 1_000);
    const fields = { name: 'p', mode: 'hybrid', hybridLimit: 5, connections: null, tools: null, pinned: [] } as const;
    const created = await store.create('alice', { ...fields, pinned: [] }, false);
    if (!created.ok) throw new Error('create failed');
    const id = created.profile.id as string;
    const read = created.profile.updatedAt as number;
    const other = await store.update('alice', id, { ...fields, pinned: ['c/a'] }, undefined, read);
    expect(other).toMatchObject({ ok: true, profile: { updatedAt: read + 1, pinned: ['c/a'] } });
    const second = await store.create('alice', { ...fields, name: 'q', pinned: [] }, true);
    expect(second.ok).toBe(true);
    // The stale writer would also make its profile the default; neither change lands.
    const stale = await store.update('alice', id, { ...fields, mode: 'direct', pinned: [] }, true, read);
    expect(stale).toEqual({ ok: false, reason: 'conflict' });
    expect(await store.get('alice', id)).toMatchObject({ mode: 'hybrid', pinned: ['c/a'], isDefault: false });
    expect((await store.effective('alice')).name).toBe('q');
  });
});
