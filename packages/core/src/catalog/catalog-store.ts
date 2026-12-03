import { classifyToolRisk } from '../policy/risk.js';
import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import {
  type CatalogRow,
  type CatalogState,
  type CatalogTool,
  TOOL_NAME,
  toCatalogTool,
  toolTitle,
  type UpstreamToolDefinition,
} from './catalog-model.js';
import { toolFingerprint } from './fingerprint.js';

export interface RefreshOptions {
  /** New tools start quarantined (no approved fingerprint) until a manager approves them. */
  requireApprovalForNewTools?: boolean;
}

export interface RefreshSummary {
  total: number;
  added: number;
  /** Tools whose fingerprint changed. */
  changed: number;
  /** Tools that are quarantined after this refresh (drifted or awaiting first approval). */
  quarantined: number;
  /** Tools no longer listed upstream, now `stale`. */
  removed: number;
  /** Definitions skipped for an invalid or duplicate name. */
  skipped: number;
}

export interface ToolUpdate {
  enabled?: boolean;
  /** Approve the current fingerprint, clearing drift quarantine. */
  approve?: boolean;
  /** When approving, the fingerprint the manager reviewed; a different current one is refused. */
  expectedFingerprint?: string;
}

export type ToolUpdateResult =
  | { ok: true; tool: CatalogTool }
  | { ok: false; reason: 'not_found' | 'fingerprint_mismatch' };

export interface Page {
  limit: number;
  offset: number;
}

const json = (value: unknown) => (value === undefined || value === null ? null : JSON.stringify(value));

/**
 * Per-owner cache of upstream tool metadata in `catalog_tools`. Every query filters on `owner`. A
 * refresh replaces one connection's rows atomically: new tools are added, a changed fingerprint
 * quarantines the tool until its new fingerprint is approved, and tools that disappeared become
 * `stale` (kept for display, never invocable).
 */
