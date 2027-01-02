import type { Collection, Document } from 'mongodb';
import type { WriteState } from './failure.js';
import { mongoClient, mongoPlan } from './mongo.js';
import { type DatabaseChange, DatabaseError, type DatabaseSource, type DatabaseWrite, TIMEOUT } from './plan.js';

const isoDate = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** A field stored as a date stays one: reads show it as text, so the text is turned back. */
async function typed(collection: Collection<Document>, values: DatabaseWrite['values']): Promise<Document> {
  const entries = await Promise.all(
    Object.entries(values).map(async ([key, value]) => {
      if (typeof value !== 'string') return [key, value];
      const date = await collection.findOne(
        { [key]: { $type: 'date' } },
        { projection: { _id: 1 }, maxTimeMS: TIMEOUT },
      );
      if (!date) return [key, value];
      const parsed = new Date(value);
      if (!isoDate.test(value) || Number.isNaN(parsed.getTime())) throw new DatabaseError('write_refused', 'value');
      return [key, parsed];
    }),
  );
  return Object.fromEntries(entries);
}

export async function writeMongo(
  source: DatabaseSource,
  q: DatabaseWrite,
  signal: AbortSignal,
  state: WriteState,
): Promise<DatabaseChange> {
  if (Object.hasOwn(q.values, '_id')) throw new DatabaseError('invalid_query');
  const client = await mongoClient(source, signal);
  try {
    const db = client.db();
    // Writing to a name that does not exist would create a collection; a view cannot be written.
    const found = await db
      .listCollections({ name: q.object }, { nameOnly: true, authorizedCollections: true })
      .toArray();
    if (found.length !== 1 || (found[0]?.type ?? 'collection') !== 'collection')
      throw new DatabaseError('write_refused', 'not_a_table');
    const collection = db.collection(q.object);
    const values = q.kind === 'delete' ? {} : await typed(collection, q.values);
    signal.throwIfAborted();
    if (q.kind === 'insert') {
      state.sent = true;
      const result = await collection.insertOne(
        { ...values, ...(q.roleOnly ? {} : { [q.tenantField]: q.tenant }) },
        { maxTimeMS: TIMEOUT },
      );
      return { affected: 1, id: String(result.insertedId) };
    }
    const { filter } = mongoPlan({ ...q, fields: q.fields, filters: q.filters });
    const ids = await collection
      .find(filter, { projection: { _id: 1 }, limit: q.limit + 1, maxTimeMS: TIMEOUT, collation: { locale: 'simple' } })
      .toArray();
    if (ids.length > q.limit) throw new DatabaseError('too_many_rows');
    if (!ids.length) return { affected: 0 };
    signal.throwIfAborted();
    state.sent = true;
    // The filter is repeated, so a document that left the tenant meanwhile is not touched.
    if (q.kind === 'delete') {
      const removed = await collection.deleteMany(
        { $and: [filter, { _id: { $in: ids.map((row) => row._id) } }] },
        { maxTimeMS: TIMEOUT, collation: { locale: 'simple' } },
      );
      return { affected: removed.deletedCount };
    }
    const result = await collection.updateMany(
      { $and: [filter, { _id: { $in: ids.map((row) => row._id) } }] },
      { $set: values },
      { maxTimeMS: TIMEOUT, collation: { locale: 'simple' } },
    );
    return { affected: result.matchedCount };
  } finally {
    await client.close();
  }
}
