import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import { MAX_ALIAS_LENGTH, resolveDirectCall, resolveExposure, toolAlias } from '../../src/modules/gateway/exposure.js';
import {
  BUILTIN_DEFAULT_PROFILE,
  MAX_DIRECT_TOOLS,
  type ProfileFields,
} from '../../src/modules/gateway/profile-store.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { parseCredential } from '../../src/upstream/credential.js';
import { CREDENTIAL, KEYRING, stubResolver } from './gateway-harness.js';

const OWNER = 'user-1';
const SAFE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const OBJECT = { type: 'object', properties: { text: { type: 'string' } } };
/** An upstream's own read-only claim, which the gateway records as a `hinted` read. */
const READ = { readOnlyHint: true };

describe('toolAlias', () => {
  it('keeps a safe, unambiguous <connection>__<tool> as it is', async () => {
    expect(await toolAlias('github', 'search_issues')).toBe('github__search_issues');
    expect(await toolAlias('my-server', 'Get-Item')).toBe('my-server__Get-Item');
  });

  it('replaces unsafe characters and appends a stable hash', async () => {
    const alias = await toolAlias('github', 'repo.list');
    expect(alias).toMatch(/^github__repo_list_[0-9a-f]{8}$/);
    expect(await toolAlias('github', 'repo.list')).toBe(alias);
    // The underscore form is a different tool and keeps its plain alias.
    expect(await toolAlias('github', 'repo_list')).toBe('github__repo_list');
  });

  it('cuts long names to the limit and keeps them distinct', async () => {
    const long = await toolAlias('server', 'x'.repeat(128));
    const shorter = await toolAlias('server', 'x'.repeat(127));
    expect(long).toHaveLength(MAX_ALIAS_LENGTH);
    expect(long).toMatch(SAFE_NAME);
    expect(long).not.toBe(shorter);
    expect(await toolAlias('server', 'x'.repeat(128))).toBe(long);
    const atLimit = `s__${'y'.repeat(MAX_ALIAS_LENGTH - 3)}`;
    expect(await toolAlias('s', 'y'.repeat(MAX_ALIAS_LENGTH - 3))).toBe(atLimit);
  });

  it('hashes names whose split would be ambiguous, so no two tools share an alias', async () => {
    const pairs: Array<[[string, string], [string, string]]> = [
      [
        ['a_', 'b'],
        ['a', '_b'],
      ],
      [
        ['a__b', 'c'],
        ['a', 'b__c'],
      ],
    ];
    for (const [[c1, t1], [c2, t2]] of pairs) {
      const first = await toolAlias(c1, t1);
      const second = await toolAlias(c2, t2);
      expect(first).not.toBe(second);
      expect(first).toMatch(SAFE_NAME);
      expect(second).toMatch(SAFE_NAME);
    }
    expect(await toolAlias('a_', 'b')).not.toBe('a___b');
    expect(await toolAlias('a', '_b')).not.toBe('a___b');
    expect(await toolAlias('a', 'b__c')).toBe('a__b__c');
    expect(await toolAlias('a__b', 'c')).not.toBe('a__b__c');
  });

  it("keeps plain and hashed aliases disjoint, so no tool can take another tool's alias", async () => {
    const hashed = await toolAlias('srv', 'x.y');
    expect(hashed).toMatch(/^srv__x_y_[0-9a-f]{8}$/);
    // A tool named exactly like that alias's tail is hashed itself instead of taking the alias.
    const lookalike = await toolAlias('srv', hashed.slice('srv__'.length));
    expect(lookalike).not.toBe(hashed);
    expect(lookalike).toMatch(/_[0-9a-f]{8}_[0-9a-f]{8}$/);
    // The alias depends only on the connection and tool names.
    expect(await toolAlias('srv', 'x.y')).toBe(hashed);
  });

  it('hashes a tool named exactly 8 hex digits, whose plain alias would end like a hashed one', async () => {
    for (const name of ['deadbeef', '20251231']) {
      const alias = await toolAlias('srv', name);
      expect(alias).not.toBe(`srv__${name}`);
      expect(alias).toMatch(new RegExp(`^srv__${name}_[0-9a-f]{8}$`));
    }
    // Seven or nine hex digits cannot be mistaken for a hash tail.
    expect(await toolAlias('srv', 'deadbee')).toBe('srv__deadbee');
    expect(await toolAlias('srv', 'deadbeef0')).toBe('srv__deadbeef0');
  });
});

