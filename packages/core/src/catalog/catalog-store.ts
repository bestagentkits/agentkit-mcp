import { classifyToolRisk, type ToolRisk } from '../policy/risk.js';
import {
  type BatchExtension,
  batchChanges,
  batchRows,
  type ChangeCommit,
  plainCommit,
  type SqlDatabase,
  type SqlStatement,
  type SqlValue,
} from '../store/sql.js';
import {
  type CatalogRow,
  type CatalogState,
  type CatalogTool,
  capText,
  HOLD_ASSIGNMENT,
  HOLD_MARKERS,
  holdOf,
  isAppOnlyTool,
  MAX_DESCRIPTION_CHARS,
  MAX_TITLE_CHARS,
  type StoredPendingUpdate,
  TOOL_NAME,
  toCatalogTool,
  toolTitle,
  type UpstreamToolDefinition,
} from './catalog-model.js';
import {
  type ChangeReason,
  type ComparisonBudget,
  comparisonBudget,
  definitionChange,
  JUDGEMENT,
} from './definition-change.js';
import { toolFingerprint, toolNameHash } from './fingerprint.js';
import { storedView, upstreamToolView } from './upstream-view.js';

export interface RefreshOptions {
  /** New tools start quarantined (no approved fingerprint) until a manager approves them. */
  requireApprovalForNewTools?: boolean;
  /**
   * More statements for the same connection run in the same atomic batch (the resource and prompt
   * catalog, see `catalogItemStatements`).
   */
  alsoRun?: readonly SqlStatement[];
  /**
   * Catalog the allowlisted MCP Apps view link of each tool (upstream Apps federation, ADR 0026):
   * set only while `MCP_APPS_FEDERATION_ENABLED` is on and the owner opted the connection in. The
   * link is stored and joins the fingerprint. Off, no link is stored and fingerprints are exactly
   * those of a gateway without federation, so turning it on or off changes the fingerprint (and so
   * needs a re-approval) only of tools whose upstream links a view or marks them model-only.
   */
  views?: boolean;
  /**
   * For a catalog the gateway builds from stored definitions (a `rest` connection, ADR 0033): per
   * tool name, the binding that joins its fingerprint (see `toolFingerprint`) and the risk its owner
   * declared, which replaces the annotation classifier. Never set for an upstream MCP listing.
   */
  bindings?: ReadonlyMap<string, { binding: unknown; risk: ToolRisk }>;
  /**
   * Lets an approved tool whose upstream changed it compatibly keep running, as it was approved, with
   * the newer definition waiting beside it (ADR 0054). `read` is one value read along with the
   * stored tools and `allowed` decides from it, so the account's mode costs no query of its own.
   * Absent, every changed tool is quarantined. Never applies to a tool with a binding.
   */
  keepCompatible?: { read: { sql: string; params: SqlValue[] }; allowed: (value: unknown) => boolean };
  /**
   * Fingerprints approved in this refresh, by tool name: for a definition the caller settled already
   * (ADR 0056). Only a tool listed with exactly that fingerprint and without a manager's hold.
   */
  approves?: ReadonlyMap<string, string>;
}

export interface RefreshSummary {
  total: number;
  added: number;
  /** Tools whose fingerprint changed. */
  changed: number;
  /** Tools that keep running on their approved definition while a newer compatible one waits (see `keepCompatible`). */
  kept: number;
  /** Tools that are quarantined after this refresh (drifted or awaiting first approval). */
  quarantined: number;
  /**
   * Tools that left the catalog in this refresh: no longer listed upstream (now `stale`), or now
   * listed app-only (deleted, or kept `stale` while a manager's hold is on them). A tool that was
   * already `stale` is not counted again.
   */
  removed: number;
  /**
   * Definitions skipped for an invalid name (app-only ones included) or a duplicate name. A
   * model-visible copy of a name that is also listed app-only counts as a duplicate.
   */
  skipped: number;
}

