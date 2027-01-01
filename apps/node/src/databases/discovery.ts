import type { DatabaseObject } from '@agentkit-mcp/core';
import { columnType, type DatabaseSource, MAX_DISCOVERED_OBJECTS, MAX_METADATA_ROWS } from './plan.js';

export const validName = (s: unknown): s is string =>
  typeof s === 'string' &&
  /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(s) &&
  !Object.hasOwn(Object.prototype, s) &&
  s !== 'prototype';

function mongoType(t: string) {
  if (t === 'string' || t === 'date') return 'string';
  if (t === 'bool') return 'boolean';
  if (t === 'double' || t === 'int' || t === 'long') return 'number';
  return undefined;
}

/** Bound the discovery result even for untrusted servers. Values and descriptions never cross this boundary. */
export function discoveredObjects(
  source: DatabaseSource,
  rows: Record<string, unknown>[],
  maxFields = 32,
): DatabaseObject[] {
  const dialect =
    source.engine === 'mysql'
      ? 'mysql'
      : source.engine === 'postgres' || source.engine === 'supabase'
        ? 'postgres'
        : 'sqlite';
  const objects = new Map<string, DatabaseObject>();
  for (const { object_name: object, name, type } of rows.slice(0, MAX_METADATA_ROWS)) {
    if (!validName(object) || !validName(name) || typeof type !== 'string') continue;
    const column = source.engine === 'mongodb' ? mongoType(type) : columnType(type.toLowerCase().trim(), dialect);
    if (!column) continue;
    const key = object.toLowerCase();
    let entry = objects.get(key);
    if (!entry) {
      if (objects.size === MAX_DISCOVERED_OBJECTS) break;
      entry = { name: object, fields: {} };
      objects.set(key, entry);
    }
    const keys = Object.keys(entry.fields);
    if (entry.name === object && keys.length < maxFields && !keys.some((k) => k.toLowerCase() === name.toLowerCase()))
      entry.fields[name] = column;
  }
  return [...objects.values()];
}
