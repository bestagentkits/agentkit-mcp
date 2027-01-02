import type { MongoClient } from 'mongodb';
import {
  DatabaseError,
  type DatabaseRead,
  type DatabaseSource,
  MAX_BYTES,
  type MetadataRequest,
  TABLE_PAGE,
  TIMEOUT,
} from './plan.js';

export function mongoPlan(q: DatabaseRead) {
  // Equality inside $expr compares the whole value. A document whose tenant is
  // an array must never match one scalar element of that array.
  const terms = Object.entries(q.roleOnly ? q.filters : { [q.tenantField]: q.tenant, ...q.filters });
  const filter =
    terms.length === 0
      ? {}
      : { $expr: { $and: terms.map(([key, value]) => ({ $eq: [`$${key}`, { $literal: value }] })) } };
  const projection = {
    ...(!Object.hasOwn(q.fields, '_id') ? { _id: 0 } : {}),
    ...Object.fromEntries(Object.keys(q.fields).map((key) => [key, 1])),
  };
  return { filter, projection };
}
/**
 * Keeps only the options that cannot redirect the connection or read local files (`proxyHost`,
 * `tlsCAFile` and the like). Providers add harmless ones to copied URLs, so the rest are dropped.
 */
export function mongoTarget(input: string) {
  const url = new URL(input);
  const given = new Map([...url.searchParams].map(([key, value]) => [key.toLowerCase(), value]));
  const kept = new URLSearchParams();
  for (const key of ['authSource', 'replicaSet', 'directConnection']) {
    const value = given.get(key.toLowerCase());
    if (value) kept.set(key, value);
  }
  const mechanism = given.get('authmechanism');
  if (mechanism && /^SCRAM-SHA-(1|256)$/.test(mechanism)) kept.set('authMechanism', mechanism);
  url.search = kept.toString();
  const flag = (key: string) => given.get(key)?.toLowerCase();
  const tls = flag('tls') ?? flag('ssl');
  const insecure = flag('tlsinsecure') === 'true';
  return {
    url,
    tls: tls === 'false' ? false : tls === 'true' ? true : !['127.0.0.1', '[::1]'].includes(url.hostname),
    skipCertificate: insecure || flag('tlsallowinvalidcertificates') === 'true',
    skipHostname: insecure || flag('tlsallowinvalidhostnames') === 'true',
  };
}

/** One client per call, with the same transport rules for reads and writes. */
export async function mongoClient(source: DatabaseSource, signal: AbortSignal, socketTimeout = TIMEOUT) {
  const { url, tls, skipCertificate, skipHostname } = mongoTarget(source.url);
  if (
    !['mongodb:', 'mongodb+srv:'].includes(url.protocol) ||
    !url.hostname ||
    url.hash ||
    !/^\/[a-zA-Z0-9_-]+$/.test(url.pathname)
  )
    throw new DatabaseError('invalid_source');
  // The driver initializes random state on import. Workers must do that inside a request.
  const { MongoClient } = await import('mongodb');
  signal.throwIfAborted();
  return new MongoClient(url.href, {
    maxPoolSize: 1,
    retryReads: false,
    retryWrites: false,
    serverSelectionTimeoutMS: TIMEOUT,
    connectTimeoutMS: TIMEOUT,
    socketTimeoutMS: socketTimeout,
    tls,
    ...(tls && skipCertificate ? { tlsAllowInvalidCertificates: true } : {}),
    ...(tls && skipHostname ? { tlsAllowInvalidHostnames: true } : {}),
    monitorCommands: false,
    ...(source.access?.lookup ? { lookup: source.access.lookup } : {}),
    ...(source.access && url.protocol === 'mongodb:' ? { directConnection: true } : {}),
  });
}

export async function mongo(source: DatabaseSource, q: DatabaseRead | MetadataRequest | null, signal: AbortSignal) {
  const client = await mongoClient(source, signal);
  try {
    if (!q || !('object' in q)) return await mongoMetadata(client, signal, q);
    const collection = client.db().collection(q.object);
    const { filter, projection } = mongoPlan(q);
    const options = { signal, maxTimeMS: TIMEOUT, allowDiskUse: false, batchSize: 1, collation: { locale: 'simple' } };
    const cursor = q.groupBy
      ? collection.aggregate(
          [
            { $match: filter },
            { $group: { _id: `$${q.groupBy}`, count: { $sum: 1 } } },
            { $project: { _id: 0, [q.groupBy]: '$_id', count: 1 } },
            { $limit: q.limit + 1 },
          ],
          options,
        )
      : collection.find(filter, { ...options, projection, limit: q.limit + 1 });
    const rows: Record<string, unknown>[] = [];
    let total = 0;
    try {
      for await (const row of cursor) {
        rows.push(row);
        total += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (total > MAX_BYTES) break;
      }
    } finally {
      await cursor.close();
    }
    return rows;
  } finally {
    await client.close();
  }
}

/** Schemaless collections have no column catalog. Project only field names and BSON type tags
 * on the server, never document values, and ignore fields with mixed or unsupported types. */
async function mongoMetadata(client: MongoClient, signal: AbortSignal, request: MetadataRequest | null) {
  const db = client.db();
  if (request && 'list' in request) {
    const { search, after } = request.list;
    const all = await db.listCollections({}, { nameOnly: true, authorizedCollections: true, signal }).toArray();
    return all
      .map(({ name }) => name)
      .filter((name) => name.toLowerCase().includes(search.toLowerCase()) && name > after)
      .sort()
      .slice(0, TABLE_PAGE + 1)
      .map((name) => ({ object_name: name }));
  }
  const rows: Record<string, unknown>[] = [];
  const collections = db.listCollections(request ? { name: request.describe } : {}, {
    nameOnly: true,
    authorizedCollections: true,
    signal,
    batchSize: 32,
  });
  try {
    let seen = 0;
    for await (const { name } of collections) {
      if (++seen > 32 || rows.length >= 2048) break;
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)) continue;
      const cursor = db
        .collection(name)
        .aggregate(
          [
            { $limit: 8 },
            { $project: { _id: 0, pair: { $slice: [{ $objectToArray: '$$ROOT' }, 64] } } },
            { $unwind: '$pair' },
            { $group: { _id: '$pair.k', types: { $addToSet: { $type: '$pair.v' } } } },
            { $limit: 64 },
          ],
          { signal, maxTimeMS: TIMEOUT, allowDiskUse: false },
        );
      try {
        for await (const entry of cursor) {
          if (!Array.isArray(entry.types)) continue;
          const types = entry.types.filter((t) => t !== 'null');
          if (types.length === 1) rows.push({ object_name: name, name: entry._id, type: types[0] });
        }
      } finally {
        await cursor.close();
      }
    }
    return rows;
  } finally {
    await collections.close();
  }
}
