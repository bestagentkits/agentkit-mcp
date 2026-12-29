import { MongoClient } from 'mongodb';
import { DatabaseError, type DatabaseRead, type DatabaseSource, MAX_BYTES, TIMEOUT } from './plan.js';

export function mongoPlan(q: DatabaseRead) {
  // Equality inside $expr compares the whole value. A document whose tenant is
  // an array must never match one scalar element of that array.
  const terms = Object.entries({ [q.tenantField]: q.tenant, ...q.filters });
  const filter = { $expr: { $and: terms.map(([key, value]) => ({ $eq: [`$${key}`, { $literal: value }] })) } };
  const projection = {
    ...(!Object.hasOwn(q.fields, '_id') ? { _id: 0 } : {}),
    ...Object.fromEntries(Object.keys(q.fields).map((key) => [key, 1])),
  };
  return { filter, projection };
}
export async function mongo(source: DatabaseSource, q: DatabaseRead, signal: AbortSignal) {
  const url = new URL(source.url);
  if (
    !['mongodb:', 'mongodb+srv:'].includes(url.protocol) ||
    !url.hostname ||
    url.hash ||
    !/^\/[a-zA-Z0-9_-]+$/.test(url.pathname) ||
    [...url.searchParams.keys()].some((key) => !['authSource', 'replicaSet', 'directConnection'].includes(key))
  )
    throw new DatabaseError('invalid_source');
  const client = new MongoClient(source.url, {
    maxPoolSize: 1,
    retryReads: false,
    retryWrites: false,
    serverSelectionTimeoutMS: TIMEOUT,
    connectTimeoutMS: TIMEOUT,
    socketTimeoutMS: TIMEOUT,
    tls: !['127.0.0.1', '[::1]'].includes(url.hostname),
    monitorCommands: false,
  });
  try {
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
