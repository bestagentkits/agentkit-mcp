import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import { FUNCTION_LIMITS, type FunctionDefinition, type VersionOrigin, type VersionStatus } from './model.js';
import type { FunctionLanguage } from './runtime.js';

/**
 * Storage of reusable functions and their versions (migration `0052_api_functions`). Every query
 * filters on the owner. Writes are returned as statements, so a route commits them in one batch
 * with their audit record; caps and compare-and-set conditions live in the statements themselves, so
 * two racing writes cannot both pass them.
 */

export interface StoredFunction {
  id: string;
  name: string;
  /** The highest version number assigned (0 before the first). */
  latestVersion: number;
  createdAt: number;
  updatedAt: number;
}

export interface StoredVersion extends FunctionDefinition {
  functionId: string;
  version: number;
  major: number;
  status: VersionStatus;
  origin: VersionOrigin;
  digest: string;
  restoredFrom: number | null;
  authorSubject: string;
  authorClient: string;
  createdAt: number;
  decidedAt: number | null;
  decidedClient: string | null;
}

interface FunctionRow {
  id: string;
  name: string;
  next_version: number;
  created_at: number;
  updated_at: number;
}

interface VersionRow {
  function_id: string;
  version: number;
  major: number;
  status: string;
  origin: string;
  language: string;
  source: string;
  digest: string;
  description: string;
  input_schema: string;
  output_schema: string;
  tools: string;
  timeout_ms: number;
  max_tool_calls: number;
  restored_from: number | null;
  author_subject: string;
  author_client: string;
  created_at: number;
  decided_at: number | null;
  decided_client: string | null;
}

const FUNCTION_COLUMNS = 'id, name, next_version, created_at, updated_at';
/** A function row's columns under the `f_` prefix, beside a version row's in one join. */
interface Prefixed {
  f_id: string;
  f_name: string;
  f_next_version: number;
  f_created_at: number;
  f_updated_at: number;
}
const VERSION_COLUMNS = `function_id, version, major, status, origin, language, source, digest, description,
  input_schema, output_schema, tools, timeout_ms, max_tool_calls, restored_from, author_subject, author_client,
  created_at, decided_at, decided_client`;