export interface ToolUpdate {
  enabled?: boolean;
  /**
   * Approve the current fingerprint, clearing drift quarantine; or the one of a waiting compatible
   * update, which then replaces the definition the tool runs on.
   */
  approve?: boolean;
  /** Required when approving: the fingerprint the manager reviewed; any other one is refused. */
  expectedFingerprint?: string;
  /**
   * Quarantine the tool on a manager's request: its approval is replaced by a hold, so agents can
   * neither discover nor call it until a manager approves its current fingerprint again.
   */
  quarantine?: boolean;
  /**
   * With `approve`: a further condition the approval commits under, in the same statement (a REST
   * operation's separation of duties). When it does not hold nothing changes: `guard_failed`.
   */
  approveGuard?: { sql: string; params: SqlValue[] };
  /** With `approve`: a statement that runs after the approval in its batch. */
  afterApprove?: SqlStatement;
}

export type ToolUpdateResult =
  | { ok: true; tool: CatalogTool }
  | { ok: false; reason: 'not_found' | 'fingerprint_required' | 'fingerprint_mismatch' | 'guard_failed' };

export interface Page {
  limit: number;
  offset: number;
}

/** On a primary-key conflict: take the new definition, keep the stored approval, recompute the state. */
const UPSERT_ASSIGNMENTS = `title = excluded.title, description = excluded.description,
  input_schema = excluded.input_schema, output_schema = excluded.output_schema, annotations = excluded.annotations,
  ui_view = excluded.ui_view, ui_base_fingerprint = excluded.ui_base_fingerprint, revision = catalog_tools.revision + (CASE WHEN catalog_tools.fingerprint = excluded.fingerprint THEN 0 ELSE 1 END),
  fingerprint = excluded.fingerprint, risk = excluded.risk,
  state = CASE WHEN catalog_tools.approved_fingerprint IS excluded.fingerprint THEN 'active' ELSE 'quarantined' END,
  discovered_at = excluded.discovered_at, name_hash = excluded.name_hash, pending_definition = NULL,
  change_reasons = NULL`;

const json = (value: unknown) => (value === undefined || value === null ? null : JSON.stringify(value));

/** One existing tool a refresh redefined: its fingerprint before and after, and its revision before. */
export interface SchemaChange {
  name: string;
  previousFingerprint: string;
  fingerprint: string;
  /** The tool's `revision` before this change; the refresh's batch raises it by one. */
  previousRevision: number;
}

/**
 * Per-owner cache of upstream tool metadata in `catalog_tools`. Every query filters on `owner`. A
 * refresh replaces one connection's rows atomically: new tools are added, a changed fingerprint
 * quarantines the tool until its new fingerprint is approved (or, where `keepCompatible` allows it and
 * the change breaks nothing, leaves the approved definition in place with the new one waiting), and tools that disappeared become
 * `stale` (kept for display, never invocable). A tool the upstream marks app-only (see
 * {@link isAppOnlyTool}) is never stored, and a stored row of it is deleted, approval included,
 * because stale rows stay visible to discovery; listed for the model again later, it is a new tool.
 * A row a manager's quarantine holds is never deleted: it turns `stale` and keeps its hold marker,
 * so the tool is still held when the upstream lists it for the model again, and discovery never
 * shows a held row (see `visibleTools`). A name listed both app-only and for the model counts as
 * app-only, so a duplicate can never make an app-only tool visible.
 * Titles and descriptions are stored capped
 * ({@link MAX_TITLE_CHARS}, {@link MAX_DESCRIPTION_CHARS}); fingerprints cover the full text.
 *
 * Concurrent refreshes of one connection are safe: inserts upsert on the primary key, and the state
 * is computed in SQL from the stored approved fingerprint, so a racing refresh or approval is never
 * overwritten with a stale read.
 */
export interface CatalogOptions {
  /**
   * Statements appended to the batch that redefines existing tools (the MCP Events outbox): a refresh,
   * or the approval that switches a tool to its waiting update. Not called when no stored definition
   * changed, so not for a tool a refresh keeps on its approved one; `afterCommit` runs once the
   * batch committed.
   */
  onSchemaChanged?: (
    owner: string,
    connectionId: string,
    changes: SchemaChange[],
    at: number,
  ) => Promise<BatchExtension | null>;
}

/**
 * Forget the approval of the named tools of one connection, so the next refresh quarantines them
 * whatever fingerprint they come back with: a tool whose definitions are restored from an earlier
 * version (an API Vault rollback, ADR 0035) needs a fresh review even when its restored fingerprint
 * was approved once. A stale row stays stale (the refresh decides its state) and a manager's hold
 * keeps its marker, so it stays held. One statement, for the caller's batch. `when`, if given, is a
 * further condition on each row (it may name the row's columns as `catalog_tools.<column>`), so a
 * caller can forget only the approvals its write actually invalidates. `names` null forgets every
 * tool of the connection (a REST collection whose active environment changed, ADR 0034).
 */
