import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import { MAX_ALIAS_LENGTH, resolveExposure, toolAlias } from '../../src/modules/gateway/exposure.js';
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

  it('derives a different hashed candidate for each salt', async () => {
    const plain = await toolAlias('a', 'b');
    const salted = await toolAlias('a', 'b', 1);
    expect(salted).not.toBe(plain);
    expect(salted).toMatch(/^a__b_[0-9a-f]{8}$/);
    expect(await toolAlias('a', 'b', 2)).not.toBe(salted);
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
  const useProfile = async (patch: Partial<ProfileFields>) => {
    const created = await ctx.profiles.create(OWNER, fields(patch), true);
    if (!created.ok) throw new Error(created.reason);
  };
  const aliases = async (reserved?: Set<string>) =>
    (await resolveExposure(ctx, OWNER, reserved)).direct.map((entry) => entry.alias);
  return { db, ctx, connection, catalog, use, useProfile, aliases };
}

describe('resolveExposure', () => {
  it('uses the built-in hybrid default: only used read-only tools, most used first', async () => {
    const s = await setup();
    await s.catalog([
      { name: 'read_a', annotations: READ },
      { name: 'read_b', annotations: READ },
      { name: 'read_unused', annotations: READ },
      { name: 'write', annotations: {} },
    ]);
    expect((await resolveExposure(s.ctx, OWNER)).profile).toBe(BUILTIN_DEFAULT_PROFILE);
    expect(await s.aliases()).toEqual([]);
    await s.use('read_a', 1);
    await s.use('read_b', 3);
    await s.use('write', 9);
    expect(await s.aliases()).toEqual(['srv__read_b', 'srv__read_a']);
  });

  it('lists pinned tools first, whatever their risk, within the hybrid limit', async () => {
    const s = await setup();
    await s.catalog([
      { name: 'read_a', annotations: READ },
      { name: 'read_b', annotations: READ },
      { name: 'write', annotations: {} },
    ]);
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

  it('never shadows a reserved name: the colliding tool gets a hashed alias instead', async () => {
    const s = await setup();
    await s.catalog([{ name: 'a' }]);
    await s.useProfile({ mode: 'direct' });
    const [alias] = await s.aliases(new Set(['srv__a']));
    expect(alias).toMatch(/^srv__a_[0-9a-f]{8}$/);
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
