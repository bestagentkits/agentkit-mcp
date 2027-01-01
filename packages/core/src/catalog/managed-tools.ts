import type { SqlDatabase } from '../store/sql.js';
import { type CatalogRow, toCatalogTool } from './catalog-model.js';

interface Filters {
  connectionId?: string | undefined;
  /** Only tools of connections of this kind. */
  kind?: string | undefined;
  risk?: string | undefined;
  state?: string | undefined;
  q?: string | undefined;
  limit: number;
  offset: number;
}

/** Manager view includes disabled and held tools. Only the requested page crosses the SQL boundary. */
export async function managedTools(db: SqlDatabase, owner: string, filters: Filters) {
  const conditions = ['t.owner = ?'];
  const args = [owner];
  for (const [column, value] of [
    ['connection_id', filters.connectionId],
    ['risk', filters.risk],
    ['state', filters.state],
  ] as const) {
    if (value) {
      conditions.push(`t.${column} = ?`);
      args.push(value);
    }
  }
  if (filters.kind) {
    conditions.push('c.kind = ?');
    args.push(filters.kind);
  }
  if (filters.q) {
    // Literal substring matching keeps SQL wildcard characters useful in tool and field names.
    const fields = ['c.name', 't.name', 't.title', 't.description', 't.input_schema', 't.output_schema'];
    conditions.push(`(${fields.map((field) => `instr(lower(${field}), lower(?)) > 0`).join(' OR ')})`);
    for (const _field of fields) args.push(filters.q);
  }
  // Page narrow keys first. Even at a deep offset we only load schemas and compute the
  // per-connection position used by the management link for the returned page.
  const { results } = await db
    .prepare(
      `WITH page AS MATERIALIZED (
         SELECT t.rowid AS tool_id, c.name AS connection_name, c.enabled AS connection_enabled
         FROM catalog_tools t JOIN upstream_connections c ON c.id = t.connection_id AND c.owner = t.owner
         WHERE ${conditions.join(' AND ')}
         ORDER BY c.name, t.connection_id, t.name LIMIT ? OFFSET ?
       )
       SELECT t.*, page.connection_name, page.connection_enabled,
          (SELECT count(*) FROM catalog_tools prior
           WHERE prior.owner = t.owner AND prior.connection_id = t.connection_id AND prior.name < t.name)
          AS connection_index
       FROM page JOIN catalog_tools t ON t.rowid = page.tool_id
       ORDER BY page.connection_name, t.connection_id, t.name`,
    )
    .bind(...args, filters.limit + 1, filters.offset)
    .all<CatalogRow & { connection_name: string; connection_enabled: number; connection_index: number }>();
  return {
    items: results.slice(0, filters.limit).map((row) => ({
      tool: toCatalogTool(row),
      connection: row.connection_name,
      connectionEnabled: row.connection_enabled === 1,
      connectionIndex: row.connection_index,
    })),
    nextOffset: results.length > filters.limit ? filters.offset + filters.limit : null,
  };
}
