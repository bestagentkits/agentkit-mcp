import { isSecretField } from '@agentkit-mcp/core/console-api';
import type { Level } from '../database-access.js';
/** Only this page handles the direct credential. Its model is never persisted or sent to the router. */
export type Engine = 'postgres' | 'supabase' | 'mysql' | 'mongodb' | 'd1' | 'sqlite';
export interface Preset {
  label: string;
  engine: Engine | 'runner';
  host?: string;
  port?: number;
  database?: string;
  srv?: boolean;
  hint: string;
}

export const presets: Preset[] = [
  {
    label: 'PostgreSQL',
    engine: 'postgres',
    port: 5432,
    hint: 'Use a login for the public schema with only the rights agents should have. A read-only login blocks changes.',
  },
  {
    label: 'MySQL',
    engine: 'mysql',
    port: 3306,
    hint: 'Connect a MySQL 8 database. A read-only login blocks changes.',
  },
  {
    label: 'MongoDB',
    engine: 'mongodb',
    port: 27017,
    hint: 'Use one host. A read-only database user blocks changes. For an Atlas SRV endpoint, choose MongoDB Atlas.',
  },
  { label: 'SQLite', engine: 'sqlite', hint: 'Use the filename of a read-only snapshot registered by your operator.' },
  {
    label: 'Supabase',
    engine: 'supabase',
    port: 5432,
    database: 'postgres',
    host: 'db.project-ref.supabase.co',
    hint: 'Use the PostgreSQL details in Connect, ideally with a dedicated login. The transaction pooler uses port 6543.',
  },
  {
    label: 'Cloudflare D1',
    engine: 'd1',
    hint: 'Find these IDs in the D1 dashboard. A D1 Read token blocks changes; use an Edit token to allow them.',
  },
  {
    label: 'Neon',
    engine: 'postgres',
    port: 5432,
    database: 'neondb',
    host: 'ep-name.region.aws.neon.tech',
    hint: 'Copy the host from Connect and choose a role for this branch.',
  },
  {
    label: 'Amazon RDS / Aurora PostgreSQL',
    engine: 'postgres',
    port: 5432,
    host: 'reader.region.rds.amazonaws.com',
    hint: 'Use a TLS-enabled endpoint. A read-only login or reader endpoint blocks changes.',
  },
  {
    label: 'Amazon RDS / Aurora MySQL',
    engine: 'mysql',
    port: 3306,
    host: 'reader.region.rds.amazonaws.com',
    hint: 'Use a TLS-enabled endpoint. A read-only login or reader endpoint blocks changes.',
  },
  {
    label: 'PlanetScale MySQL',
    engine: 'mysql',
    port: 3306,
    host: 'region.connect.psdb.cloud',
    hint: 'Create a password for the selected branch and copy the connection details.',
  },
  {
    label: 'TiDB Cloud',
    engine: 'mysql',
    port: 4000,
    host: 'gateway.region.tidbcloud.com',
    hint: 'Use the MySQL connection details and a dedicated user.',
  },
  {
    label: 'MongoDB Atlas',
    engine: 'mongodb',
    srv: true,
    host: 'cluster.name.mongodb.net',
    hint: 'Choose Connect, then Drivers. Use the cluster hostname with the SRV protocol.',
  },
  {
    label: 'Database runner',
    engine: 'runner',
    hint: 'For a private network or local snapshot, run the connector near your database. Use the HTTPS endpoint and a grant for one tenant.',
  },
];

export function credentials(preset: Preset) {
  return {
    host: '',
    port: String(preset.port ?? ''),
    database: preset.database ?? '',
    username: '',
    password: '',
    byUrl: false,
    url: '',
    account: '',
    authSource: preset.srv ? 'admin' : '',
  };
}
export type Credentials = ReturnType<typeof credentials>;
export type Source = { engine: Engine; url: string; token?: string };
export type Check<T> = { value: T; error?: never } | { value?: never; error: string };

