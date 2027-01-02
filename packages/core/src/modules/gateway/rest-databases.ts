import type { Hono } from 'hono';
import { recordDurably, recordWithChange } from '../../audit/audit.js';
import { batchChanges } from '../../store/sql.js';
import { traceOf } from '../../telemetry/tracer.js';
import { ConnectionStoreError, type UpstreamConnection } from '../../upstream/connection-model.js';
import {
  AddDatabaseOperation,
  CreateDatabase,
  DatabaseSchema,
  InspectDatabase,
  MAX_DATABASE_DEFINITION_BYTES,
  ManagedDatabase,
  RotateDatabase,
  SetDatabaseAccess,
} from '../../upstream/managed-database.js';
import { isDatabaseWrite } from './database.js';
import { deleteSavedQuery, listDatabaseCalls, listSavedQueries } from './database-records.js';
import { type DatabaseSource, DIRECT_DATABASE_URL } from './database-runtime.js';
import { countConnections, MAX_CONNECTIONS_PER_OWNER } from './limits.js';
import { allowsDirectSource, internalCredential, managedTransport, schemaMatches } from './managed-runner.js';
import { type ApiContext, type ApiEnv, apiError, readBody, refuseServicePrincipal } from './rest-helpers.js';
import { budgetScope } from './service-tenants.js';
import { auditRefresh, refreshConnection } from './upstream-ops.js';
import { connectionView } from './views.js';

const missing = (c: ApiContext) => apiError(c, 404, 'not_found', 'No such database');
const outdated = (c: ApiContext) =>
  apiError(c, 409, 'stale_revision', 'The database changed. Reload and review its definition.');
const invalid = (c: ApiContext) =>
  apiError(c, 400, 'invalid_request', 'Check the source, row scope, fields, filters and operation names.');
const action = 'gateway.database.configure';

/** Scope is fixed on creation. Replacing a login cannot move the connector to another database. */
function sameSource(previous: DatabaseSource, next: DatabaseSource) {
  if (previous.engine !== next.engine) return false;
  if (next.engine === 'sqlite' || next.engine === 'd1') return previous.url === next.url;
  // The login and the driver options may change. The server, port and database may not.
  const destination = (value: string) => {
    const url = new URL(value);
    const port = url.port || { 'mysql:': '3306', 'mongodb:': '27017', 'mongodb+srv:': '' }[url.protocol] || '5432';
    const scheme = url.protocol === 'postgres:' ? 'postgresql:' : url.protocol;
    return `${scheme}//${url.hostname.toLowerCase()}:${port}${url.pathname}`;
  };
  try {
    return destination(previous.url) === destination(next.url);
  } catch {
    return false;
  }
}

// The only text about a failed inspection that leaves the gateway. Driver messages never do.
const inspectFailures: Record<string, string> = {
  invalid_source: 'The gateway does not accept this connection URL. Check its host, database and options.',
  query_timeout: 'The server did not answer within 5 seconds. Check the host, port and firewall.',
  dns: 'The host name could not be resolved.',
  network: 'The server did not accept the connection. Check the host, port and firewall.',
  tls: 'The TLS connection failed: the certificate is not from a public authority, or the server has no TLS. sslmode=disable connects without TLS but sends the password unencrypted.',
  auth: 'The server refused the username or password.',
  database_missing: 'The server has no database with that name.',
  permission: 'The login may not read the schema.',
};

/** A runtime reports a fixed reason and a short driver code. Anything else is ignored. */
function inspectFailure(error: unknown) {
  const { code, reason, driverCode } = (error ?? {}) as Record<string, unknown>;
  const key = [reason, code].find((v): v is string => typeof v === 'string' && Object.hasOwn(inspectFailures, v));
  return {
    message: key ? inspectFailures[key] : undefined,
    detail: {
      ...(key ? { reason: key } : {}),
      ...(typeof driverCode === 'string' && /^[A-Z0-9_]{1,48}$/.test(driverCode) ? { code: driverCode } : {}),
    },
  };
}

