import type { SqlDatabase } from '../store/sql.js';
import { rankBm25 } from './bm25.js';
import { type CatalogRow, type CatalogTool, HOLD_MARKERS, toCatalogTool } from './catalog-model.js';

/** A catalog tool together with the owner's name for its connection. */
export interface VisibleTool {
  tool: CatalogTool;
  connectionName: string;
}

export interface SearchOptions {
  limit?: number;
  /** Restrict to one connection id. */
  connectionId?: string;
  /** Authorization filter applied before ranking, so unauthorized metadata never influences results. */
  filter?: (tool: CatalogTool) => boolean;
  /**
   * More candidates, already authorized by the caller (tools of collections shared with the caller,
   * ADR 0039), ranked together with the owner's own. Not passed through `filter`.
   */
  extra?: readonly VisibleTool[];
  /** Leave out the owner's own tools (a search narrowed to one shared server). */
  extraOnly?: boolean;
}

export interface SearchHit extends VisibleTool {
  score: number;
}

export const MAX_SEARCH_RESULTS = 25;

/**
 * The owner's discoverable tools: tool enabled, not quarantined, not held by a manager's quarantine
 * (a held row that turned stale included), on an enabled connection the owner holds. Other stale
 * tools stay visible (marked by state) but can never be invoked.
 */
export async function visibleTools(db: SqlDatabase, owner: string, connectionId?: string): Promise<VisibleTool[]> {
  const byConnection = connectionId === undefined ? '' : ' AND t.connection_id = ?';
  const { results } = await db
    .prepare(
      `SELECT t.*, c.name AS connection_name FROM catalog_tools t
       JOIN upstream_connections c ON c.id = t.connection_id AND c.owner = t.owner
       WHERE t.owner = ? AND t.enabled = 1 AND t.state <> 'quarantined'
         AND (t.approved_fingerprint IS NULL OR t.approved_fingerprint NOT IN (?, ?)) AND c.enabled = 1${byConnection}
       ORDER BY c.name, t.name`,
    )
    .bind(owner, HOLD_MARKERS.tool, HOLD_MARKERS.connection, ...(connectionId === undefined ? [] : [connectionId]))
    .all<CatalogRow & { connection_name: string }>();
  return results.map((row) => ({ tool: toCatalogTool(row), connectionName: row.connection_name }));
}

/** BM25 over name (weighted x2) and description across the owner's visible tools. */
export async function searchCatalog(
  db: SqlDatabase,
  owner: string,
  query: string,
  options: SearchOptions = {},
): Promise<SearchHit[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 10), 1), MAX_SEARCH_RESULTS);
  const filter = options.filter ?? (() => true);
  const own = options.extraOnly ? [] : await visibleTools(db, owner, options.connectionId);
  const candidates = [...own.filter((entry) => filter(entry.tool)), ...(options.extra ?? [])];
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