function functionOf(row: FunctionRow): StoredFunction {
  return {
    id: row.id,
    name: row.name,
    latestVersion: row.next_version - 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function versionOf(row: VersionRow): StoredVersion {
  return {
    functionId: row.function_id,
    version: row.version,
    major: row.major,
    status: row.status as VersionStatus,
    origin: row.origin as VersionOrigin,
    language: row.language as FunctionLanguage,
    source: row.source,
    digest: row.digest,
    description: row.description,
    inputSchema: JSON.parse(row.input_schema) as Record<string, unknown>,
    outputSchema: JSON.parse(row.output_schema) as Record<string, unknown>,
    tools: JSON.parse(row.tools) as { server: string; tool: string }[],
    timeoutMs: row.timeout_ms,
    maxToolCalls: row.max_tool_calls,
    restoredFrom: row.restored_from,
    authorSubject: row.author_subject,
    authorClient: row.author_client,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    decidedClient: row.decided_client,
  };
}

function prefixedFunction(row: Prefixed): StoredFunction {
  return functionOf({
    id: row.f_id,
    name: row.f_name,
    next_version: row.f_next_version,
    created_at: row.f_created_at,
    updated_at: row.f_updated_at,
  });
}

/** Latest approved first: the highest major, then the highest version in it. */
const APPROVED_ORDER = 'ORDER BY major DESC, version DESC';

/** How a caller picks a version: an exact version, the latest approved of a major, or the latest approved. */
export type VersionPin = { version: number } | { major: number } | Record<string, never>;

/** The fields a new version stores beyond its definition. */
export interface NewVersion {
  version: number;
  major: number;
  origin: VersionOrigin;
  digest: string;
  restoredFrom: number | null;
  authorSubject: string;
  authorClient: string;
  /** Callable at once, without a person's decision; its author is recorded as the one who decided. */
  approved: boolean;
}

export function createFunctionStore(db: SqlDatabase, now: () => number = Date.now) {
  const versionInsert = (owner: string, functionId: string, definition: FunctionDefinition, fields: NewVersion) => {
    const values: SqlValue[] = [
      owner,
      functionId,
      fields.version,
      fields.major,
      fields.origin,
      definition.language,
      definition.source,
      fields.digest,
      definition.description,
      JSON.stringify(definition.inputSchema),
      JSON.stringify(definition.outputSchema),
      JSON.stringify(definition.tools),
      definition.timeoutMs,
      definition.maxToolCalls,
      fields.restoredFrom,
      fields.authorSubject,
      fields.authorClient,
      now(),
      fields.approved ? 'approved' : 'proposed',
      ...(fields.approved ? [now(), fields.authorSubject, fields.authorClient] : [null, null, null]),
    ];
    // Proposals from agents are capped per owner, in the same statement, so a racing proposal
    // cannot pass the cap either.
    const waits = fields.origin === 'agent' && !fields.approved;
    const pendingCap = waits
      ? `AND (SELECT COUNT(*) FROM gateway_function_versions
             WHERE owner = ? AND status = 'proposed' AND origin = 'agent') < ?`
      : '';
    const capValues: SqlValue[] = waits ? [owner, FUNCTION_LIMITS.maxPendingProposalsPerOwner] : [];
    return db
      .prepare(
        `INSERT OR IGNORE INTO gateway_function_versions (owner, function_id, version, major, origin, language, source,
           digest, description, input_schema, output_schema, tools, timeout_ms, max_tool_calls, restored_from,
           author_subject, author_client, created_at, status, decided_at, decided_subject, decided_client)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT next_version FROM gateway_functions WHERE owner = ? AND id = ?) = ?
           AND (SELECT COUNT(*) FROM gateway_function_versions WHERE owner = ? AND function_id = ?) < ?
           ${pendingCap}`,
      )
      .bind(
        ...values,
        owner,
        functionId,
        fields.version + 1,
        owner,
        functionId,
        FUNCTION_LIMITS.maxVersionsPerFunction,
        ...capValues,
      );
  };

  return {
    /** A page of functions by name, each with its latest approved version (null when none). */
    async list(owner: string, page: { limit: number; offset: number }) {
      const { results } = await db
        .prepare(
          `SELECT f.id AS f_id, f.name AS f_name, f.next_version AS f_next_version, f.created_at AS f_created_at,
             f.updated_at AS f_updated_at, ${VERSION_COLUMNS.split(',')
               .map((column) => `v.${column.trim()}`)
               .join(', ')},
             (SELECT COUNT(*) FROM gateway_functions WHERE owner = ?) AS total
           FROM gateway_functions f
           LEFT JOIN gateway_function_versions v ON v.owner = f.owner AND v.function_id = f.id
             AND v.version = (SELECT p.version FROM gateway_function_versions p
               WHERE p.owner = f.owner AND p.function_id = f.id AND p.status = 'approved'
               ORDER BY p.major DESC, p.version DESC LIMIT 1)
           WHERE f.owner = ? ORDER BY f.name LIMIT ? OFFSET ?`,
        )
        .bind(owner, owner, page.limit, page.offset)
        .all<Prefixed & VersionRow & { total: number }>();
      return {
        items: results.map((row) => ({
          fn: prefixedFunction(row),
          current: row.version === null ? null : versionOf(row),
        })),
        total: results[0]?.total ?? 0,
      };
    },

    /** One function by id or, failing that, by name. */
    async get(owner: string, ref: string): Promise<StoredFunction | null> {
      const row = await db
        .prepare(
          `SELECT ${FUNCTION_COLUMNS} FROM gateway_functions WHERE owner = ? AND (id = ? OR name = ?)
           ORDER BY id = ? DESC LIMIT 1`,
        )
        .bind(owner, ref, ref, ref)
        .first<FunctionRow>();
      return row ? functionOf(row) : null;
    },

    async version(owner: string, functionId: string, version: number): Promise<StoredVersion | null> {
      const row = await db
        .prepare(
          `SELECT ${VERSION_COLUMNS} FROM gateway_function_versions WHERE owner = ? AND function_id = ? AND version = ?`,
        )
        .bind(owner, functionId, version)
        .first<VersionRow>();
      return row ? versionOf(row) : null;
    },

    async versions(owner: string, functionId: string, page: { limit: number; offset: number }) {
      const { results } = await db
        .prepare(
          `SELECT ${VERSION_COLUMNS},
             (SELECT COUNT(*) FROM gateway_function_versions WHERE owner = ? AND function_id = ?) AS total
           FROM gateway_function_versions WHERE owner = ? AND function_id = ?
           ORDER BY version DESC LIMIT ? OFFSET ?`,
        )
        .bind(owner, functionId, owner, functionId, page.limit, page.offset)
        .all<VersionRow & { total: number }>();
      return { items: results.map(versionOf), total: results[0]?.total ?? 0 };
    },

    /** The latest approved version, of `major` when given. */
    async latestApproved(owner: string, functionId: string, major?: number): Promise<StoredVersion | null> {
      const row = await db
        .prepare(
          `SELECT ${VERSION_COLUMNS} FROM gateway_function_versions
           WHERE owner = ? AND function_id = ? AND status = 'approved' ${major === undefined ? '' : 'AND major = ?'}
           ${APPROVED_ORDER} LIMIT 1`,
        )
        .bind(owner, functionId, ...(major === undefined ? [] : [major]))
        .first<VersionRow>();
      return row ? versionOf(row) : null;
    },

    /** The approved version a call would run if the current one were withdrawn, or null. */
    async previousApproved(owner: string, functionId: string): Promise<number | null> {
      const row = await db
        .prepare(
          `SELECT version FROM gateway_function_versions
           WHERE owner = ? AND function_id = ? AND status = 'approved' ${APPROVED_ORDER} LIMIT 1 OFFSET 1`,
        )
        .bind(owner, functionId)
        .first<{ version: number }>();
      return row?.version ?? null;
    },

    /** The highest major any version of the function has, or 0. */
    async maxMajor(owner: string, functionId: string): Promise<number> {
      const row = await db
        .prepare('SELECT MAX(major) AS major FROM gateway_function_versions WHERE owner = ? AND function_id = ?')
        .bind(owner, functionId)
        .first<{ major: number | null }>();
      return row?.major ?? 0;
    },

    /**
     * The approved version a call runs, with its function, in one query: by name, then the exact
     * version, the latest approved of a major, or the latest approved overall.
     */
    async callable(
      owner: string,
      name: string,
      pin: VersionPin,
    ): Promise<{ fn: StoredFunction; version: StoredVersion | null } | null> {
      const exact = 'version' in pin && pin.version !== undefined;
      const major = 'major' in pin && pin.major !== undefined;
      const filter = exact ? 'AND p.version = ?' : major ? 'AND p.major = ?' : '';
      const value: SqlValue[] = exact ? [pin.version as number] : major ? [pin.major as number] : [];
      const row = await db
        .prepare(
          `SELECT f.id AS f_id, f.name AS f_name, f.next_version AS f_next_version, f.created_at AS f_created_at,
             f.updated_at AS f_updated_at, ${VERSION_COLUMNS.split(',')
               .map((column) => `v.${column.trim()}`)
               .join(', ')}
           FROM gateway_functions f
           LEFT JOIN gateway_function_versions v ON v.owner = f.owner AND v.function_id = f.id
             AND v.version = (SELECT p.version FROM gateway_function_versions p
               WHERE p.owner = f.owner AND p.function_id = f.id AND p.status = 'approved' ${filter}
               ORDER BY p.major DESC, p.version DESC LIMIT 1)
           WHERE f.owner = ? AND f.name = ?`,
        )
        .bind(...value, owner, name)
        .first<Prefixed & VersionRow>();
      if (!row) return null;
      return { fn: prefixedFunction(row), version: row.version === null ? null : versionOf(row) };
    },

    /** Whether the version is still approved: read before each nested call of a run. */
    async stillApproved(owner: string, functionId: string, version: number): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT 1 AS hit FROM gateway_function_versions
           WHERE owner = ? AND function_id = ? AND version = ? AND status = 'approved'`,
        )
        .bind(owner, functionId, version)
        .first<{ hit: number }>();
      return row !== null;
    },

    /** A new function with its first version, refused (no rows) when the name is taken or at the cap. */
    create(
      owner: string,
      id: string,
      name: string,
      definition: FunctionDefinition,
      fields: NewVersion,
    ): SqlStatement[] {
      const at = now();
      return [
        db
          .prepare(
            `INSERT INTO gateway_functions (owner, id, name, next_version, created_at, updated_at)
             SELECT ?, ?, ?, 2, ?, ?
             WHERE NOT EXISTS (SELECT 1 FROM gateway_functions WHERE owner = ? AND name = ?)
               AND (SELECT COUNT(*) FROM gateway_functions WHERE owner = ?) < ?`,
          )
          .bind(owner, id, name, at, at, owner, name, owner, FUNCTION_LIMITS.maxFunctionsPerOwner),
        versionInsert(owner, id, definition, { ...fields, version: 1 }),
      ];
    },

    /**
     * A new version numbered `fields.version`: written only while the function's next number is
     * still that version (compare-and-set), the function holds fewer versions than the cap and, for
     * an agent's proposal that waits, the owner fewer pending proposals than theirs.
     */
    addVersion(owner: string, functionId: string, definition: FunctionDefinition, fields: NewVersion): SqlStatement[] {
      return [
        db
          .prepare(
            `UPDATE gateway_functions SET next_version = ? + 1, updated_at = ?
             WHERE owner = ? AND id = ? AND next_version = ?`,
          )
          .bind(fields.version, now(), owner, functionId, fields.version),
        versionInsert(owner, functionId, definition, fields),
      ];
    },

    /**
     * Guard: this write's version row exists, with its digest and author (a racing save that took the
     * same number first is not this write's).
     */
    versionWritten(owner: string, functionId: string, version: number, digest: string, authorClient: string) {
      return {
        sql: `EXISTS (SELECT 1 FROM gateway_function_versions WHERE owner = ? AND function_id = ? AND version = ?
                AND digest = ? AND author_client = ?)`,
        params: [owner, functionId, version, digest, authorClient],
      };
    },

    /**
     * Decide a proposed version with the digest the reviewer read. An approval is refused, in the
     * statement, when the deciding subject made the version through the same client.
     */
    decide(
      owner: string,
      functionId: string,
      version: number,
      decision: 'approved' | 'rejected',
      digest: string,
      decider: { subject: string; clientId: string },
    ): SqlStatement {
      const notAuthor = decision === 'approved' ? 'AND NOT (author_subject = ? AND author_client = ?)' : '';
      return db
        .prepare(
          `UPDATE gateway_function_versions SET status = ?, decided_at = ?, decided_subject = ?, decided_client = ?
           WHERE owner = ? AND function_id = ? AND version = ? AND status = 'proposed' AND digest = ? ${notAuthor}`,
        )
        .bind(
          decision,
          now(),
          decider.subject,
          decider.clientId,
          owner,
          functionId,
          version,
          digest,
          ...(decision === 'approved' ? [decider.subject, decider.clientId] : []),
        );
    },

    /** Guard: the version now has `status`. */
    hasStatus(owner: string, functionId: string, version: number, status: VersionStatus) {
      return {
        sql: `EXISTS (SELECT 1 FROM gateway_function_versions
                WHERE owner = ? AND function_id = ? AND version = ? AND status = ?)`,
        params: [owner, functionId, version, status],
      };
    },

    /** The approved versions a rollback to `target` withdraws: every one later than it. */
    async newerApproved(owner: string, functionId: string, target: { version: number; major: number }) {
      const { results } = await db
        .prepare(
          `SELECT version FROM gateway_function_versions
           WHERE owner = ? AND function_id = ? AND status = 'approved' AND (major > ? OR (major = ? AND version > ?))
           ORDER BY version`,
        )
        .bind(owner, functionId, target.major, target.major, target.version)
        .all<{ version: number }>();
      return results.map((row) => row.version);
    },

    /** Withdraw the approved versions later than `target`, only while `target` is still approved. */
    rollback(
      owner: string,
      functionId: string,
      target: { version: number; major: number },
      decider: { subject: string; clientId: string },
    ): SqlStatement {
      return db
        .prepare(
          `UPDATE gateway_function_versions SET status = 'withdrawn', decided_at = ?, decided_subject = ?, decided_client = ?
           WHERE owner = ? AND function_id = ? AND status = 'approved' AND (major > ? OR (major = ? AND version > ?))
             AND EXISTS (SELECT 1 FROM gateway_function_versions
               WHERE owner = ? AND function_id = ? AND version = ? AND status = 'approved')`,
        )
        .bind(
          now(),
          decider.subject,
          decider.clientId,
          owner,
          functionId,
          target.major,
          target.major,
          target.version,
          owner,
          functionId,
          target.version,
        );
    },

    /** Withdraw the approved version `version`, only while no other version is approved. */
    withdrawOnly(
      owner: string,
      functionId: string,
      version: number,
      decider: { subject: string; clientId: string },
    ): SqlStatement {
      return db
        .prepare(
          `UPDATE gateway_function_versions SET status = 'withdrawn', decided_at = ?, decided_subject = ?, decided_client = ?
           WHERE owner = ? AND function_id = ? AND version = ? AND status = 'approved'
             AND NOT EXISTS (SELECT 1 FROM gateway_function_versions
               WHERE owner = ? AND function_id = ? AND version <> ? AND status = 'approved')`,
        )
        .bind(now(), decider.subject, decider.clientId, owner, functionId, version, owner, functionId, version);
    },

    remove(owner: string, functionId: string): SqlStatement[] {
      return [
        db.prepare('DELETE FROM gateway_function_versions WHERE owner = ? AND function_id = ?').bind(owner, functionId),
        db.prepare('DELETE FROM gateway_functions WHERE owner = ? AND id = ?').bind(owner, functionId),
      ];
    },

    /** Pending agent proposals of the owner (the cap's count). */
    async pendingProposals(owner: string): Promise<number> {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS n FROM gateway_function_versions WHERE owner = ? AND status = 'proposed' AND origin = 'agent'`,
        )
        .bind(owner)
        .first<{ n: number }>();
      return row?.n ?? 0;
    },
  };
}

export type FunctionStore = ReturnType<typeof createFunctionStore>;