async function inspect(c: ApiContext, source: DatabaseSource) {
  const { principal, gateway } = c.var;
  const runtime = gateway.databaseRuntime;
  if (!runtime?.engines.includes(source.engine) || !allowsDirectSource(gateway.destinationPolicy, source))
    return apiError(c, 400, 'unsupported_connector', 'Use an isolated runner for this connector on this deployment.');
  const detail = { engine: source.engine };
  await recordDurably(gateway.db, gateway.audit, principal, {
    action: 'gateway.database.inspect',
    outcome: 'allowed',
    detail,
  });
  try {
    const data = DatabaseSchema.parse({
      objects: await runtime.inspect(
        source,
        AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(8000)]),
        principal.subject,
      ),
    });
    await gateway.audit.record(principal, {
      action: 'gateway.database.inspect',
      outcome: 'success',
      detail: { ...detail, objects: data.objects.length },
    });
    return data;
  } catch (error) {
    const failure = inspectFailure(error);
    await gateway.audit.record(principal, {
      action: 'gateway.database.inspect',
      outcome: 'error',
      detail: { ...detail, ...failure.detail },
    });
    return apiError(
      c,
      400,
      'source_unavailable',
      failure.message ?? 'Could not inspect the database. Check its address, TLS, login and read permissions.',
    );
  }
}

function prepare(c: ApiContext, input: unknown) {
  const result = ManagedDatabase.safeParse(input);
  if (!result.success || JSON.stringify(result.data).length > MAX_DATABASE_DEFINITION_BYTES) return invalid(c);
  const credential = internalCredential(result.data);
  try {
    // Validate a real catalog and reject unknown objects, mismatched types and grants before storage.
    managedTransport(c.var.gateway, c.var.principal.subject, credential);
    return credential;
  } catch {
    return invalid(c);
  }
}

async function populated(c: ApiContext, connection: UpstreamConnection, created = false) {
  const { gateway, principal } = c.var;
  const result = await refreshConnection(gateway, connection, { trace: traceOf(c.req.raw), renewedBy: principal });
  await auditRefresh(gateway, principal, result);
  return c.json(
    {
      connection: connectionView(result.connection),
      ...(result.ok ? { catalog: result.summary } : { error: result.error }),
    },
    created ? 201 : 200,
  );
}

const RAW_TOOLS = ['db_query', 'db_execute'];

/** The definition at another access level, or why it cannot have it. */
function withAccess(binding: ManagedDatabase, access: 'read' | 'write' | 'full'): ManagedDatabase | string {
  const { engine } = binding.source;
  const writes = engine === 'sqlite' ? [] : ['db_insert', 'db_update', 'db_delete'];
  const structured = engine === 'mongodb' ? 'db_find' : 'db_select';
  const reads = binding.tools.filter((tool) => !isDatabaseWrite(tool) && !RAW_TOOLS.includes(tool));
  if (access === 'read') return { ...binding, tools: reads };
  if (access === 'write') {
    if (!writes.length) return 'A SQLite snapshot is read-only.';
    if (!binding.allTables && !binding.tools.includes(structured))
      return 'This connection only runs saved lookups. Create it again with structured reads to let agents write.';
    return { ...binding, tools: [...reads, ...writes] };
  }
  if (binding.tenantField) return 'Custom queries cannot keep to one tenant. Connect again with all rows.';
  return {
    ...binding,
    allTables: true,
    objects: [],
    operations: [],
    tools: [
      'db_list_objects',
      'db_describe',
      structured,
      ...(binding.tools.includes('db_aggregate') ? ['db_aggregate'] : []),
      ...writes,
      'db_query',
      ...(engine === 'sqlite' ? [] : ['db_execute']),
    ],
  };
}

