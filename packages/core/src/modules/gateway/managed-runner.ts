import { assertPublicUrl, type DestinationPolicy } from '../../net/destination-policy.js';
import type { UpstreamCredential } from '../../upstream/credential.js';
import type { ManagedDatabase } from '../../upstream/managed-database.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import type { GatewayContext } from './context.js';
import { type DatabaseObject, type DatabaseSource, DIRECT_DATABASE_URL } from './database-runtime.js';

/** A fresh bearer is internal to the MCP exchange. The database login is never a transport header. */
export function internalCredential(database: ManagedDatabase): UpstreamCredential {
  return { type: 'api_key', headers: { Authorization: `Bearer ${crypto.randomUUID()}` }, database };
}

export function schemaMatches(definition: ManagedDatabase, objects: DatabaseObject[]) {
  const map = new Map(objects.map((object) => [object.name, object.fields]));
  return definition.objects.every((selected) => {
    const fields = map.get(selected.name);
    if (!fields || (definition.tenantField && fields[definition.tenantField] !== 'string')) return false;
    return [...Object.entries(selected.fields), ...Object.entries(selected.filters)].every(
      ([name, type]) => Object.hasOwn(fields, name) && fields[name] === type,
    );
  });
}

// Enforce gateway-specific exclusions for inspection and every catalog or data operation.
// Driver registration validates the full provider URL and pins public connections separately.
export function allowsDirectSource(policy: DestinationPolicy, source: DatabaseSource): boolean {
  if (policy.onlyHosts) return false;
  if (source.engine === 'sqlite') return true;
  try {
    const host = new URL(source.url).hostname;
    assertPublicUrl(`https://${host}`, { ...policy, allowPrivateNetworks: false });
    return true;
  } catch {
    return false;
  }
}

export function managedTransport(ctx: GatewayContext, owner: string, credential: UpstreamCredential): typeof fetch {
  const { database: db, headers } = credential;
  const runtime = ctx.databaseRuntime;
  if (
    !db ||
    !runtime ||
    !runtime.engines.includes(db.source.engine) ||
    !allowsDirectSource(ctx.destinationPolicy, db.source)
  ) {
    throw new UpstreamError('blocked_destination', 'This database route is unavailable');
  }
  const roleOnly = db.roleOnly === true && db.tenantField === undefined && db.tenant === undefined;
  if (!roleOnly && (db.roleOnly || !db.tenantField || !db.tenant)) {
    throw new UpstreamError('blocked_destination', 'Choose a valid database row scope');
  }
  let handle: ReturnType<typeof runtime.create>;
  try {
    handle = runtime.create(
      {
        source: db.source,
        revisionKey: db.revisionKey,
        ...(roleOnly ? {} : { tenantField: db.tenantField }),
        ...(db.allTables ? { allTables: true } : {}),
        objects: db.objects,
        operations: db.operations,
        grants: [
          {
            bearer: headers?.Authorization?.slice(7),
            ...(roleOnly ? {} : { tenant: db.tenant }),
            tools: db.tools,
            objects: db.objects.map(({ name }) => name),
          },
        ],
      },
      owner,
    );
  } catch {
    throw new UpstreamError('protocol_error', 'Invalid database source, grant or read definition');
  }
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== DIRECT_DATABASE_URL || request.method !== 'POST') {
      throw new UpstreamError('blocked_destination', 'Invalid database destination');
    }
    return handle(request);
  };
}

/** Discovery only checks the catalog. The explicit owner test also verifies current access at the source. */
export async function testManagedSource(ctx: GatewayContext, owner: string, db: ManagedDatabase) {
  try {
    const objects = await ctx.databaseRuntime?.inspect(db.source, AbortSignal.timeout(8000), owner);
    if (objects && schemaMatches(db, objects)) return;
  } catch {
    // Native driver errors can contain URLs, account names or credentials.
  }
  throw new UpstreamError('protocol_error', 'Check database connectivity, read permissions and selected fields');
}