export function createCatalog(db: SqlDatabase, now: () => number = Date.now) {
  async function get(owner: string, connectionId: string, name: string): Promise<CatalogTool | null> {
    const row = await db
      .prepare('SELECT * FROM catalog_tools WHERE owner = ? AND connection_id = ? AND name = ?')
      .bind(owner, connectionId, name)
      .first<CatalogRow>();
    return row ? toCatalogTool(row) : null;
  }

  return {
    get,

    async refresh(
      owner: string,
      connectionId: string,
      tools: readonly UpstreamToolDefinition[],
      options: RefreshOptions = {},
    ): Promise<RefreshSummary> {
      if (!owner || !connectionId) throw new Error('owner and connection id are required');
      const at = now();
      const { results } = await db
        .prepare('SELECT * FROM catalog_tools WHERE owner = ? AND connection_id = ?')
        .bind(owner, connectionId)
        .all<CatalogRow>();
      const existing = new Map(results.map((row) => [row.name, row]));
      const seen = new Set<string>();
      const statements: SqlStatement[] = [];
      const summary: RefreshSummary = { total: 0, added: 0, changed: 0, quarantined: 0, removed: 0, skipped: 0 };

      for (const tool of tools) {
        if (typeof tool?.name !== 'string' || !TOOL_NAME.test(tool.name) || seen.has(tool.name)) {
          summary.skipped += 1;
          continue;
        }
        seen.add(tool.name);
        const fingerprint = await toolFingerprint(tool);
        const metadata = [
          toolTitle(tool),
          typeof tool.description === 'string' ? tool.description : null,
          json(tool.inputSchema) ?? '{}',
          json(tool.outputSchema),
          json(tool.annotations),
          fingerprint,
          classifyToolRisk(tool.annotations ?? null).risk,
        ] as const;
        const previous = existing.get(tool.name);
        const approved = previous
          ? previous.approved_fingerprint
          : options.requireApprovalForNewTools
            ? null
            : fingerprint;
        const state: CatalogState = approved === fingerprint ? 'active' : 'quarantined';
        if (state === 'quarantined') summary.quarantined += 1;
        if (!previous) {
          summary.added += 1;
          statements.push(
            db
              .prepare(
                `INSERT INTO catalog_tools (connection_id, owner, name, revision, title, description, input_schema,
                   output_schema, annotations, fingerprint, risk, approved_fingerprint, state, enabled, pinned, discovered_at)
                 VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)`,
              )
              .bind(connectionId, owner, tool.name, ...metadata, approved, state, at),
          );
          continue;
        }
        const drifted = previous.fingerprint !== fingerprint;
        if (drifted) summary.changed += 1;
        statements.push(
          db
            .prepare(
              `UPDATE catalog_tools SET title = ?, description = ?, input_schema = ?, output_schema = ?, annotations = ?,
                 fingerprint = ?, risk = ?, revision = ?, state = ?, discovered_at = ?
               WHERE owner = ? AND connection_id = ? AND name = ?`,
            )
            .bind(...metadata, previous.revision + (drifted ? 1 : 0), state, at, owner, connectionId, tool.name),
        );
      }
      for (const row of results) {
        if (seen.has(row.name) || row.state === 'stale') continue;
        summary.removed += 1;
        statements.push(
          db
            .prepare("UPDATE catalog_tools SET state = 'stale' WHERE owner = ? AND connection_id = ? AND name = ?")
            .bind(owner, connectionId, row.name),
        );
      }
      summary.total = seen.size;
      if (statements.length > 0) await db.batch(statements);
      return summary;
    },

    /** Every tool of one connection, any state, ordered by name. */
    async list(
      owner: string,
      connectionId: string,
      page: Page,
    ): Promise<{ items: CatalogTool[]; nextOffset: number | null }> {
      const { results } = await db
        .prepare('SELECT * FROM catalog_tools WHERE owner = ? AND connection_id = ? ORDER BY name LIMIT ? OFFSET ?')
        .bind(owner, connectionId, page.limit + 1, page.offset)
        .all<CatalogRow>();
      return {
        items: results.slice(0, page.limit).map(toCatalogTool),
        nextOffset: results.length > page.limit ? page.offset + page.limit : null,
      };
    },

    async update(owner: string, connectionId: string, name: string, patch: ToolUpdate): Promise<ToolUpdateResult> {
      const current = await get(owner, connectionId, name);
      if (!current) return { ok: false, reason: 'not_found' };
      if (
        patch.approve &&
        patch.expectedFingerprint !== undefined &&
        patch.expectedFingerprint !== current.fingerprint
      ) {
        return { ok: false, reason: 'fingerprint_mismatch' };
      }
      const statements: SqlStatement[] = [];
      if (patch.enabled !== undefined) {
        statements.push(
          db
            .prepare('UPDATE catalog_tools SET enabled = ? WHERE owner = ? AND connection_id = ? AND name = ?')
            .bind(patch.enabled ? 1 : 0, owner, connectionId, name),
        );
      }
      if (patch.approve) {
        // Bound to the fingerprint read above, so a refresh racing this approval is not approved blindly.
        statements.push(
          db
            .prepare(
              `UPDATE catalog_tools SET approved_fingerprint = fingerprint,
                 state = CASE WHEN state = 'quarantined' THEN 'active' ELSE state END
               WHERE owner = ? AND connection_id = ? AND name = ? AND fingerprint = ?`,
            )
            .bind(owner, connectionId, name, current.fingerprint),
        );
      }
      if (statements.length > 0) await db.batch(statements);
      const tool = await get(owner, connectionId, name);
      return tool ? { ok: true, tool } : { ok: false, reason: 'not_found' };
    },

    /** Drop every cached tool of a connection (on disconnect). */
    async removeConnection(owner: string, connectionId: string): Promise<void> {
      await db
        .prepare('DELETE FROM catalog_tools WHERE owner = ? AND connection_id = ?')
        .bind(owner, connectionId)
        .run();
    },
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