async function replace(c: ApiContext, change: 'rotate' | 'publish' | 'access') {
  const rotation = change === 'rotate';
  const { gateway, principal } = c.var;
  const owner = principal.subject;
  const id = c.req.param('id') ?? '';
  const connection = await gateway.connections.get(owner, id);
  if (connection?.kind !== 'database' || connection.url !== DIRECT_DATABASE_URL) return missing(c);
  const previous = await gateway.connections.peekCredential(owner, id);
  const binding = previous?.database;
  const iv = previous && gateway.connections.sealedIv(previous);
  if (!binding || !iv) return missing(c);

  let next: ManagedDatabase;
  if (rotation) {
    const body = await readBody(c, RotateDatabase);
    if (body instanceof Response) return body;
    if (body.revision !== binding.revision) return outdated(c);
    if (!sameSource(binding.source, body.source))
      return apiError(c, 400, 'invalid_request', 'To change the database destination, create a new connection.');
    next = { ...binding, source: body.source };
  } else if (change === 'access') {
    const body = await readBody(c, SetDatabaseAccess);
    if (body instanceof Response) return body;
    if (body.revision !== binding.revision) return outdated(c);
    const changed = withAccess(binding, body.access);
    if (typeof changed === 'string') return apiError(c, 400, 'invalid_request', changed);
    next = changed;
  } else {
    const body = await readBody(c, AddDatabaseOperation);
    if (body instanceof Response) return body;
    if (body.revision !== binding.revision) return outdated(c);
    if (binding.tools.includes(body.operation.name))
      return apiError(c, 409, 'name_taken', 'Choose a different operation name.');
    next = {
      ...binding,
      operations: [...binding.operations, body.operation],
      tools: [...binding.tools, body.operation.name],
    };
  }
  const prepared = prepare(c, { ...next, revision: crypto.randomUUID(), revisionKey: crypto.randomUUID() });
  if (prepared instanceof Response) return prepared;
  if (rotation) {
    const current = await inspect(c, next.source);
    if (current instanceof Response) return current;
    if (!schemaMatches(next, current.objects)) return invalid(c);
  }
  const sealed = await gateway.vault.encrypt(prepared, { owner, connectionId: id });
  // Only the winning compare-and-swap invalidates approvals. A stale form cannot undo a newer review.
  const guard = {
    sql: 'EXISTS (SELECT 1 FROM upstream_credentials WHERE owner=? AND connection_id=? AND iv=?)',
    params: [owner, id, sealed.iv],
  };
  const now = gateway.now();
  const results = await recordWithChange(gateway.db, gateway.audit, principal, {
    guard,
    event: {
      action,
      outcome: 'success',
      target: id,
      detail: { operation: change, engine: next.source.engine },
    },
    statements: [
      gateway.db
        .prepare(
          'UPDATE upstream_credentials SET key_id=?, iv=?, ciphertext=?, created_at=? WHERE owner=? AND connection_id=? AND iv=?',
        )
        .bind(sealed.keyId, sealed.iv, sealed.ciphertext, now, owner, id, iv),
      gateway.db
        .prepare(
          "UPDATE catalog_tools SET approved_fingerprint=NULL,state='quarantined' WHERE owner=? AND connection_id=? AND " +
            guard.sql,
        )
        .bind(owner, id, ...guard.params),
      gateway.db
        .prepare(
          "UPDATE approvals SET expires_at=?,args_sealed=NULL,call_sealed=NULL WHERE owner=? AND connection_id=? AND status IN ('pending','approved') AND expires_at>? AND " +
            guard.sql,
        )
        .bind(now - 1, owner, id, now - 1, ...guard.params),
    ],
    applied: (rows) => batchChanges(rows[0]) === 1,
  });
  if (!batchChanges(results[0])) return outdated(c);
  return populated(c, connection);
}

