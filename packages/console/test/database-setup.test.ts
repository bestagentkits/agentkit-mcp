import { describe, expect, it } from 'vitest';
import {
  credentials,
  defaultSelection,
  directSource,
  initialAccess,
  levelFor,
  levelsFor,
  type Preset,
  presets,
  scopedSelection,
  selectAll,
  tlsWarning,
  toggleField,
  toggleShared,
  toolGrant,
} from '../src/app/pages/database-setup-model.js';

const preset = (label: string) => presets.find((p) => p.label === label) as Preset;
function filled(p: Preset) {
  return {
    ...credentials(p),
    host: 'cluster.db.example',
    database: 'reporting',
    username: 'reader',
    password: crypto.randomUUID(),
  };
}
const object = {
  name: 'orders',
  fields: { order_ref: 'string', status: 'string', tenant_id: 'string', cost: 'number' } as const,
};
const results = toggleField([], object, 'status', 'fields');
const both = toggleField(results, object, 'order_ref', 'filters');
const scoped = {
  ...initialAccess(),
  level: 'read' as const,
  roleOnly: false,
  objects: both,
  tenantField: 'tenant_id',
  tenant: 'one',
};

describe('database setup', () => {
  it('offers each connector, private runner enrollment, and named provider presets with the right defaults', () => {
    expect([...new Set(presets.map((p) => p.engine))].sort()).toEqual([
      'd1',
      'mongodb',
      'mysql',
      'postgres',
      'runner',
      'sqlite',
      'supabase',
    ]);
    expect(credentials(preset('TiDB Cloud')).port).toBe('4000');
    expect(credentials(preset('Neon')).database).toBe('neondb');
    expect(credentials(preset('Supabase')).database).toBe('postgres');
    expect(credentials(preset('MongoDB Atlas')).authSource).toBe('admin');
    expect(new Set(presets.map((p) => p.label)).size).toBe(presets.length);
  });
  it('preserves reserved characters in SQL credentials without changing the endpoint', () => {
    for (const label of ['PostgreSQL', 'PlanetScale MySQL', 'Supabase', 'TiDB Cloud']) {
      const p = preset(label);
      const form = filled(p);
      form.username = 'report@example.com';
      form.password += '+#?@%/: ';
      const source = directSource(p, form).value;
      expect(source?.engine).toBe(p.engine);
      const url = new URL(source?.url ?? '');
      expect(url.hostname).toBe(form.host);
      expect(url.port).toBe(form.port);
      expect(decodeURIComponent(url.username)).toBe(form.username);
      expect(decodeURIComponent(url.password) === form.password).toBe(true);
      expect(url.search).toBe('?sslmode=require');
    }
  });
  it('accepts a single Atlas SRV hostname and a named authentication database', () => {
    const p = preset('MongoDB Atlas');
    const form = filled(p);
    expect(directSource(p, form).error).toMatch(/Atlas/);
    form.host = 'cluster.region.mongodb.net';
    const url = new URL(directSource(p, form).value?.url ?? '');
    expect(url.protocol).toBe('mongodb+srv:');
    expect(url.port).toBe('');
    expect(url.search).toBe('?authSource=admin');
    expect(directSource(p, { ...form, authSource: 'a'.repeat(64) }).value).toBeUndefined();
  });
  it('pins D1 to its query endpoint and keeps the provider token separate', () => {
    const p = preset('Cloudflare D1');
    const form = { ...filled(p), account: crypto.randomUUID().replaceAll('-', ''), database: crypto.randomUUID() };
    const source = directSource(p, form).value;
    expect(source?.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${form.account}/d1/database/${form.database}/query`,
    );
    expect(source?.token === form.password).toBe(true);
    expect(directSource(p, { ...form, account: 'other' }).value).toBeUndefined();
    expect(directSource(p, { ...form, password: 'invalid token' }).value).toBeUndefined();
  });
  it('accepts only a registered SQLite filename and never a path', () => {
    const p = preset('SQLite');
    const form = { ...credentials(p), database: 'reports.sqlite3' };
    expect(directSource(p, form).value).toEqual({ engine: 'sqlite', url: 'reports.sqlite3' });
    for (const database of ['../reports.db', '/data/reports.db', 'local', 'reports.db?mode=ro']) {
      expect(directSource(p, { ...form, database }).value).toBeUndefined();
    }
  });
  it('checks host, port, protocol and options and reports failures without including credentials', () => {
    const p = preset('PostgreSQL');
    const form = filled(p);
    expect(directSource(p, { ...form, host: 'details@example.com' }).value).toBeUndefined();
    expect(directSource(p, { ...form, host: '192.0.2.999' }).value).toBeUndefined();
    for (const port of ['', '0', '65536', '5432x', '-1'])
      expect(directSource(p, { ...form, port }).value).toBeUndefined();
    const sql = `postgres://user:${form.password}@reports.test:5432/shop`;
    expect(directSource(p, { ...form, byUrl: true, url: sql }).value?.engine).toBe('postgres');
    for (const url of [
      `${sql}?sslmode=sometimes`,
      `${sql}#fragment`,
      sql.replace('postgres', 'mysql'),
      form.password,
    ]) {
      const result = directSource(p, { ...form, byUrl: true, url });
      expect(result.value === undefined).toBe(true);
      expect(result.error?.includes(form.password)).toBe(false);
    }
  });
  it('accepts any port, any TLS mode, extra options and a login without a password', () => {
    const p = preset('PostgreSQL');
    const form = filled(p);
    const custom = directSource(p, { ...form, port: '15432', host: '203.0.114.10', password: '' }).value;
    expect(custom?.url).toContain('@203.0.114.10:15432/');
    const paste = (url: string, database = '') => directSource(p, { ...form, byUrl: true, database, url }).value?.url;
    const base = 'postgresql://writer:pa%23ss@db.example.test';
    for (const mode of ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'])
      expect(paste(`${base}:6000/shop?sslmode=${mode}&channel_binding=require`)).toContain(`sslmode=${mode}`);
    expect(paste(`${base}/shop`)).toBe(`${base}/shop`);
    expect(paste(base, 'shop')).toBe(`${base}/shop`);
    const mongo = preset('MongoDB Atlas');
    const srv = 'mongodb+srv://u:p@cluster.abc.mongodb.net/?retryWrites=true&w=majority';
    expect(directSource(mongo, { ...filled(mongo), byUrl: true, database: 'shop', url: srv }).value?.url).toContain(
      '.mongodb.net/shop?retryWrites=true',
    );
    const bare = 'mongodb://root:pw@db.example.test:27018';
    const plain = preset('MongoDB');
    const source = directSource(plain, { ...filled(plain), byUrl: true, database: 'shop', url: bare });
    expect(source.value?.url).toBe(`${bare}/shop?authSource=admin`);
    expect(tlsWarning(`${base}/shop?sslmode=disable`)).toMatch(/plain text/);
    expect(tlsWarning(`${base}/shop?sslmode=prefer`)).toMatch(/verified certificate/);
    expect(tlsWarning(`${base}/shop?sslmode=require`)).toBe('');
  });
  it('preselects whole tables, without backup copies or password-like fields, up to the limit', () => {
    const fields = { id: 'string', key_hash: 'string', password: 'string', input_tokens: 'number' } as const;
    const picked = defaultSelection(
      [
        { name: 'users', fields },
        { name: '_bak_users', fields },
        { name: 'orders_backup_2', fields },
        { name: 'secrets_only', fields: { api_token: 'string' } },
      ],
      '',
    );
    const safe = { id: 'string', input_tokens: 'number' };
    expect(picked).toEqual([{ name: 'users', fields: safe, filters: safe }]);
    expect(toolGrant('postgres', { ...initialAccess(), objects: picked }).value).toHaveProperty('roleOnly', true);
    const many = Array.from({ length: 300 }, (_, i) => ({ name: `t${i}`, fields }));
    expect(defaultSelection(many.slice(0, 145), '')).toHaveLength(145);
    expect(defaultSelection(many, '')).toHaveLength(256);
    expect(selectAll([], [{ name: '_bak_users', fields }], '')).toHaveLength(1);
    expect(defaultSelection([object], 'tenant_id')[0]?.fields).not.toHaveProperty('tenant_id');
    const one = toggleShared([], object, 'status');
    expect(one).toEqual([{ name: 'orders', fields: { status: 'string' }, filters: { status: 'string' } }]);
    expect(toggleShared(one, object, 'status')).toEqual([]);
  });
  it('keeps the preset within the size one connection can save', () => {
    const fields = Object.fromEntries(
      Array.from({ length: 32 }, (_, i) => [`long_column_name_${i}`, 'string' as const]),
    );
    const wide = Array.from({ length: 40 }, (_, i) => ({ name: `table_${i}`, fields }));
    for (const objects of [defaultSelection(wide, ''), selectAll([], wide, '')]) {
      expect(objects.length).toBeGreaterThan(0);
      expect(toolGrant('postgres', { ...initialAccess(), objects }).value).toBeDefined();
    }
  });
  it('leaves secret-looking names off and never re-ticks what the owner unticked', () => {
    const hidden = [
      'key',
      'user_pwd',
      'access_key',
      'sessionId',
      'sid',
      'cookie',
      'jwt',
      'otpCode',
      'userSsn',
      'refresh_tokens',
      'id_tokens',
      'otps',
      'keys',
      'pw',
      'taxId',
      'db_url',
      'conn_str',
      'recovery_codes',
      'card_number',
      'iban',
      'connection_string',
      'webhookUrl',
    ];
    const shown = ['id', 'email', 'input_tokens', 'max_tokens', 'monkey', 'passed', 'design'];
    const fields = Object.fromEntries([...hidden, ...shown].map((f) => [f, 'string' as const]));
    const [all] = defaultSelection([{ name: 't', fields }], '');
    expect(Object.keys(all?.fields ?? {})).toEqual(shown);
    const other = { name: 'salaries', fields: { id: 'string' } as const };
    const chosen = toggleShared([], object, 'status');
    expect(scopedSelection(chosen, [object, other], 'tenant_id')).toEqual(chosen);
    expect(scopedSelection(chosen, [object, other], 'status')).toEqual([]);
    expect(selectAll(chosen, [object, other], '').map((o) => [o.name, Object.keys(o.fields)])).toEqual([
      ['orders', ['status']],
      ['salaries', ['id']],
    ]);
  });
  it('keeps the tenant scope complete and excludes the tenant key from results and filters', () => {
    expect(toolGrant('postgres', { ...scoped, roleOnly: false, tenant: '' }).value).toBeUndefined();
    expect(
      toolGrant('postgres', { ...scoped, objects: toggleField(both, object, 'tenant_id', 'filters') }).value,
    ).toBeUndefined();
    const only = toolGrant('postgres', { ...scoped, roleOnly: true }).value;
    expect(only).toHaveProperty('roleOnly', true);
    expect(only).not.toHaveProperty('tenant');
    expect(only).not.toHaveProperty('tenantField');
  });
  it('uses explicit field and filter lists and makes aggregation opt-in for MongoDB only', () => {
    expect(toolGrant('postgres', scoped).value).toEqual({
      objects: [{ name: 'orders', fields: { status: 'string' }, filters: { order_ref: 'string' } }],
      tools: ['db_list_objects', 'db_describe', 'db_select'],
      operations: [],
      tenantField: 'tenant_id',
      tenant: 'one',
    });
    expect(toolGrant('mongodb', { ...scoped, metadata: false }).value?.tools).toEqual(['db_find']);
    expect(toolGrant('mongodb', { ...scoped, metadata: false, aggregate: true }).value?.tools).toEqual([
      'db_find',
      'db_aggregate',
    ]);
    expect(toggleField(results, object, 'status', 'fields')).toEqual([]);
    expect(
      toolGrant('mysql', { ...scoped, objects: toggleField(both, object, 'status', 'fields') }).value,
    ).toBeUndefined();
  });
  it('publishes a narrow lookup with required filters and no structured or metadata tools', () => {
    const access = { ...scoped, lookup: true, operation: 'order_status' };
    expect(toolGrant('mongodb', { ...access, aggregate: true }).value).toMatchObject({
      tools: ['order_status'],
      operations: [
        { name: 'order_status', version: 1, object: 'orders', fields: ['status'], parameters: ['order_ref'], limit: 1 },
      ],
    });
    expect(toolGrant('postgres', { ...access, objects: results }).value).toBeUndefined();
    expect(toolGrant('postgres', { ...access, limit: 201 }).value).toBeUndefined();
    expect(toolGrant('postgres', { ...access, operation: 'db_find' }).value).toBeUndefined();
  });
  it('gives a new connection full access unless the source or the choices rule it out', () => {
    const fresh = { ...initialAccess(), objects: both };
    for (const engine of ['postgres', 'supabase', 'mysql', 'mongodb', 'd1'] as const)
      expect(levelFor(engine, fresh)).toBe('full');
    expect(levelFor('sqlite', fresh)).toBe('read');
    expect(levelsFor('sqlite', fresh)).toEqual(['full', 'read']);
    const tenanted = { ...scoped, level: null };
    expect(levelFor('postgres', tenanted)).toBe('write');
    expect(levelFor('postgres', { ...tenanted, level: 'full' })).toBe('write');
    expect(levelsFor('postgres', { ...fresh, lookup: true })).toEqual(['read']);
  });
  it('grants full access over every table, and writes over the picked ones only when asked', () => {
    expect(toolGrant('postgres', { ...initialAccess(), objects: both }).value).toEqual({
      roleOnly: true,
      allTables: true,
      objects: [],
      operations: [],
      tools: [
        'db_list_objects',
        'db_describe',
        'db_select',
        'db_insert',
        'db_update',
        'db_delete',
        'db_query',
        'db_execute',
      ],
    });
    expect(toolGrant('mongodb', { ...initialAccess(), aggregate: true }).value?.tools).toContain('db_aggregate');
    expect(toolGrant('sqlite', { ...initialAccess(), level: 'full' }).value?.tools).toEqual([
      'db_list_objects',
      'db_describe',
      'db_select',
      'db_query',
    ]);
    const write = toolGrant('postgres', { ...scoped, level: 'write' }).value;
    expect(write?.tools).toEqual([
      'db_list_objects',
      'db_describe',
      'db_select',
      'db_insert',
      'db_update',
      'db_delete',
    ]);
    expect(write?.objects).toEqual(both);
    expect(write).toHaveProperty('tenant', 'one');
  });
});
