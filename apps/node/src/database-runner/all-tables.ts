import { isSecretField } from '@agentkit-mcp/core';
import { discoveredObjects, validName } from '../databases/discovery.js';
import { inspectMetadata } from '../databases/driver.js';
import { DatabaseError, TABLE_PAGE } from '../databases/plan.js';
import type { Fields, RunnerConfig, RunnerObject } from './config.js';

/** A page of table names. With a tenant scope, SQL lists only tables that have the tenant column;
 * MongoDB has no column catalog, so it lists every collection and each read applies the tenant. */
export async function listTables(config: RunnerConfig, search: string, after: string, signal: AbortSignal) {
  const column = config.tenantField || undefined;
  const request = { list: { search, after, ...(column ? { column } : {}) } };
  const names = (await inspectMetadata(config.source, signal, request)).map((row) => row.object_name);
  const page = names.slice(0, TABLE_PAGE);
  const last = page.at(-1);
  return {
    objects: page.filter(validName),
    next: names.length > TABLE_PAGE && typeof last === 'string' ? last : null,
  };
}

/** One table as it is now: every column except the tenant column and ones that look secret. */
export async function loadTable(config: RunnerConfig, table: string, signal: AbortSignal): Promise<RunnerObject> {
  if (!validName(table)) throw new DatabaseError('invalid_query');
  const rows = await inspectMetadata(config.source, signal, { describe: table });
  const found = discoveredObjects(config.source, rows, 512).find((object) => object.name === table);
  const tenant = config.tenantField.toLowerCase();
  if (!found || (tenant && found.fields[config.tenantField] !== 'string')) throw new DatabaseError('invalid_query');
  const fields = Object.fromEntries(
    Object.entries(found.fields).filter(([name]) => name.toLowerCase() !== tenant && !isSecretField(name)),
  ) as Fields;
  if (!Object.keys(fields).length) throw new DatabaseError('invalid_query');
  return { name: table, fields, filters: fields };
}