export function forgetToolApprovalsStatement(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  names: readonly string[] | null,
  when?: { sql: string; params: SqlValue[] },
): SqlStatement {
  return db
    .prepare(
      `UPDATE catalog_tools SET approved_fingerprint = NULL,
         state = CASE WHEN state = 'stale' THEN 'stale' ELSE 'quarantined' END
       WHERE owner = ? AND connection_id = ?${names ? ' AND name IN (SELECT value FROM json_each(?))' : ''}
         AND (approved_fingerprint IS NULL OR approved_fingerprint NOT IN (?, ?))${when ? ` AND ${when.sql}` : ''}`,
    )
    .bind(
      owner,
      connectionId,
      ...(names ? [JSON.stringify(names)] : []),
      HOLD_MARKERS.tool,
      HOLD_MARKERS.connection,
      ...(when?.params ?? []),
    );
}

/** The fixed codes of why the listed definition may break a caller that knows the stored one. */
function changeOf(
  row: CatalogRow,
  tool: UpstreamToolDefinition,
  view: string | null,
  budget: ComparisonBudget,
): ChangeReason[] {
  const { inputSchema, outputSchema, annotations } = toCatalogTool(row);
  return definitionChange(
    { inputSchema, outputSchema, annotations, view: row.ui_view ?? null },
    {
      inputSchema: tool.inputSchema ?? {},
      outputSchema: tool.outputSchema ?? null,
      annotations: tool.annotations ?? null,
      view,
    },
    budget,
  );
}

/**
 * Puts a waiting compatible update in the place of the definition the tool runs on. Only while the
 * tool still runs on that definition and still waits with exactly this update; the caller approves it
 * in the same batch.
 */
function adoptStatement(db: SqlDatabase, tool: CatalogTool, update: StoredPendingUpdate): SqlStatement {
  return db
    .prepare(
      `UPDATE catalog_tools SET title = ?, description = ?, input_schema = ?, output_schema = ?, annotations = ?,
         ui_base_fingerprint = CASE WHEN ui_view IS NULL THEN NULL ELSE ? END, risk = ?, revision = revision + 1,
         fingerprint = ?, approved_fingerprint = ?, pending_definition = NULL, change_reasons = NULL
       WHERE owner = ? AND connection_id = ? AND name = ? AND fingerprint = ? AND approved_fingerprint = fingerprint
         AND json_extract(pending_definition, '$.fingerprint') = ?`,
    )
    .bind(
      update.title,
      update.description,
      json(update.inputSchema) ?? '{}',
      json(update.outputSchema),
      json(update.annotations),
      update.baseFingerprint,
      update.risk,
      update.fingerprint,
      update.fingerprint,
      tool.owner,
      tool.connectionId,
      tool.name,
      tool.fingerprint,
      update.fingerprint,
    );
}