/** A gateway context over SQLite with one connection whose catalog the test writes directly. */
async function setup() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const services: ModuleServices = {
    config: parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
      },
      { version: '0.0.0-test' },
    ),
    db,
    audit: sqlAuditSink(db),
    authenticate: async () => new Response(null, { status: 401 }),
  };
  const ctx = await contextLoader({ resolver: stubResolver })(services);
  const connection = await ctx.connections.add(OWNER, {
    name: 'srv',
    url: 'https://upstream.test/mcp',
    credential: parseCredential(CREDENTIAL),
  });
  const catalog = (tools: Array<{ name: string; annotations?: object; inputSchema?: object }>) =>
    ctx.catalog.refresh(
      OWNER,
      connection.id,
      tools.map((tool) => ({ inputSchema: OBJECT, ...tool })),
    );
  /**
   * Records `read` as the gateway's own classification of these tools, with no upstream read-only
   * hint behind it, as a verified read (not a `hinted` one) is stored.
   */
  const verifiedRead = async (...names: string[]) => {
    for (const name of names) {
      await db
        .prepare("UPDATE catalog_tools SET risk = 'read' WHERE owner = ? AND connection_id = ? AND name = ?")
        .bind(OWNER, connection.id, name)
        .run();
    }
  };
  const use = async (name: string, times: number) => {
    for (let i = 0; i < times; i += 1) await ctx.catalog.recordUse(OWNER, connection.id, name);
  };
  const fields = (patch: Partial<ProfileFields>): ProfileFields => ({
    name: 'p',
    mode: 'hybrid',
    hybridLimit: 20,
    connections: null,
    tools: null,
    pinned: [],
    ...patch,
  });
  const useProfile = async (patch: Partial<ProfileFields>, name = 'p') => {
    const created = await ctx.profiles.create(OWNER, { ...fields(patch), name }, true);
    if (!created.ok) throw new Error(created.reason);
  };
  const aliases = async (reserved?: Set<string>) =>
    (await resolveExposure(ctx, OWNER, reserved)).direct.map((entry) => entry.alias);
  return { db, ctx, connection, catalog, verifiedRead, use, useProfile, aliases };
}

