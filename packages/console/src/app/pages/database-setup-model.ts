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
    hint: 'Use a reporting login with SELECT on the views you want to share in the public schema.',
  },
  { label: 'MySQL', engine: 'mysql', port: 3306, hint: 'Use a read-only login for a MySQL 8 database.' },
  {
    label: 'MongoDB',
    engine: 'mongodb',
    port: 27017,
    hint: 'Use one host and a read-only database user. For an Atlas SRV endpoint, choose MongoDB Atlas.',
  },
  { label: 'SQLite', engine: 'sqlite', hint: 'Use the filename of a read-only snapshot registered by your operator.' },
  {
    label: 'Supabase',
    engine: 'supabase',
    port: 5432,
    database: 'postgres',
    host: 'db.project-ref.supabase.co',
    hint: 'Use the PostgreSQL details in Connect and a dedicated reader. The transaction pooler uses port 6543.',
  },
  {
    label: 'Cloudflare D1',
    engine: 'd1',
    hint: 'Find these IDs in the D1 dashboard. Use a D1 Read token scoped to your account.',
  },
  {
    label: 'Neon',
    engine: 'postgres',
    port: 5432,
    database: 'neondb',
    host: 'ep-name.region.aws.neon.tech',
    hint: 'Copy the host from Connect and choose a read-only role for this branch.',
  },
  {
    label: 'Amazon RDS / Aurora PostgreSQL',
    engine: 'postgres',
    port: 5432,
    host: 'reader.region.rds.amazonaws.com',
    hint: 'Use a TLS-enabled reporting endpoint with a read-only PostgreSQL login.',
  },
  {
    label: 'Amazon RDS / Aurora MySQL',
    engine: 'mysql',
    port: 3306,
    host: 'reader.region.rds.amazonaws.com',
    hint: 'Use a TLS-enabled reporting endpoint with a read-only MySQL login.',
  },
  {
    label: 'PlanetScale MySQL',
    engine: 'mysql',
    port: 3306,
    host: 'region.connect.psdb.cloud',
    hint: 'Create a read-only password for the selected branch and copy the connection details.',
  },
  {
    label: 'TiDB Cloud',
    engine: 'mysql',
    port: 4000,
    host: 'gateway.region.tidbcloud.com',
    hint: 'Use the MySQL connection details and a dedicated reporting user.',
  },
  {
    label: 'MongoDB Atlas',
    engine: 'mongodb',
    srv: true,
    host: 'cluster.name.mongodb.net',
    hint: 'Choose Connect, then Drivers. Use the cluster hostname with the SRV protocol and a read-only user.',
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

const hostPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const validName = /^[a-zA-Z0-9_-]{1,63}$/;
const databaseId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const invalidURL = 'Use a complete connection URL with a read-only user, password, host and database.';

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
      return { error: 'Check the 32-character account ID, database UUID and D1 Read token.' };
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
      if (!form.username.trim() || !form.password || !database)
        return { error: 'Enter the database, username and password.' };
      if (!preset.srv && !portsFor(preset).includes(form.port))
        return { error: 'Choose a supported port for this connector.' };
      const port = preset.srv ? '' : `:${form.port}`;
      const user = encodeURIComponent(form.username.trim());
      const pass = encodeURIComponent(form.password);
      const search = mongo
        ? form.authSource
          ? `?authSource=${encodeURIComponent(form.authSource.trim())}`
          : ''
        : '?sslmode=require';
      input = `${scheme}://${user}:${pass}@${host}${port}/${encodeURIComponent(database)}${search}`;
    }
    const url = new URL(input);
    if (
      !schemeList.includes(url.protocol) ||
      !url.username ||
      !url.password ||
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
    } else if (url.port && !portsFor({ ...preset, srv: false }).includes(url.port))
      return { error: 'Use a supported database port. Switch to individual fields to see the choices.' };
    if (mongo) {
      if (
        !validName.test(url.pathname.slice(1)) ||
        (url.search && !/^\?authSource=[a-zA-Z0-9_-]{1,63}$/.test(url.search))
      )
        return {
          error:
            'MongoDB requires a database name and only supports the authSource option. Use individual fields to set it.',
        };
    } else if (url.search && url.search !== '?sslmode=require')
      return { error: 'Only sslmode=require is supported in a SQL URL. You can enter individual fields instead.' };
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
    roleOnly: false,
    tenantField: '',
    tenant: '',
    objects: [] as SelectedObject[],
    lookup: false,
    operation: '',
    limit: 1,
    metadata: true,
    aggregate: false,
  };
}
export type Access = ReturnType<typeof initialAccess>;
export type ToolGrant = {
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

/** An explicit per-field choice is required for every column that may be returned or used in a filter. */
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

export function toolGrant(engine: Engine, access: Access): Check<ToolGrant> {
  const { objects, tenantField, tenant, roleOnly, lookup, limit, operation } = access;
  if (!roleOnly && (!tenantField || !tenant.trim()))
    return {
      error: 'Select a tenant field and enter the tenant value, or explicitly allow all rows the role can read.',
    };
  if (!objects.length || objects.length > 32) return { error: 'Choose fields from 1 to 32 tables or collections.' };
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
  return { value: { ...scope, objects, tools, operations: [] } };
}