const pgPorts = ['5432', '5433', '6543'];
const mysqlPorts = ['3306', '3307', '4000'];
export const portsFor = ({ engine, srv }: Preset) =>
  engine === 'mongodb' ? (srv ? [] : ['27017']) : engine === 'mysql' ? mysqlPorts : pgPorts;

const hostPattern =
  /^(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}|(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))$/i;
const validName = /^[a-zA-Z0-9_-]{1,63}$/;
const databaseId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const invalidURL =
  'Use a connection URL such as scheme://user:password@host:port/database. Percent-encode #, / and ? in the password.';
const sslModes = [
  'disable',
  'disabled',
  'allow',
  'prefer',
  'preferred',
  'no-verify',
  'require',
  'required',
  'verify-ca',
  'verify_ca',
  'verify-full',
  'verify_identity',
];
const validPort = (port: string) => /^[0-9]{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;

/** A short warning when a pasted URL turns certificate checks off. Never blocks the connection. */
export function tlsWarning(url: string) {
  const query = url.toLowerCase().split('?')[1] ?? '';
  if (/(^|&)(sslmode=disabled?|ssl-mode=disabled|ssl=(false|0)|tls=false)(&|$)/.test(query))
    return 'This URL turns encryption off. The password and results cross the network in plain text.';
  if (
    /(^|&)(ssl-?mode=(allow|prefer|preferred|no-verify)|sslaccept=accept_invalid_certs|tls(insecure|allowinvalidcertificates)=true)(&|$)/.test(
      query,
    )
  )
    return 'This URL does not require a verified certificate. Someone on the network path could read the password.';
  return '';
}

export function directSource(preset: Preset, form: Credentials): Check<Source> {
  const { engine } = preset;
  const database = form.database.trim();
  if (engine === 'runner') return { error: 'Use the runner endpoint and grant.' };
  if (engine === 'sqlite') {
    return /^[a-zA-Z0-9_-]{1,64}\.(db|sqlite3?)$/.test(database)
      ? { value: { engine, url: database } }
      : { error: 'Enter the registered .db, .sqlite or .sqlite3 filename without a path.' };
  }
  if (engine === 'd1') {
    const account = form.account.trim();
    if (
      !/^[a-f0-9]{32}$/i.test(account) ||
      !databaseId.test(database) ||
      !/^[\x21-\x7e]{1,4096}$/.test(form.password.trim())
    )
      return { error: 'Check the 32-character account ID, database UUID and D1 API token.' };
    return {
      value: {
        engine,
        url: `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/query`,
        token: form.password.trim(),
      },
    };
  }
  const mongo = engine === 'mongodb';
  const scheme = mongo ? (preset.srv ? 'mongodb+srv' : 'mongodb') : engine === 'mysql' ? 'mysql' : 'postgresql';
  const schemeList =
    scheme === 'postgresql' ? ['postgres:', 'postgresql:'] : mongo ? ['mongodb+srv:', 'mongodb:'] : ['mysql:'];
  try {
    let input = form.url.trim();
    if (!form.byUrl) {
      const host = form.host.trim();
      if (!hostPattern.test(host))
        return { error: 'Enter just the database hostname, without a protocol, port or path.' };
      const name = form.username.trim();
      if (!database) return { error: 'Enter the database name.' };
      if (!name && (!mongo || form.password)) return { error: 'Enter the username.' };
      if (!preset.srv && !validPort(form.port.trim())) return { error: 'Enter a port from 1 to 65535.' };
      const port = preset.srv ? '' : `:${Number(form.port.trim())}`;
      const password = form.password ? `:${encodeURIComponent(form.password)}` : '';
      const login = name ? `${encodeURIComponent(name)}${password}@` : '';
      const search = mongo
        ? form.authSource
          ? `?authSource=${encodeURIComponent(form.authSource.trim())}`
          : ''
        : '?sslmode=require';
      input = `${scheme}://${login}${host}${port}/${encodeURIComponent(database)}${search}`;
    }
    const url = new URL(input);
    // Copied strings often end at the host. Take the name from the database field then.
    if (database && (url.pathname === '' || url.pathname === '/')) {
      url.pathname = `/${encodeURIComponent(database)}`;
      // Without a path MongoDB signs in against `admin`. Keep that when adding one.
      if (mongo && url.username && !url.searchParams.has('authSource'))
        url.searchParams.set('authSource', form.authSource.trim() || 'admin');
    }
    if (
      !schemeList.includes(url.protocol) ||
      (!url.username && (!mongo || url.password)) ||
      url.port === '0' ||
      url.hostname.length > 253 ||
      !hostPattern.test(url.hostname) ||
      [url.username, url.password, url.pathname].some((s) => /\p{Cc}/u.test(decodeURIComponent(s))) ||
      url.hash ||
      !/^\/[^/]+$/.test(url.pathname) ||
      url.href.length > 8192
    )
      return { error: invalidURL };
    if (url.protocol === 'mongodb+srv:') {
      if (url.port || !url.hostname.toLowerCase().endsWith('.mongodb.net'))
        return { error: 'Use an Atlas SRV hostname ending in .mongodb.net without a port.' };
    }
    if (mongo) {
      if (!validName.test(url.pathname.slice(1))) return { error: 'Enter a database name of letters, digits, _ or -.' };
      const authSource = url.searchParams.get('authSource');
      if (authSource !== null && !validName.test(authSource))
        return { error: 'The authentication database is a name of up to 63 letters, digits, _ or -.' };
    } else {
      const mode = url.searchParams.get('sslmode') ?? url.searchParams.get('ssl-mode');
      if (mode !== null && !sslModes.includes(mode.toLowerCase()))
        return { error: 'Use sslmode disable, allow, prefer, require, verify-ca or verify-full, or leave it out.' };
    }
    return { value: { engine, url: url.href } };
  } catch {
    return { error: invalidURL };
  }
}

export type Fields = Record<string, 'string' | 'number' | 'boolean'>;
export interface InspectedObject {
  name: string;
  fields: Fields;
}
export interface SelectedObject extends InspectedObject {
  filters: Fields;
}

export function initialAccess() {
  return {
    roleOnly: true,
    tenantField: '',
    tenant: '',
    objects: [] as SelectedObject[],
    /** Share every table, including later ones, instead of the ticked list. */
    allTables: false,
    lookup: false,
    operation: '',
    limit: 1,
    metadata: true,
    aggregate: false,
    /** What the owner picked; null takes the default for this source. */
    level: null as Level | null,
  };
}
export type Access = ReturnType<typeof initialAccess>;
export type ToolGrant = {
  allTables?: true;
  objects: SelectedObject[];
  tools: string[];
  operations: {
    name: string;
    version: number;
    object: string;
    fields: string[];
    parameters: string[];
    limit: number;
  }[];
} & ({ roleOnly: true } | { tenantField: string; tenant: string });

const leftover = /^_|(^|_)(bak|backup|tmp|temp|old)(_|\d|$)/i;
export const MAX_OBJECTS = 256;
/** The gateway takes a definition of up to 1 MiB; leave room for the login and the tools. */
const MAX_SELECTION_BYTES = 900_000;

/** Fields offered for a table. The tenant field is private; password-like fields start off. */
export function fieldsOf(object: InspectedObject, tenantField: string) {
  const names = Object.keys(object.fields).filter((f) => f.toLowerCase() !== tenantField.toLowerCase());
  return { all: names, safe: names.filter((f) => !isSecretField(f)) };
}

/** A whole table: every field that is not password-like, returned and usable as an exact filter. */
export function wholeObject(object: InspectedObject, tenantField: string): SelectedObject | undefined {
  const fields = Object.fromEntries(fieldsOf(object, tenantField).safe.map((f) => [f, object.fields[f]])) as Fields;
  return Object.keys(fields).length ? { name: object.name, fields, filters: { ...fields } } : undefined;
}

/** The ready-to-save preset: every table except backups and scratch copies, up to the connection limit. */
export function defaultSelection(objects: InspectedObject[], tenantField: string): SelectedObject[] {
  return objects
    .filter((o) => !leftover.test(o.name) && (!tenantField || o.fields[tenantField] === 'string'))
    .flatMap((o) => wholeObject(o, tenantField) ?? [])
    .reduce<SelectedObject[]>(addWithin, []);
}

/** Adds a table only while the connection still has room for it. */
function addWithin(picked: SelectedObject[], next: SelectedObject) {
  const all = [...picked, next];
  return all.length <= MAX_OBJECTS && JSON.stringify(all).length <= MAX_SELECTION_BYTES ? all : picked;
}

/** A change of row scope keeps what the owner unticked: it only ever removes from the selection. */
export function scopedSelection(selected: SelectedObject[], objects: InspectedObject[], tenantField: string) {
  if (!tenantField) return selected;
  const without = (fields: Fields) =>
    Object.fromEntries(Object.entries(fields).filter(([f]) => f.toLowerCase() !== tenantField.toLowerCase())) as Fields;
  return selected.flatMap((s) => {
    if (objects.find((o) => o.name === s.name)?.fields[tenantField] !== 'string') return [];
    const fields = without(s.fields);
    return Object.keys(fields).length ? [{ ...s, fields, filters: without(s.filters) }] : [];
  });
}

/** Adds every other table, backups included, and leaves the fields already chosen as they are. */
export function selectAll(selected: SelectedObject[], objects: InspectedObject[], tenantField: string) {
  return objects
    .filter((o) => !selected.some((s) => s.name === o.name))
    .flatMap((o) => wholeObject(o, tenantField) ?? [])
    .reduce<SelectedObject[]>(addWithin, selected);
}

/** One checkbox per field: what agents can read they can also filter on. */
export function toggleShared(objects: SelectedObject[], object: InspectedObject, field: string) {
  const selected = objects.find((x) => x.name === object.name);
  const on = !!selected && Object.hasOwn(selected.fields, field);
  let next = objects;
  for (const mode of ['fields', 'filters'] as const) {
    const has = Object.hasOwn(next.find((x) => x.name === object.name)?.[mode] ?? {}, field);
    if (has === on) next = toggleField(next, object, field, mode);
  }
  return next;
}

export function toggleField(
  objects: SelectedObject[],
  object: InspectedObject,
  field: string,
  mode: 'fields' | 'filters',
) {
  const existing = objects.find((x) => x.name === object.name) ?? { name: object.name, fields: {}, filters: {} };
  const changed = { ...existing[mode] };
  const type = object.fields[field];
  if (!type) return objects;
  if (Object.hasOwn(changed, field)) delete changed[field];
  else changed[field] = type;
  const next = { ...existing, [mode]: changed };
  const rest = objects.filter((x) => x.name !== object.name);
  return Object.keys(next.fields).length || Object.keys(next.filters).length ? [...rest, next] : rest;
}

/** The levels a new connection can have with these choices, the widest first. */
export function levelsFor(engine: Engine, { lookup, tenantField }: Access): Level[] {
  if (lookup) return ['read'];
  const levels: Level[] = engine === 'sqlite' ? ['read'] : ['write', 'read'];
  if (!tenantField) levels.unshift('full');
  return levels;
}

/** Full access unless the choices rule it out. A SQLite snapshot starts on plain reads. */
export function levelFor(engine: Engine, access: Access): Level {
  const levels = levelsFor(engine, access);
  if (access.level && levels.includes(access.level)) return access.level;
  return engine === 'sqlite' ? 'read' : (levels[0] as Level);
}

export function toolGrant(engine: Engine, access: Access): Check<ToolGrant> {
  const level = levelFor(engine, access);
  if (level === 'full') {
    const tools = ['db_list_objects', 'db_describe', engine === 'mongodb' ? 'db_find' : 'db_select'];
    if (engine === 'mongodb' && access.aggregate) tools.push('db_aggregate');
    if (engine !== 'sqlite') tools.push('db_insert', 'db_update', 'db_delete');
    tools.push('db_query');
    if (engine !== 'sqlite') tools.push('db_execute');
    return { value: { roleOnly: true, allTables: true, objects: [], tools, operations: [] } };
  }
  const writes = level === 'write' ? ['db_insert', 'db_update', 'db_delete'] : [];
  const { allTables, objects, tenantField, tenant, roleOnly, lookup, limit, operation } = access;
  if (!roleOnly && (!tenantField || !tenant.trim()))
    return {
      error: 'Enter the tenant value, or switch back to all rows.',
    };
  if (allTables && !lookup) {
    const scope = roleOnly ? { roleOnly: true as const } : { tenantField, tenant };
    const tools = ['db_list_objects', 'db_describe', engine === 'mongodb' ? 'db_find' : 'db_select'];
    if (engine === 'mongodb' && access.aggregate) tools.push('db_aggregate');
    return { value: { ...scope, allTables: true, objects: [], tools: [...tools, ...writes], operations: [] } };
  }
  if (!objects.length || objects.length > MAX_OBJECTS)
    return { error: `Choose 1 to ${MAX_OBJECTS} tables or collections.` };
  if (JSON.stringify(objects).length > MAX_SELECTION_BYTES)
    return { error: 'That is too many fields for one connection. Untick a few tables.' };
  for (const obj of objects) {
    const projected = Object.keys(obj.fields);
    const filters = Object.keys(obj.filters);
    if (!projected.length) return { error: 'Select at least one return field for each included object.' };
    if (projected.length > 32 || filters.length > 32)
      return { error: 'Choose up to 32 return fields and 32 filters per object.' };
    if (!roleOnly && [...projected, ...filters].some((f) => f.toLowerCase() === tenantField.toLowerCase()))
      return { error: 'The tenant field is private and cannot be exposed.' };
  }
  const scope = roleOnly ? { roleOnly: true as const } : { tenantField, tenant };
  const object = objects[0];
  if (lookup && object) {
    if (objects.length !== 1)
      return { error: 'A saved lookup reads one table or collection. Choose fields from just one.' };
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(operation) ||
      operation.startsWith('db_') ||
      Object.hasOwn(Object.prototype, operation) ||
      operation === 'prototype'
    )
      return {
        error:
          'Enter a tool name of up to 63 letters, digits or underscores. Begin with a letter or underscore and avoid the db_ prefix.',
      };
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { error: 'Choose a row limit from 1 to 200.' };
    const parameters = Object.keys(object.filters);
    if (!parameters.length) return { error: 'Select at least one required filter for this lookup.' };
    return {
      value: {
        ...scope,
        objects,
        tools: [operation],
        operations: [
          { name: operation, object: object.name, version: 1, fields: Object.keys(object.fields), parameters, limit },
        ],
      },
    };
  }
  const tools = access.metadata ? ['db_list_objects', 'db_describe'] : [];
  tools.push(engine === 'mongodb' ? 'db_find' : 'db_select');
  if (engine === 'mongodb' && access.aggregate) tools.push('db_aggregate');
  return { value: { ...scope, objects, tools: [...tools, ...writes], operations: [] } };
}

/**
 * The connector the form starts on: the one a link asks for, else the first usable one. A connector
 * this gateway cannot dial itself starts on the database runner, and says which one was asked for.
 */
export function startingPreset(engines: readonly string[], wanted: string | null) {
  const usable = (preset: Preset) => preset.engine === 'runner' || engines.includes(preset.engine);
  const asked = presets.find((preset) => preset.engine === wanted);
  if (!asked) return { preset: presets.find(usable) as Preset, unavailable: null };
  if (usable(asked)) return { preset: asked, unavailable: null };
  return { preset: presets.find((preset) => preset.engine === 'runner') as Preset, unavailable: asked.label };
}