describe('resolveExposure', () => {
  it('uses the built-in hybrid default: only used verified reads, most used first', async () => {
    const s = await setup();
    await s.catalog([
      { name: 'read_a' },
      { name: 'read_b' },
      { name: 'read_unused' },
      { name: 'write', annotations: {} },
    ]);
    await s.verifiedRead('read_a', 'read_b', 'read_unused');
    expect((await resolveExposure(s.ctx, OWNER)).profile).toBe(BUILTIN_DEFAULT_PROFILE);
    expect(await s.aliases()).toEqual([]);
    await s.use('read_a', 1);
    await s.use('read_b', 3);
    await s.use('write', 9);
    expect(await s.aliases()).toEqual(['srv__read_b', 'srv__read_a']);
  });

  it('lists pinned tools first, whatever their risk, within the hybrid limit', async () => {
    const s = await setup();
    await s.catalog([{ name: 'read_a' }, { name: 'read_b' }, { name: 'write', annotations: {} }]);
    await s.verifiedRead('read_a', 'read_b');
    await s.use('read_a', 2);
    await s.use('read_b', 1);
    await s.useProfile({ hybridLimit: 2, pinned: [`${s.connection.id}/write`] });
    expect(await s.aliases()).toEqual(['srv__write', 'srv__read_a']);
  });

  it('lists every exposable tool in direct mode, pinned first, then by name', async () => {
    const s = await setup();
    await s.catalog([
      { name: 'b' },
      { name: 'a' },
      { name: 'c' },
      { name: 'not_object', inputSchema: { type: 'string' } },
    ]);
    await s.useProfile({ mode: 'direct', pinned: [`${s.connection.id}/c`] });
    // A tool whose input schema is not an object cannot be an MCP tool; it stays reachable through
    // the meta-tools.
    expect(await s.aliases()).toEqual(['srv__c', 'srv__a', 'srv__b']);
  });

  it(`caps direct mode at ${MAX_DIRECT_TOOLS} tools`, async () => {
    const s = await setup();
    await s.catalog(
      Array.from({ length: MAX_DIRECT_TOOLS + 5 }, (_, i) => ({ name: `t${String(i).padStart(3, '0')}` })),
    );
    await s.useProfile({ mode: 'direct' });
    const aliases = await s.aliases();
    expect(aliases).toHaveLength(MAX_DIRECT_TOOLS);
    expect(aliases[0]).toBe('srv__t000');
  });

  it('lists nothing in on_demand mode, even pinned or used tools', async () => {
    const s = await setup();
    await s.catalog([{ name: 'a', annotations: READ }]);
    await s.use('a', 5);
    await s.useProfile({ mode: 'on_demand', pinned: [`${s.connection.id}/a`] });
    expect(await s.aliases()).toEqual([]);
  });

  it('keeps only the tools the profile selects', async () => {
    const s = await setup();
    await s.catalog([{ name: 'a' }, { name: 'b' }]);
    await s.useProfile({ mode: 'direct', tools: [`${s.connection.id}/b`] });
    expect(await s.aliases()).toEqual(['srv__b']);
    const other = await s.ctx.profiles.create(OWNER, { ...profileFields(), name: 'none', connections: [] }, true);
    expect(other.ok).toBe(true);
    expect(await s.aliases()).toEqual([]);
  });

  it('never shadows a reserved name: a tool whose alias is reserved is not listed', async () => {
    const s = await setup();
    await s.catalog([{ name: 'a' }, { name: 'b' }]);
    await s.useProfile({ mode: 'direct' });
    expect(await s.aliases(new Set(['srv__a']))).toEqual(['srv__b']);
  });

  it('gives each tool the same alias whatever the pin order, usage or listing', async () => {
    const s = await setup();
    const hashedTail = (await toolAlias('srv', 'x.y')).slice('srv__'.length);
    await s.catalog([{ name: 'x.y' }, { name: hashedTail }, { name: 'z' }]);
    const aliasesOf = async () =>
      new Map((await resolveExposure(s.ctx, OWNER)).direct.map((entry) => [entry.tool.name, entry.alias]));
    await s.useProfile({ mode: 'direct', pinned: [`${s.connection.id}/x.y`, `${s.connection.id}/${hashedTail}`] });
    const first = await aliasesOf();
    await s.useProfile(
      { mode: 'direct', pinned: [`${s.connection.id}/${hashedTail}`, `${s.connection.id}/x.y`] },
      'reordered',
    );
    await s.use('z', 3);
    expect(await aliasesOf()).toEqual(first);
    expect(first.get('x.y')).toBe(await toolAlias('srv', 'x.y'));
    expect(first.get(hashedTail)).not.toBe(first.get('x.y'));
    expect(first.size).toBe(3);
  });

  it('lists neither of two tools whose hashed aliases collide, and calls neither', async () => {
    const s = await setup();
    // Two names with the same cut prefix and the same 32-bit name hash.
    const stem = `long_tool_name_${'x'.repeat(50)}_`;
    const [one, two] = [`${stem}68882`, `${stem}96202`];
    expect(await toolAlias('srv', one)).toBe(await toolAlias('srv', two));
    await s.catalog([{ name: one }, { name: two }, { name: 'ok' }]);
    await s.useProfile({ mode: 'direct' });
    expect(await s.aliases()).toEqual(['srv__ok']);
    const profile = await s.ctx.profiles.effective(OWNER);
    expect(await resolveDirectCall(s.ctx, OWNER, profile, await toolAlias('srv', one))).toBe('ambiguous');
  });

  it("auto-fills hybrid only with read tools the owner's policies run without approval", async () => {
    const s = await setup();
    await s.catalog([{ name: 'read_a' }, { name: 'read_b' }]);
    await s.verifiedRead('read_a', 'read_b');
    await s.use('read_a', 2);
    await s.use('read_b', 1);
    expect(await s.aliases()).toEqual(['srv__read_a', 'srv__read_b']);
    await s.db
      .prepare(
        "INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES ('p1', ?, 'tool', ?, 'invoke', 'approve', 1)",
      )
      .bind(OWNER, `${s.connection.id}/read_a`)
      .run();
    expect(await s.aliases()).toEqual(['srv__read_b']);
  });

  it("never auto-fills a tool that is read only by the upstream's own hint, but lists it when pinned", async () => {
    const s = await setup();
    await s.catalog([{ name: 'hinted', annotations: READ }, { name: 'verified' }]);
    await s.verifiedRead('verified');
    await s.use('hinted', 9);
    await s.use('verified', 1);
    // The hinted read runs without approval, yet its own claim cannot earn it a listing.
    expect(await s.aliases()).toEqual(['srv__verified']);
    await s.useProfile({ pinned: [`${s.connection.id}/hinted`] });
    expect(await s.aliases()).toEqual(['srv__hinted', 'srv__verified']);
  });

  it('auto-fills a hinted read of a connection whose annotations the owner trusts', async () => {
    const s = await setup();
    const other = await s.ctx.connections.add(OWNER, {
      name: 'other',
      url: 'https://other.test/mcp',
      credential: parseCredential(CREDENTIAL),
    });
    await s.ctx.catalog.refresh(OWNER, other.id, [{ name: 'hinted', inputSchema: OBJECT, annotations: READ }]);
    await s.catalog([{ name: 'hinted', annotations: READ }, { name: 'verified' }]);
    await s.verifiedRead('verified');
    await s.use('hinted', 5);
    await s.use('verified', 1);
    for (let i = 0; i < 3; i += 1) await s.ctx.catalog.recordUse(OWNER, other.id, 'hinted');
    expect(await s.aliases()).toEqual(['srv__verified']);
    await s.ctx.connections.update(OWNER, s.connection.id, { trustAnnotations: true });
    // Trusted and untrusted candidates merge by use; the untrusted connection's hinted read stays out.
    expect(await s.aliases()).toEqual(['srv__hinted', 'srv__verified']);
    await s.ctx.connections.update(OWNER, other.id, { trustAnnotations: true });
    expect(await s.aliases()).toEqual(['srv__hinted', 'other__hinted', 'srv__verified']);
  });

  it('skips tools that are disabled, quarantined, stale or denied by policy', async () => {
    const s = await setup();
    await s.catalog([
      { name: 'ok' },
      { name: 'disabled' },
      { name: 'drifts' },
      { name: 'vanishes' },
      { name: 'denied' },
      { name: 'hidden' },
    ]);
    await s.useProfile({ mode: 'direct' });
    await s.ctx.catalog.update(OWNER, s.connection.id, 'disabled', { enabled: false });
    await s.db.batch(
      [
        ['invoke', `${s.connection.id}/denied`],
        ['discover', `${s.connection.id}/hidden`],
      ].map(([action, target], i) =>
        s.db
          .prepare(
            "INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES (?, ?, 'tool', ?, ?, 'deny', 1)",
          )
          .bind(`p${i}`, OWNER, target as string, action as string),
      ),
    );
    // A changed definition quarantines `drifts`; leaving it out of the listing makes `vanishes` stale.
    await s.catalog([
      { name: 'ok' },
      { name: 'disabled' },
      { name: 'drifts', annotations: READ },
      { name: 'denied' },
      { name: 'hidden' },
    ]);
    expect(await s.aliases()).toEqual(['srv__ok']);
  });
});