export function registerDatabaseRoutes(api: Hono<ApiEnv>) {
  api.use('/databases/*', async (c, next) => {
    if (c.var.principal.kind !== 'user')
      return refuseServicePrincipal(c, action, 'Only a signed-in owner can set up a database');
    return next();
  });
  api.get('/databases/capabilities', (c) =>
    c.json({
      engines: c.var.gateway.destinationPolicy.onlyHosts ? [] : (c.var.gateway.databaseRuntime?.engines ?? []),
    }),
  );
  api.post('/databases/inspect', async (c) => {
    const body = await readBody(c, InspectDatabase);
    if (body instanceof Response) return body;
    const schema = await inspect(c, body.source);
    return schema instanceof Response ? schema : c.json(schema);
  });
  api.post('/databases', async (c) => {
    const { gateway, principal } = c.var;
    if (principal.kind !== 'user')
      return refuseServicePrincipal(c, action, 'Only a signed-in owner can set up a database');
    const body = await readBody(c, CreateDatabase, MAX_DATABASE_DEFINITION_BYTES);
    if (body instanceof Response) return body;
    const { name, ...definition } = body;
    const scope = budgetScope(principal);
    if ((await countConnections(gateway.db, scope)) >= MAX_CONNECTIONS_PER_OWNER)
      return apiError(c, 409, 'limit_reached', 'The connection limit has been reached.');
    const credential = prepare(c, {
      ...definition,
      operations: definition.operations ?? [],
      revision: crypto.randomUUID(),
      revisionKey: crypto.randomUUID(),
    });
    if (credential instanceof Response) return credential;
    const schema = await inspect(c, definition.source);
    if (schema instanceof Response) return schema;
    if (!credential.database || !schemaMatches(credential.database, schema.objects)) return invalid(c);
    let connection: UpstreamConnection;
    try {
      connection = await gateway.connections.add(
        principal.subject,
        { name, kind: 'database', url: DIRECT_DATABASE_URL, credential },
        scope,
      );
    } catch (error) {
      if (error instanceof ConnectionStoreError)
        return apiError(
          c,
          error.code === 'name_taken' || error.code === 'limit_reached' ? 409 : 400,
          error.code,
          'Check the connection name or existing connections.',
        );
      throw error;
    }
    await gateway.audit.record(principal, {
      action,
      outcome: 'success',
      target: connection.id,
      detail: { operation: 'create', engine: definition.source.engine },
    });
    return populated(c, connection, true);
  });
  api.get('/databases/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const connection = await gateway.connections.get(principal.subject, id);
    if (connection?.kind !== 'database') return missing(c);
    if (connection.url !== DIRECT_DATABASE_URL) return c.json({ managed: false });
    const binding = (await gateway.connections.peekCredential(principal.subject, id))?.database;
    if (!binding) return missing(c);
    // Positive selection. The login, provider URL, tenant value and private binding never leave storage here.
    const { allTables, objects, operations, tools, tenantField, revision } = binding;
    return c.json({
      managed: true,
      engine: binding.source.engine,
      allTables,
      objects,
      operations,
      tools,
      tenantField,
      revision,
    });
  });
  api.post('/databases/:id/operations', (c) => replace(c, 'publish'));
  api.post('/databases/:id/rotate', (c) => replace(c, 'rotate'));
  api.post('/databases/:id/access', (c) => replace(c, 'access'));
  // The log and saved queries of any database connection of the signed-in owner, runner ones too.
  const owned = async (c: ApiContext) => {
    const { gateway, principal } = c.var;
    const connection = await gateway.connections.get(principal.subject, c.req.param('id') ?? '');
    return connection?.kind === 'database' ? connection : undefined;
  };
  api.get('/databases/:id/queries', async (c) => {
    const connection = await owned(c);
    if (!connection) return missing(c);
    const { gateway, principal } = c.var;
    const limit = Math.min(Math.max(Number(c.req.query('limit')) || 20, 1), 50);
    const offset = Math.min(Math.max(Math.trunc(Number(c.req.query('offset')) || 0), 0), 10_000);
    return c.json(await listDatabaseCalls(gateway, principal.subject, connection.id, { limit, offset }));
  });
  api.get('/databases/:id/saved', async (c) => {
    const connection = await owned(c);
    if (!connection) return missing(c);
    const { gateway, principal } = c.var;
    return c.json({ items: await listSavedQueries(gateway, principal.subject, connection.id) });
  });
  api.delete('/databases/:id/saved/:name', async (c) => {
    const connection = await owned(c);
    if (!connection) return missing(c);
    const { gateway, principal } = c.var;
    const name = c.req.param('name') ?? '';
    if (!(await deleteSavedQuery(gateway, principal.subject, connection.id, name)))
      return apiError(c, 404, 'not_found', 'No saved query of that name');
    return c.body(null, 204);
  });
}
