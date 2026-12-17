import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import {
  API_VAULT_LIMITS,
  parseStoredOperation,
  type RestEnvironment,
  type RestOperation,
  storedOperation,
} from './model.js';

/**
 * Storage of REST operations and environments (ADR 0033). Every query filters on `owner` and the
 * connection id, and every write is conditional on the owner's `rest` connection existing, so one
 * owner can never read or change another's definitions, and a connection deleted meanwhile gets no
 * orphaned row. Writes are returned as statements, so a route commits them in one batch with their
 * audit record.
 */

interface EnvironmentRow {
  id: string;
  owner: string;
  connection_id: string;
  name: string;
  base_url: string;
  variables: string;
  credential_query: string | null;
  secret_ref: string;
  active: number;
  created_at: number;
  updated_at: number;
}

/** The one secret reference this release binds: the connection's own sealed credential. */
export function connectionSecretRef(connectionId: string): string {
  return `connection:${connectionId}`;
}

function toEnvironment(row: EnvironmentRow): RestEnvironment {
  let variables: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(row.variables);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) variables = parsed as Record<string, string>;
  } catch {
    // An unreadable column reads as no variables; a template that needs one then fails to build.
  }
  return {
    id: row.id,
    connectionId: row.connection_id,
    name: row.name,
    baseUrl: row.base_url,
    variables,
    credentialQuery: row.credential_query,
    secretRef: row.secret_ref,
    active: row.active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** `EXISTS` over the owner's REST connection, the guard of every write here. */
export function restConnectionGuard(owner: string, connectionId: string): { sql: string; params: SqlValue[] } {
  return {
    sql: "EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')",
    params: [owner, connectionId],
  };
}

export function createApiVaultStore(db: SqlDatabase, now: () => number = Date.now) {
  return {
    /** Every operation of one connection, by name; a row that no longer parses is skipped. */
    async listOperations(owner: string, connectionId: string): Promise<RestOperation[]> {
      const { results } = await db
        .prepare('SELECT definition FROM api_operations WHERE owner = ? AND connection_id = ? ORDER BY name LIMIT ?')
        .bind(owner, connectionId, API_VAULT_LIMITS.maxOperationsPerConnection)
        .all<{ definition: string }>();
      return results.map((row) => parseStoredOperation(row.definition)).filter((op): op is RestOperation => !!op);
    },

    async getOperation(owner: string, connectionId: string, name: string): Promise<RestOperation | null> {
      const row = await db
        .prepare('SELECT definition FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?')
        .bind(owner, connectionId, name)
        .first<{ definition: string }>();
      return row ? parseStoredOperation(row.definition) : null;
    },

    async countOperations(owner: string, connectionId: string): Promise<number> {
      const row = await db
        .prepare('SELECT COUNT(*) AS n FROM api_operations WHERE owner = ? AND connection_id = ?')
        .bind(owner, connectionId)
        .first<{ n: number }>();
      return Number(row?.n ?? 0);
    },

    /**
     * Inserts, each only while the owner's REST connection exists, the name is free and the
     * connection holds fewer than the limit (counted in the same statement, so a racing insert
     * cannot pass it). A statement that wrote nothing reports 0 changes.
     */
    insertOperations(owner: string, connectionId: string, operations: readonly RestOperation[]): SqlStatement[] {
      const at = now();
      return operations.map((operation) =>
        db
          .prepare(
            `INSERT INTO api_operations (owner, connection_id, name, definition, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')
               AND (SELECT COUNT(*) FROM api_operations WHERE owner = ? AND connection_id = ?) < ?
             ON CONFLICT (owner, connection_id, name) DO NOTHING`,
          )
          .bind(
            owner,
            connectionId,
            operation.name,
            storedOperation(operation),
            at,
            at,
            owner,
            connectionId,
            owner,
            connectionId,
            API_VAULT_LIMITS.maxOperationsPerConnection,
          ),
      );
    },

    replaceOperation(owner: string, connectionId: string, operation: RestOperation): SqlStatement {
      return db
        .prepare(
          'UPDATE api_operations SET definition = ?, updated_at = ? WHERE owner = ? AND connection_id = ? AND name = ?',
        )
        .bind(storedOperation(operation), now(), owner, connectionId, operation.name);
    },

    deleteOperation(owner: string, connectionId: string, name: string): SqlStatement {
      return db
        .prepare('DELETE FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?')
        .bind(owner, connectionId, name);
    },

    async listEnvironments(owner: string, connectionId: string): Promise<RestEnvironment[]> {
      const { results } = await db
        .prepare('SELECT * FROM api_environments WHERE owner = ? AND connection_id = ? ORDER BY name LIMIT ?')
        .bind(owner, connectionId, API_VAULT_LIMITS.maxEnvironmentsPerConnection)
        .all<EnvironmentRow>();
      return results.map(toEnvironment);
    },

    async getEnvironment(owner: string, connectionId: string, id: string): Promise<RestEnvironment | null> {
      const row = await db
        .prepare('SELECT * FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ?')
        .bind(owner, connectionId, id)
        .first<EnvironmentRow>();
      return row ? toEnvironment(row) : null;
    },

    /** The connection's active environment, or null when it has none (its calls are refused). */
    async activeEnvironment(owner: string, connectionId: string): Promise<RestEnvironment | null> {
      const row = await db
        .prepare('SELECT * FROM api_environments WHERE owner = ? AND connection_id = ? AND active = 1')
        .bind(owner, connectionId)
        .first<EnvironmentRow>();
      return row ? toEnvironment(row) : null;
    },

    /**
     * Insert one environment while the owner's REST connection exists, the name is free and the
     * connection holds fewer than the limit. An active one first deactivates the others (same
     * batch), so the partial unique index never sees two.
     */
    insertEnvironment(
      owner: string,
      connectionId: string,
      environment: Pick<RestEnvironment, 'id' | 'name' | 'baseUrl' | 'variables' | 'credentialQuery' | 'active'>,
    ): SqlStatement[] {
      const at = now();
      const statements: SqlStatement[] = [];
      if (environment.active) statements.push(this.deactivateAll(owner, connectionId));
      statements.push(
        db
          .prepare(
            `INSERT INTO api_environments (id, owner, connection_id, name, base_url, variables, credential_query,
               secret_ref, active, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')
               AND (SELECT COUNT(*) FROM api_environments WHERE owner = ? AND connection_id = ?) < ?
             ON CONFLICT (owner, connection_id, name) DO NOTHING`,
          )
          .bind(
            environment.id,
            owner,
            connectionId,
            environment.name,
            environment.baseUrl,
            JSON.stringify(environment.variables),
            environment.credentialQuery,
            connectionSecretRef(connectionId),
            environment.active ? 1 : 0,
            at,
            at,
            owner,
            connectionId,
            owner,
            connectionId,
            API_VAULT_LIMITS.maxEnvironmentsPerConnection,
          ),
      );
      return statements;
    },

    updateEnvironment(
      owner: string,
      connectionId: string,
      id: string,
      patch: Partial<Pick<RestEnvironment, 'baseUrl' | 'variables' | 'credentialQuery'>>,
    ): SqlStatement {
      const columns: [string, SqlValue][] = [];
      if (patch.baseUrl !== undefined) columns.push(['base_url', patch.baseUrl]);
      if (patch.variables !== undefined) columns.push(['variables', JSON.stringify(patch.variables)]);
      if (patch.credentialQuery !== undefined) columns.push(['credential_query', patch.credentialQuery]);
      columns.push(['updated_at', now()]);
      return db
        .prepare(
          `UPDATE api_environments SET ${columns.map(([column]) => `${column} = ?`).join(', ')}
           WHERE owner = ? AND connection_id = ? AND id = ?`,
        )
        .bind(...columns.map(([, value]) => value), owner, connectionId, id);
    },

    deactivateAll(owner: string, connectionId: string): SqlStatement {
      return db
        .prepare('UPDATE api_environments SET active = 0 WHERE owner = ? AND connection_id = ? AND active = 1')
        .bind(owner, connectionId);
    },

    /** Activate one environment: deactivate the others first, in the same batch. */
    activateEnvironment(owner: string, connectionId: string, id: string): SqlStatement[] {
      return [
        this.deactivateAll(owner, connectionId),
        db
          .prepare(
            'UPDATE api_environments SET active = 1, updated_at = ? WHERE owner = ? AND connection_id = ? AND id = ?',
          )
          .bind(now(), owner, connectionId, id),
      ];
    },

    /** Delete an environment that is not active; the active one stays until another replaces it. */
    deleteEnvironment(owner: string, connectionId: string, id: string): SqlStatement {
      return db
        .prepare('DELETE FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ? AND active = 0')
        .bind(owner, connectionId, id);
    },

    /**
     * Show the active environment's base URL as the REST connection's `url` (display only; calls
     * read the environment row).
     */
    connectionUrl(owner: string, connectionId: string, baseUrl: string): SqlStatement {
      return db
        .prepare("UPDATE upstream_connections SET url = ?, updated_at = ? WHERE owner = ? AND id = ? AND kind = 'rest'")
        .bind(baseUrl, now(), owner, connectionId);
    },

    /** Every definition of a connection, for its deletion batch. */
    forgetConnection(owner: string, connectionId: string): SqlStatement[] {
      return [
        db.prepare('DELETE FROM api_operations WHERE owner = ? AND connection_id = ?').bind(owner, connectionId),
        db.prepare('DELETE FROM api_environments WHERE owner = ? AND connection_id = ?').bind(owner, connectionId),
      ];
    },
  };
}

export type ApiVaultStore = ReturnType<typeof createApiVaultStore>;