const profileFields = (): ProfileFields => ({
  name: 'p',
  mode: 'direct',
  hybridLimit: 20,
  connections: null,
  tools: null,
  pinned: [],
});

describe('resolveDirectCall', () => {
  it('resolves any exposable tool of the profile, not only the ones hybrid lists', async () => {
    const s = await setup();
    await s.catalog([{ name: 'a' }, { name: 'b' }, { name: 'repo.list' }]);
    await s.verifiedRead('a', 'b');
    await s.use('a', 1);
    await s.useProfile({ hybridLimit: 1 });
    expect(await s.aliases()).toEqual(['srv__a']);
    const profile = await s.ctx.profiles.effective(OWNER);
    const resolved = async (alias: string) => {
      const entry = await resolveDirectCall(s.ctx, OWNER, profile, alias);
      return typeof entry === 'string' ? entry : entry.tool.name;
    };
    expect(await resolved('srv__b')).toBe('b');
    expect(await resolved(await toolAlias('srv', 'repo.list'))).toBe('repo.list');
    expect(await resolved('srv__missing')).toBe('not_found');
    expect(await resolved('nope__a')).toBe('not_found');
    // A tool name that only looks like an alias of another split is checked by recomputing it.
    expect(await resolved('srv__repo_list_00000000')).toBe('not_found');
    await s.ctx.catalog.update(OWNER, s.connection.id, 'b', { enabled: false });
    expect(await resolved('srv__b')).toBe('not_found');
  });

  it('lists and calls a tool named exactly 8 hex digits', async () => {
    const s = await setup();
    await s.catalog([{ name: 'deadbeef' }, { name: '20251231' }]);
    await s.useProfile({ mode: 'direct' });
    const aliases = await s.aliases();
    expect(aliases).toHaveLength(2);
    const profile = await s.ctx.profiles.effective(OWNER);
    for (const alias of aliases) {
      const entry = await resolveDirectCall(s.ctx, OWNER, profile, alias);
      expect(typeof entry === 'string' ? entry : entry.tool.name).toBe(alias.slice('srv__'.length, -9));
    }
    expect(await resolveDirectCall(s.ctx, OWNER, profile, 'srv__deadbeef')).toBe('not_found');
  });

  it('resolves a hashed alias of a row stored before name hashes, and stores its hash', async () => {
    const s = await setup();
    const long = `repo.${'x'.repeat(70)}`;
    await s.catalog([{ name: 'a.b' }, { name: long }, { name: 'a_b' }, { name: 'aXb' }]);
    await s.useProfile({ mode: 'direct' });
    // Rows written before migration 0005 start without a name hash.
    await s.db.prepare('UPDATE catalog_tools SET name_hash = NULL').run();
    const profile = await s.ctx.profiles.effective(OWNER);
    for (const name of ['a.b', long]) {
      const alias = await toolAlias('srv', name);
      expect(await s.aliases()).toContain(alias);
      const entry = await resolveDirectCall(s.ctx, OWNER, profile, alias);
      expect(typeof entry === 'string' ? entry : entry.tool.name).toBe(name);
      const stored = await s.db
        .prepare('SELECT name_hash FROM catalog_tools WHERE name = ?')
        .bind(name)
        .first<{ name_hash: string | null }>();
      expect(stored?.name_hash).toBe(alias.slice(-8));
    }
    expect(await resolveDirectCall(s.ctx, OWNER, profile, 'srv__a_b_00000000')).toBe('not_found');
  });

  it('counts only exposable tools of the profile as sharing an alias, in the listing and on a call', async () => {
    const s = await setup();
    const stem = `long_tool_name_${'x'.repeat(50)}_`;
    const [one, two] = [`${stem}68882`, `${stem}96202`];
    const alias = await toolAlias('srv', one);
    await s.catalog([{ name: one }, { name: two }]);
    await s.useProfile({ mode: 'direct' });
    // A disabled twin is not exposable, so the alias is listed and calls the other tool.
    await s.ctx.catalog.update(OWNER, s.connection.id, two, { enabled: false });
    expect(await s.aliases()).toEqual([alias]);
    let profile = await s.ctx.profiles.effective(OWNER);
    const entry = await resolveDirectCall(s.ctx, OWNER, profile, alias);
    expect(typeof entry === 'string' ? entry : entry.tool.name).toBe(one);

    // An exposable twin blocks the alias even when the mode does not list it.
    await s.ctx.catalog.update(OWNER, s.connection.id, two, { enabled: true });
    await s.verifiedRead(one, two);
    await s.use(one, 1);
    await s.useProfile({ hybridLimit: 5 }, 'hybrid');
    expect(await s.aliases()).toEqual([]);
    profile = await s.ctx.profiles.effective(OWNER);
    expect(await resolveDirectCall(s.ctx, OWNER, profile, alias)).toBe('ambiguous');
  });

  it('resolves nothing in on_demand mode or outside the profile', async () => {
    const s = await setup();
    await s.catalog([{ name: 'a' }]);
    await s.useProfile({ mode: 'on_demand' });
    expect(await resolveDirectCall(s.ctx, OWNER, await s.ctx.profiles.effective(OWNER), 'srv__a')).toBe('not_found');
    await s.useProfile({ mode: 'direct', connections: [] }, 'none');
    expect(await resolveDirectCall(s.ctx, OWNER, await s.ctx.profiles.effective(OWNER), 'srv__a')).toBe('not_found');
  });
});
