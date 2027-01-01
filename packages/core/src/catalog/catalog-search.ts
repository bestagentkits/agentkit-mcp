import type { SqlDatabase } from '../store/sql.js';
import { rankBm25 } from './bm25.js';
import {
  type CatalogRow,
  type CatalogSummary,
  type CatalogTool,
  type DefinitionColumn,
  HOLD_MARKERS,
  toCatalogSummary,
  toCatalogTool,
} from './catalog-model.js';

/** A catalog tool together with the owner's name for its connection. */
export interface VisibleTool<T extends CatalogSummary = CatalogTool> {
  tool: T;
  connectionName: string;
}

/** A catalog tool as search and listing read it, without its schemas. */
export type VisibleSummary = VisibleTool<CatalogSummary>;

/** What search ranks: a name and a description, under a server name that only breaks ties. */
export interface Searchable {
  tool: { name: string; description: string | null };
  connectionName: string;
}

export interface SearchOptions<E extends Searchable = VisibleSummary> {
  limit?: number;
  /** Restrict to one connection id. */
  connectionId?: string;
  /** Authorization filter applied before ranking, so unauthorized metadata never influences results. */
  filter?: (tool: CatalogSummary) => boolean;
  /**
   * More candidates, already authorized by the caller (tools of collections shared with the caller,
   * ADR 0039, or the gateway's own tools), ranked together with the owner's own. Not passed through
   * `filter`.
   */
  extra?: readonly E[];
  /** Leave out the owner's own tools (a search narrowed to one shared server). */
  extraOnly?: boolean;
}

export type SearchHit<E extends Searchable = VisibleSummary> = (VisibleSummary | E) & { score: number };

export const MAX_SEARCH_RESULTS = 25;

/**
 * The owner's discoverable tools: tool enabled, not quarantined, not held by a manager's quarantine
 * (a held row that turned stale included), on an enabled connection the owner holds. Other stale
 * tools stay visible (marked by state) but can never be invoked.
 */
export async function visibleTools(db: SqlDatabase, owner: string, connectionId?: string): Promise<VisibleTool[]> {
  const rows = await visibleRows<CatalogRow>(db, 't.*', owner, connectionId);
  return rows.map((row) => ({ tool: toCatalogTool(row), connectionName: row.connection_name }));
}

/** Every column but the schemas, which make up nearly all of a catalog's size. */
const SUMMARY_COLUMNS = [
  'connection_id',
  'owner',
  'name',
  'revision',
  'title',
  'description',
  'annotations',
  'fingerprint',
  'approved_fingerprint',
  'risk',
  'state',
  'enabled',
  'pinned',
  'discovered_at',
  'use_count',
  'last_used_at',
  'slow_at',
  'ui_view',
  'ui_base_fingerprint',
  'change_reasons',
] as const satisfies readonly Exclude<keyof CatalogRow, DefinitionColumn>[];

/** {@link visibleTools} without the schemas: what search ranks and a listing shows. */
export async function visibleSummaries(
  db: SqlDatabase,
  owner: string,
  connectionId?: string,
): Promise<VisibleSummary[]> {
  const columns = SUMMARY_COLUMNS.map((column) => `t.${column}`).join(', ');
  const rows = await visibleRows<Omit<CatalogRow, DefinitionColumn>>(db, columns, owner, connectionId);
  return rows.map((row) => ({ tool: toCatalogSummary(row), connectionName: row.connection_name }));
}

async function visibleRows<R>(db: SqlDatabase, columns: string, owner: string, connectionId: string | undefined) {
  const byConnection = connectionId === undefined ? '' : ' AND t.connection_id = ?';
  const { results } = await db
    .prepare(
      `SELECT ${columns}, c.name AS connection_name FROM catalog_tools t
       JOIN upstream_connections c ON c.id = t.connection_id AND c.owner = t.owner
       WHERE t.owner = ? AND t.enabled = 1 AND t.state <> 'quarantined'
         AND (t.approved_fingerprint IS NULL OR t.approved_fingerprint NOT IN (?, ?)) AND c.enabled = 1${byConnection}
       ORDER BY c.name, t.name`,
    )
    .bind(owner, HOLD_MARKERS.tool, HOLD_MARKERS.connection, ...(connectionId === undefined ? [] : [connectionId]))
    .all<R & { connection_name: string }>();
  return results;
}

/**
 * The input schemas of a few tools found by search, in one query. A tool whose definition changed
 * since it was found has none here, so a schema never goes with another definition's fingerprint.
 */
export async function inputSchemasOf(
  db: SqlDatabase,
  tools: readonly CatalogSummary[],
): Promise<ReadonlyMap<CatalogSummary, Record<string, unknown>>> {
  if (tools.length === 0) return new Map();
  const { results } = await db
    .prepare(
      `SELECT * FROM catalog_tools WHERE ${tools.map(() => '(owner = ? AND connection_id = ? AND name = ? AND fingerprint = ?)').join(' OR ')}`,
    )
    .bind(...tools.flatMap((tool) => [tool.owner, tool.connectionId, tool.name, tool.fingerprint]))
    .all<CatalogRow>();
  const found = results.map(toCatalogTool);
  return new Map(
    tools.flatMap((tool) => {
      const match = found.find((row) => row.connectionId === tool.connectionId && row.name === tool.name);
      return match ? [[tool, match.inputSchema] as const] : [];
    }),
  );
}

/** BM25 over name (weighted x2) and description across the owner's visible tools. */
export async function searchCatalog<E extends Searchable = VisibleSummary>(
  db: SqlDatabase,
  owner: string,
  query: string,
  options: SearchOptions<E> = {},
): Promise<SearchHit<E>[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 10), 1), MAX_SEARCH_RESULTS);
  const filter = options.filter ?? (() => true);
  const own = options.extraOnly ? [] : await visibleSummaries(db, owner, options.connectionId);
  const candidates: (VisibleSummary | E)[] = [...own.filter((entry) => filter(entry.tool)), ...(options.extra ?? [])];
  const hits = rankBm25(
    candidates.map((entry) => ({
      item: entry,
      fields: [
        { text: entry.tool.name, weight: 2 },
        { text: entry.tool.description ?? '', weight: 1 },
      ],
    })),
    query,
    (a, b) => a.connectionName.localeCompare(b.connectionName) || a.tool.name.localeCompare(b.tool.name),
  );
  return hits.slice(0, limit).map((hit) => ({ ...hit.item, score: Math.round(hit.score * 1000) / 1000 }));
}