export function createCatalog(db: SqlDatabase, now: () => number = Date.now, catalogOptions: CatalogOptions = {}) {
  async function get(owner: string, connectionId: string, name: string): Promise<CatalogTool | null> {
    const row = await db
      .prepare('SELECT * FROM catalog_tools WHERE owner = ? AND connection_id = ? AND name = ?')
      .bind(owner, connectionId, name)
      .first<CatalogRow>();
    return row ? toCatalogTool(row) : null;
  }

  return {
    get,

    /**
     * The catalogued tools among `refs`, by `<connection id>/<tool name>`: one statement per connection,
     * in one batch. Takes at most 98 tools of one connection (a D1 statement binds 100 values).
     */
    async getMany(
      owner: string,
      refs: readonly { connectionId: string; name: string }[],
    ): Promise<Map<string, CatalogTool>> {
      const wanted = new Map<string, Set<string>>();
      for (const { connectionId, name } of refs) {
        wanted.set(connectionId, (wanted.get(connectionId) ?? new Set()).add(name));
      }
      if (wanted.size === 0) return new Map();
      const results = await db.batch(
        [...wanted].map(([connectionId, names]) =>
          db
            .prepare(
              `SELECT * FROM catalog_tools
               WHERE owner = ? AND connection_id = ? AND name IN (${[...names].map(() => '?').join(', ')})`,
            )
            .bind(owner, connectionId, ...names),
        ),
      );
      return new Map(
        results
          .flatMap((result) => batchRows<CatalogRow>(result))
          .map(toCatalogTool)
          .map((tool) => [`${tool.connectionId}/${tool.name}`, tool]),
      );
    },

    /** How many enabled tools of each connection wait for approval (at most 98 connections, one query). */
    async countWaiting(owner: string, connectionIds: readonly string[]): Promise<Map<string, number>> {
      if (connectionIds.length === 0) return new Map();
      const { results } = await db
        .prepare(
          `SELECT connection_id, COUNT(*) AS waiting FROM catalog_tools
           WHERE owner = ? AND connection_id IN (${connectionIds.map(() => '?').join(', ')})
             AND state = 'quarantined' AND enabled = 1
           GROUP BY connection_id`,
        )
        .bind(owner, ...connectionIds)
        .all<{ connection_id: string; waiting: number }>();
      return new Map(results.map((row) => [row.connection_id, Number(row.waiting)]));
    },

    async refresh(
      owner: string,
      connectionId: string,
      tools: readonly UpstreamToolDefinition[],
      options: RefreshOptions = {},
    ): Promise<RefreshSummary> {
      if (!owner || !connectionId) throw new Error('owner and connection id are required');
      const at = now();
      const account = options.keepCompatible?.read;
      const { results } = await db
        .prepare(
          `SELECT *${account ? `, ${account.sql} AS account` : ''} FROM catalog_tools
           WHERE owner = ? AND connection_id = ?`,
        )
        .bind(...(account?.params ?? []), owner, connectionId)
        .all<CatalogRow & { account?: unknown }>();
      // Without a stored tool there is nothing to keep.
      const keepCompatible = options.keepCompatible?.allowed(results[0]?.account) ?? false;
      const existing = new Map(results.map((row) => [row.name, row]));
      // While a connection quarantine still holds any of its tools, a tool it lists for the first
      // time is held too: quarantining the connection holds what it adds later, until every held
      // tool was reviewed. Read from the rows above, so the refresh runs no extra query.
      const connectionHeld = results.some((row) => row.approved_fingerprint === HOLD_MARKERS.connection);
      const seen = new Set<string>();
      const budget = comparisonBudget();
      const settledNames: string[] = [];
      const statements: SqlStatement[] = [];
      const summary: RefreshSummary = {
        total: 0,
        added: 0,
        changed: 0,
        kept: 0,
        quarantined: 0,
        removed: 0,
        skipped: 0,
      };
      const changes: SchemaChange[] = [];
      // Names the upstream lists app-only in any copy; their stored rows leave the catalog (or stay
      // `stale` while held), and a model-visible copy of the same name is skipped as a duplicate.
      const appOnly = new Set<string>();
      for (const tool of tools) {
        if (!isAppOnlyTool(tool)) continue;
        if (typeof tool?.name === 'string' && TOOL_NAME.test(tool.name)) appOnly.add(tool.name);
        else summary.skipped += 1;
      }

      for (const tool of tools) {
        if (isAppOnlyTool(tool)) continue;
        if (
          typeof tool?.name !== 'string' ||
          !TOOL_NAME.test(tool.name) ||
          seen.has(tool.name) ||
          appOnly.has(tool.name)
        ) {
          summary.skipped += 1;
          continue;
        }
        seen.add(tool.name);
        const view = options.views ? upstreamToolView(tool) : null;
        const bound = options.bindings?.get(tool.name);
        const fingerprint = await toolFingerprint({ ...tool, view, binding: bound?.binding });
        // The fingerprint without the view link, so a manager can be told a change is only the link.
        const baseFingerprint = view ? await toolFingerprint({ ...tool, binding: bound?.binding }) : null;
        const nameHash = await toolNameHash(tool.name);
        const metadata = [
          capText(toolTitle(tool), MAX_TITLE_CHARS),
          typeof tool.description === 'string' ? capText(tool.description, MAX_DESCRIPTION_CHARS) : null,
          json(tool.inputSchema) ?? '{}',
          json(tool.outputSchema),
          json(tool.annotations),
          storedView(view),
          baseFingerprint,
          fingerprint,
          bound?.risk ?? classifyToolRisk(tool.annotations ?? null).risk,
        ] as const;
        const previous = existing.get(tool.name);
        const running = previous !== undefined && previous.approved_fingerprint === previous.fingerprint;
        let reasons: ChangeReason[] | null = null;
        if (running && !bound && previous.fingerprint !== fingerprint) {
          const pending = toCatalogTool(previous).pendingUpdate;
          const known = pending?.fingerprint === fingerprint;
          // Found compatible with this same approved definition, by the same rules.
          const judged = known && pending.judgement === JUDGEMENT;
          reasons = judged ? [] : changeOf(previous, tool, storedView(view), budget);
          if (keepCompatible && reasons.length === 0) {
            if (!known) summary.changed += 1;
            summary.kept += 1;
            const [title, description, , , , , , , risk] = metadata;
            const update: StoredPendingUpdate = {
              fingerprint,
              title,
              description,
              inputSchema: tool.inputSchema as Record<string, unknown>,
              outputSchema: (tool.outputSchema as Record<string, unknown> | undefined) ?? null,
              annotations: (tool.annotations as Record<string, unknown> | undefined) ?? null,
              risk,
              seenAt: known ? pending.seenAt : at,
              baseFingerprint,
              judgement: JUDGEMENT,
            };
            // Guarded on the approval it rests on: a hold or another refresh committed meanwhile stays.
            statements.push(
              db
                .prepare(
                  `UPDATE catalog_tools SET state = 'active', discovered_at = ?,
                     pending_definition = CASE WHEN ? THEN pending_definition ELSE ? END
                   WHERE owner = ? AND connection_id = ? AND name = ?
                     AND fingerprint = ? AND approved_fingerprint = fingerprint`,
                )
                .bind(
                  at,
                  judged ? 1 : 0,
                  judged ? null : JSON.stringify(update),
                  owner,
                  connectionId,
                  tool.name,
                  previous.fingerprint,
                ),
            );
            continue;
          }
        }
        const approved = previous
          ? previous.approved_fingerprint
          : connectionHeld
            ? HOLD_MARKERS.connection
            : options.requireApprovalForNewTools
              ? null
              : fingerprint;
        // A hold marker is an approval state of its own, so it stays.
        const settled = options.approves?.get(tool.name) === fingerprint && holdOf(approved) === null;
        if (settled) settledNames.push(tool.name);
        const state: CatalogState = approved === fingerprint ? 'active' : 'quarantined';
        if (state === 'quarantined' && !settled) summary.quarantined += 1;
        if (!previous) {
          summary.added += 1;
          // A concurrent refresh may have inserted the row since the read above: keep its approval.
          statements.push(
            db
              .prepare(
                `INSERT INTO catalog_tools (connection_id, owner, name, revision, title, description, input_schema,
                   output_schema, annotations, ui_view, ui_base_fingerprint, fingerprint, risk, approved_fingerprint, state,
                   enabled, pinned, discovered_at, name_hash)
                 VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)
                 ON CONFLICT (connection_id, name) DO UPDATE SET ${UPSERT_ASSIGNMENTS}
                 WHERE catalog_tools.owner = excluded.owner`,
              )
              .bind(connectionId, owner, tool.name, ...metadata, approved, state, at, nameHash),
          );
          continue;
        }
        if (previous.fingerprint !== fingerprint) {
          summary.changed += 1;
          changes.push({
            name: tool.name,
            previousFingerprint: previous.fingerprint,
            fingerprint,
            previousRevision: previous.revision,
          });
        }
        statements.push(
          db
            .prepare(
              `UPDATE catalog_tools SET title = ?, description = ?, input_schema = ?, output_schema = ?, annotations = ?,
                 ui_view = ?, ui_base_fingerprint = ?, fingerprint = ?, risk = ?, revision = revision + (CASE WHEN fingerprint = ? THEN 0 ELSE 1 END),
                 state = CASE WHEN approved_fingerprint IS ? THEN 'active' ELSE 'quarantined' END, discovered_at = ?,
                 name_hash = ?, pending_definition = NULL,
                 change_reasons = CASE WHEN approved_fingerprint IS ? THEN NULL WHEN fingerprint = ? THEN change_reasons ELSE ? END
               WHERE owner = ? AND connection_id = ? AND name = ?`,
            )
            .bind(
              ...metadata,
              fingerprint,
              fingerprint,
              at,
              nameHash,
              fingerprint,
              fingerprint,
              json(reasons),
              owner,
              connectionId,
              tool.name,
            ),
        );
      }
      for (const row of results) {
        if (seen.has(row.name)) continue;
        if (appOnly.has(row.name) && holdOf(row.approved_fingerprint) === null) {
          // A stale row stays visible to discovery, so an app-only tool's row leaves the catalog.
          if (row.state !== 'stale') summary.removed += 1;
          statements.push(
            db
              .prepare('DELETE FROM catalog_tools WHERE owner = ? AND connection_id = ? AND name = ?')
              .bind(owner, connectionId, row.name),
          );
          continue;
        }
        // A held row, app-only now or not, turns stale and keeps its hold marker: deleting it would
        // let the tool return as a new, auto-approved one. Discovery never shows a held row.
        if (row.state === 'stale') continue;
        summary.removed += 1;
        statements.push(
          db
            .prepare("UPDATE catalog_tools SET state = 'stale' WHERE owner = ? AND connection_id = ? AND name = ?")
            .bind(owner, connectionId, row.name),
        );
      }
      summary.total = seen.size;
      // The caller decided `views` from the connection it loaded before contacting the upstream; an
      // opt-out committed since then must not see its view links written back. Same batch, so the
      // check reads the connection as of this write, and it clears exactly what the opt-out clears.
      if (options.views) {
        statements.push(
          db
            .prepare(
              `UPDATE catalog_tools SET ui_view = NULL, ui_base_fingerprint = NULL
               WHERE owner = ? AND connection_id = ? AND ui_view IS NOT NULL
                 AND NOT EXISTS (SELECT 1 FROM upstream_connections
                                 WHERE owner = ? AND id = ? AND apps_federation = 1)`,
            )
            .bind(owner, connectionId, owner, connectionId),
        );
      }
      if (settledNames.length > 0) {
        // After the writes above, so it approves the definition this refresh stored and no other.
        const approves = settledNames.map((name) => [name, options.approves?.get(name)]);
        statements.push(
          db
            .prepare(
              `UPDATE catalog_tools SET approved_fingerprint = fingerprint, state = 'active', change_reasons = NULL
               WHERE owner = ? AND connection_id = ? AND approved_fingerprint IS NULL AND state != 'stale'
                 AND (name, fingerprint) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                                             FROM json_each(?))`,
            )
            .bind(owner, connectionId, JSON.stringify(approves)),
        );
      }
      statements.push(...(options.alsoRun ?? []));
      const also =
        changes.length > 0 && catalogOptions.onSchemaChanged
          ? await catalogOptions.onSchemaChanged(owner, connectionId, changes, at)
          : null;
      if (also) statements.push(...also.statements);
      const committed = statements.length > 0 ? await db.batch(statements) : [];
      // The extension's statements are the batch's last ones.
      if (also?.afterCommit) also.afterCommit(committed.slice(committed.length - also.statements.length));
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

    /**
     * Count one call that reached the upstream (one statement); ranks the tool for hybrid exposure.
     * `slow` when the call took long enough for the next one to run in the background.
     */
    async recordUse(owner: string, connectionId: string, name: string, slow = false): Promise<void> {
      const at = now();
      await db
        .prepare(
          `UPDATE catalog_tools SET use_count = use_count + 1, last_used_at = ?, slow_at = COALESCE(?, slow_at)
           WHERE owner = ? AND connection_id = ? AND name = ?`,
        )
        .bind(at, slow ? at : null, owner, connectionId, name)
        .run();
    },

    /** Remember that a call of the tool ran out of time, so the next one runs in the background. */
    async recordSlow(owner: string, connectionId: string, name: string): Promise<void> {
      await db
        .prepare('UPDATE catalog_tools SET slow_at = ? WHERE owner = ? AND connection_id = ? AND name = ?')
        .bind(now(), owner, connectionId, name)
        .run();
    },

    /**
     * Enable, disable or approve one tool. `commit` lets the caller commit audit evidence with the
     * change (guarded on the tool still existing, at the reviewed fingerprint when approving); a patch
     * that changes nothing commits nothing.
     */
    async update(
      owner: string,
      connectionId: string,
      name: string,
      patch: ToolUpdate,
      commit: ChangeCommit = plainCommit(db),
    ): Promise<ToolUpdateResult> {
      // Approving and quarantining at once is contradictory; the REST layer refuses it, the store too.
      if (patch.approve && patch.quarantine) throw new Error('approve and quarantine cannot be combined');
      const current = await get(owner, connectionId, name);
      if (!current) return { ok: false, reason: 'not_found' };
      let adopted: StoredPendingUpdate | null = null;
      if (patch.approve) {
        // Approving needs the reviewed fingerprint, so a definition nobody saw is never approved.
        if (patch.expectedFingerprint === undefined) return { ok: false, reason: 'fingerprint_required' };
        if (patch.expectedFingerprint !== current.fingerprint) {
          if (patch.expectedFingerprint !== current.pendingUpdate?.fingerprint) {
            return { ok: false, reason: 'fingerprint_mismatch' };
          }
          adopted = current.pendingUpdate;
        }
      }
      // Every statement and the evidence row share one condition: the tool still exists and, when
      // approving, still has the reviewed fingerprint. A refresh that changed the tool between the
      // read and the batch therefore leaves both the flag and the approval unchanged and records
      // nothing, never an access change without its row.
      const reviewed = adopted?.fingerprint ?? current.fingerprint;
      const guard = patch.approve ? patch.approveGuard : undefined;
      const where =
        `owner = ? AND connection_id = ? AND name = ?${patch.approve ? ' AND fingerprint = ?' : ''}` +
        (guard ? ` AND ${guard.sql}` : '');
      const params: SqlValue[] = [
        owner,
        connectionId,
        name,
        ...(patch.approve ? [reviewed] : []),
        ...(guard ? guard.params : []),
      ];
      const statements: SqlStatement[] = [];
      if (adopted) {
        // First, so that every later statement and the evidence find the row at the adopted fingerprint.
        statements.push(adoptStatement(db, current, adopted));
      }
      if (patch.enabled !== undefined) {
        statements.push(
          db.prepare(`UPDATE catalog_tools SET enabled = ? WHERE ${where}`).bind(patch.enabled ? 1 : 0, ...params),
        );
      }
      if (patch.approve) {
        statements.push(
          db
            .prepare(
              `UPDATE catalog_tools SET approved_fingerprint = fingerprint,
                 state = CASE WHEN state = 'quarantined' THEN 'active' ELSE state END
               WHERE ${where}`,
            )
            .bind(...params),
        );
      }
      if (patch.quarantine) {
        statements.push(
          db.prepare(`UPDATE catalog_tools SET ${HOLD_ASSIGNMENT} WHERE ${where}`).bind(HOLD_MARKERS.tool, ...params),
        );
      }
      if (statements.length > 0) {
        const last = statements.length - 1;
        // Agents see another definition from now on, which no refresh will announce.
        const also = adopted
          ? await catalogOptions.onSchemaChanged?.(
              owner,
              connectionId,
              [
                {
                  name,
                  previousFingerprint: current.fingerprint,
                  fingerprint: adopted.fingerprint,
                  previousRevision: current.revision,
                },
              ],
              now(),
            )
          : null;
        if (also) statements.push(...also.statements);
        if (patch.approve && patch.afterApprove) statements.push(patch.afterApprove);
        const results = await commit(statements, {
          guard: { sql: `EXISTS (SELECT 1 FROM catalog_tools WHERE ${where})`, params },
          applied: (written) => batchChanges(written[last]) > 0,
          detail: { enabled: patch.enabled ?? current.enabled, fingerprint: reviewed },
        });
        if (also?.afterCommit) also.afterCommit(results.slice(last + 1, last + 1 + also.statements.length));
        if (batchChanges(results[last]) === 0) {
          const now = await get(owner, connectionId, name);
          if (!now || !patch.approve) return { ok: false, reason: 'not_found' };
          return now.fingerprint === reviewed && guard
            ? { ok: false, reason: 'guard_failed' }
            : { ok: false, reason: 'fingerprint_mismatch' };
        }
      }
      const tool = await get(owner, connectionId, name);
      return tool ? { ok: true, tool } : { ok: false, reason: 'not_found' };
    },
  };
}

export type Catalog = ReturnType<typeof createCatalog>;
