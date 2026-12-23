import { forgetToolApprovalsStatement } from '../catalog/catalog-store.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import type { EncryptedCredential } from '../upstream/credential-vault.js';
import {
  API_VAULT_LIMITS,
  ENVIRONMENT_INVOKE,
  type EnvironmentMode,
  parseStoredOperation,
  type RestEnvironment,
  type RestOperation,
  storedOperation,
} from './model.js';
import { OWNER_IN_RANGE, prefixRange, WORKSPACE_APPROVAL_PREFIX } from './sharing-model.js';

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
  invoke_policy: string | null;
  credential_key_id: string | null;
  auth_status: string | null;
}

/** The sealed credential columns of an environment's own secret slot. */
interface EnvironmentCredentialRow {
  credential_key_id: string | null;
  credential_iv: string | null;
  credential_ciphertext: string | null;
}

/**
 * The environment's call policy as its `environment`-level `invoke` rules give it (ADR 0036): no rule
 * is `inherit`; otherwise any unrecognised effect or `deny` is `deny` (fail closed), then `approve`,
 * then `allow`. `t` names the `api_environments` row. Read in the same query as the row.
 */
function environmentInvokeSql(t: string): string {
  return `(SELECT CASE WHEN COUNT(*) = 0 THEN 'inherit'
      WHEN SUM(CASE WHEN p.effect IN ('allow', 'approve') THEN 0 ELSE 1 END) > 0 THEN 'deny'
      WHEN SUM(CASE WHEN p.effect = 'approve' THEN 1 ELSE 0 END) > 0 THEN 'approve' ELSE 'allow' END
    FROM policies p WHERE p.owner = ${t}.owner AND p.action = 'invoke' AND p.level = 'environment'
      AND p.target = ${t}.connection_id || '/' || ${t}.id)`;
}

/** Columns of an environment row as views read it: never the sealed credential itself. */
const ENVIRONMENT_COLUMNS = `id, owner, connection_id, name, base_url, variables, credential_query, secret_ref, active,
  created_at, updated_at, ${environmentInvokeSql('api_environments')} AS invoke_policy, credential_key_id, auth_status`;

/** The one secret reference this release binds: the connection's own sealed credential. */
export function connectionSecretRef(connectionId: string): string {
  return `connection:${connectionId}`;
}

/** The secret reference of an environment's own credential slot. */
export function environmentSecretRef(environmentId: string): string {
  return `environment:${environmentId}`;
}

/**
 * The binding an environment's own credential is sealed under: the owner and a key naming the
 * connection and the environment, so a sealed slot copied to another environment, connection or
 * owner fails authentication instead of opening.
 */
export function environmentCredentialBinding(owner: string, connectionId: string, environmentId: string) {
  return { owner, connectionId: `${connectionId}/environment/${environmentId}` };
}

/** Who made an edit: the principal's subject and the OAuth client it acted through. */
export interface Editor {
  subject: string;
  clientId: string;
}

/** Tags as stored for search: `,a,b,` so one `instr` finds a whole tag. */
export function storedTags(tags: readonly string[]): string {
  return tags.length === 0 ? '' : `,${tags.join(',')},`;
}

const isInvoke = (value: unknown): value is EnvironmentMode =>
  typeof value === 'string' && (value === 'allow' || (ENVIRONMENT_INVOKE as readonly string[]).includes(value));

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
    hasCredential: row.credential_key_id !== null && row.credential_key_id !== undefined,
    // An unreadable value fails closed: calls in the environment are refused.
    invoke:
      row.invoke_policy === null || row.invoke_policy === undefined
        ? 'inherit'
        : isInvoke(row.invoke_policy)
          ? row.invoke_policy
          : 'deny',
    active: row.active === 1,
    ...(row.auth_status === 'auth_required' ? { authStatus: 'auth_required' as const } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * What a call in progress checks before it reads a further page: the environment's revision and
 * policy, its secret reference, the sealing of the connection's credential and whether the
 * connection is still enabled. Null when the environment (or its connection) is gone.
 */
export interface CallStamp {
  updatedAt: number;
  invoke: EnvironmentMode;
  secretRef: string;
  connectionIv: string | null;
  enabled: boolean;
}

/** `EXISTS` over the owner's REST connection, the guard of every write here. */
export function restConnectionGuard(owner: string, connectionId: string): { sql: string; params: SqlValue[] } {
  return {
    sql: "EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')",
    params: [owner, connectionId],
  };
}

/** Which environment {@link createApiVaultStore}'s `environmentState` reads: one by id, or the active one. */
export type EnvironmentWhich = { id: string } | 'active';

/**
 * The state of one environment as one text: its id, active flag, base URL, secret reference and the IV of the
 * sealed secret that reference names (a new sealing has a new IV; an empty slot has none).
 */
function environmentStateSql(which: EnvironmentWhich): string {
  return `SELECT e.id || '|' || e.active || '|' || e.base_url || '|' || e.secret_ref || '|' || COALESCE(CASE
      WHEN e.secret_ref = 'environment:' || e.id THEN e.credential_iv
      WHEN e.secret_ref = 'connection:' || e.connection_id THEN
        (SELECT u.iv FROM upstream_credentials u WHERE u.owner = e.owner AND u.connection_id = e.connection_id)
    END, '')
    FROM api_environments e WHERE e.owner = ? AND e.connection_id = ? AND ${which === 'active' ? 'e.active = 1' : 'e.id = ?'}`;
}

function environmentStateParams(owner: string, connectionId: string, which: EnvironmentWhich): SqlValue[] {
  return which === 'active' ? [owner, connectionId] : [owner, connectionId, which.id];
}

/** The origin of the normalized URL in `column`, as `new URL(...).origin` reads it. */
function originSql(column: string): string {
  return `substr(${column}, 1, instr(${column}, '//') + instr(substr(${column}, instr(${column}, '//') + 2) || '/', '/'))`;
}

/** Whether the connection itself holds a credential to send. Parameters: owner, connection id. */
const CONNECTION_HOLDS_KEY = `COALESCE((SELECT c.auth_type FROM upstream_connections c WHERE c.owner = ? AND c.id = ?), 'none') != 'none'`;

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
    insertOperations(
      owner: string,
      connectionId: string,
      operations: readonly RestOperation[],
      editor: Editor,
    ): SqlStatement[] {
      const at = now();
      return operations.map((operation) =>
        db
          .prepare(
            `INSERT INTO api_operations (owner, connection_id, name, definition, tags, created_at, updated_at,
               edited_by_subject, edited_by_client)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')
               AND (SELECT COUNT(*) FROM api_operations WHERE owner = ? AND connection_id = ?) < ?
             ON CONFLICT (owner, connection_id, name) DO NOTHING`,
          )
          .bind(
            owner,
            connectionId,
            operation.name,
            storedOperation(operation),
            storedTags(operation.tags),
            at,
            at,
            editor.subject,
            editor.clientId,
            owner,
            connectionId,
            owner,
            connectionId,
            API_VAULT_LIMITS.maxOperationsPerConnection,
          ),
      );
    },

    replaceOperation(owner: string, connectionId: string, operation: RestOperation, editor: Editor): SqlStatement {
      return db
        .prepare(
          `UPDATE api_operations SET definition = ?, tags = ?, updated_at = ?, edited_by_subject = ?, edited_by_client = ?
           WHERE owner = ? AND connection_id = ? AND name = ?`,
        )
        .bind(
          storedOperation(operation),
          storedTags(operation.tags),
          now(),
          editor.subject,
          editor.clientId,
          owner,
          connectionId,
          operation.name,
        );
    },

    /**
     * Record `editor` as the last editor of every operation of the connection: a change of its
     * environments or credential changes what each of them sends, and so what an approval approves.
     */
    markEdited(owner: string, connectionId: string, editor: Editor): SqlStatement {
      return db
        .prepare(
          'UPDATE api_operations SET edited_by_subject = ?, edited_by_client = ? WHERE owner = ? AND connection_id = ?',
        )
        .bind(editor.subject, editor.clientId, owner, connectionId);
    },

    /** Who last changed what the operation sends, or null when unknown (or no such operation). */
    async operationEditor(owner: string, connectionId: string, name: string): Promise<Editor | null> {
      const row = await db
        .prepare(
          `SELECT edited_by_subject, edited_by_client FROM api_operations
           WHERE owner = ? AND connection_id = ? AND name = ?`,
        )
        .bind(owner, connectionId, name)
        .first<{ edited_by_subject: string | null; edited_by_client: string | null }>();
      return row?.edited_by_subject && row.edited_by_client
        ? { subject: row.edited_by_subject, clientId: row.edited_by_client }
        : null;
    },

    /**
     * The guard an approval of the operation commits under: its last edit was not made by the same
     * subject through `clientId` (evaluated in the approval's own batch, so an edit racing it cannot
     * slip past). Another person's edit through a client of the same id (a workspace editor in the
     * console, ADR 0039) is not the approver's own; a row from before subjects were recorded compares
     * the client only.
     */
    notEditedBy(owner: string, connectionId: string, name: string, clientId: string, subject: string) {
      return {
        sql: `NOT EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?
                AND edited_by_client = ? AND (edited_by_subject IS NULL OR edited_by_subject = ?))`,
        params: [owner, connectionId, name, clientId, subject],
      };
    },

    /**
     * The guard a workspace approver's approval commits under (ADR 0039): the approver did not make
     * the operation's last edit, through any client.
     */
    notEditedBySubject(owner: string, connectionId: string, name: string, subject: string) {
      return {
        sql: `NOT EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?
                AND edited_by_subject = ?)`,
        params: [owner, connectionId, name, subject],
      };
    },

    deleteOperation(owner: string, connectionId: string, name: string): SqlStatement {
      return db
        .prepare('DELETE FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?')
        .bind(owner, connectionId, name);
    },

    /**
     * Forget the catalog approval of each operation's tool unless the operation is stored with
     * exactly the definition given for it (ADR 0033): an approval covers only the definition a
     * person reviewed, so a write never lets the next rebuild reactivate a fingerprint approved
     * earlier, whether a deleted operation is added back unchanged or an edit returns to an approved
     * definition. Commit it in the write's batch, before the inserts and replaces of `written` (a
     * replace that changes nothing, and an insert refused because the name is taken, keep the
     * approval) and after the deletes of `removed`. A manager's hold is kept. One statement or none.
     */
    forgetApprovals(
      owner: string,
      connectionId: string,
      written: readonly RestOperation[],
      removed: readonly string[] = [],
    ): SqlStatement[] {
      const names = [...written.map((operation) => operation.name), ...removed];
      if (names.length === 0) return [];
      const kept = written.map((operation) => ({ name: operation.name, definition: storedOperation(operation) }));
      return [
        forgetToolApprovalsStatement(db, owner, connectionId, names, {
          sql: `NOT EXISTS (SELECT 1 FROM api_operations o JOIN json_each(?) w
                  ON o.name = json_extract(w.value, '$.name') AND o.definition = json_extract(w.value, '$.definition')
                WHERE o.owner = catalog_tools.owner AND o.connection_id = catalog_tools.connection_id
                  AND o.name = catalog_tools.name)`,
          params: [JSON.stringify(kept)],
        }),
      ];
    },

    /**
     * Forget the catalog approval of every operation of the connection, in the batch of an
     * environment write that changes the active environment's binding (another environment
     * activated, or the active one's destination, variables, credential query parameter, secret
     * reference or credential placement changed; ADR 0034). Every fingerprint then moves, so the
     * catalog approvals of the active environment cover a destination no longer in use, and going
     * back to the earlier values must not reactivate them without a fresh review. A manager's hold
     * is kept.
     */
    forgetEnvironmentApprovals(owner: string, connectionId: string): SqlStatement {
      return forgetToolApprovalsStatement(db, owner, connectionId, null);
    },

    async listEnvironments(owner: string, connectionId: string): Promise<RestEnvironment[]> {
      const { results } = await db
        .prepare(
          `SELECT ${ENVIRONMENT_COLUMNS} FROM api_environments WHERE owner = ? AND connection_id = ? ORDER BY name LIMIT ?`,
        )
        .bind(owner, connectionId, API_VAULT_LIMITS.maxEnvironmentsPerConnection)
        .all<EnvironmentRow>();
      return results.map(toEnvironment);
    },

    async getEnvironment(owner: string, connectionId: string, id: string): Promise<RestEnvironment | null> {
      const row = await db
        .prepare(`SELECT ${ENVIRONMENT_COLUMNS} FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ?`)
        .bind(owner, connectionId, id)
        .first<EnvironmentRow>();
      return row ? toEnvironment(row) : null;
    },

    /** The connection's active environment, or null when it has none (its calls are refused). */
    async activeEnvironment(owner: string, connectionId: string): Promise<RestEnvironment | null> {
      const row = await db
        .prepare(
          `SELECT ${ENVIRONMENT_COLUMNS} FROM api_environments WHERE owner = ? AND connection_id = ? AND active = 1`,
        )
        .bind(owner, connectionId)
        .first<EnvironmentRow>();
      return row ? toEnvironment(row) : null;
    },

    async environmentByName(owner: string, connectionId: string, name: string): Promise<RestEnvironment | null> {
      const row = await db
        .prepare(
          `SELECT ${ENVIRONMENT_COLUMNS} FROM api_environments WHERE owner = ? AND connection_id = ? AND name = ?`,
        )
        .bind(owner, connectionId, name)
        .first<EnvironmentRow>();
      return row ? toEnvironment(row) : null;
    },

    /** The sealed envelope in an environment's own credential slot, or null when the slot is empty. */
    async environmentCredential(owner: string, connectionId: string, id: string): Promise<EncryptedCredential | null> {
      const row = await db
        .prepare(
          `SELECT credential_key_id, credential_iv, credential_ciphertext FROM api_environments
           WHERE owner = ? AND connection_id = ? AND id = ?`,
        )
        .bind(owner, connectionId, id)
        .first<EnvironmentCredentialRow>();
      if (!row?.credential_key_id || !row.credential_iv || !row.credential_ciphertext) return null;
      return { keyId: row.credential_key_id, iv: row.credential_iv, ciphertext: row.credential_ciphertext };
    },

    /** The call stamp of one environment (see {@link CallStamp}): one query. */
    async callStamp(owner: string, connectionId: string, id: string): Promise<CallStamp | null> {
      const row = await db
        .prepare(
          `SELECT e.updated_at, ${environmentInvokeSql('e')} AS invoke_policy, e.secret_ref,
             (SELECT c.iv FROM upstream_credentials c WHERE c.owner = e.owner AND c.connection_id = e.connection_id)
               AS connection_iv,
             (SELECT u.enabled FROM upstream_connections u WHERE u.owner = e.owner AND u.id = e.connection_id)
               AS enabled
           FROM api_environments e WHERE e.owner = ? AND e.connection_id = ? AND e.id = ?`,
        )
        .bind(owner, connectionId, id)
        .first<{
          updated_at: number;
          invoke_policy: string | null;
          secret_ref: string;
          connection_iv: string | null;
          enabled: number | null;
        }>();
      if (!row) return null;
      return {
        updatedAt: row.updated_at,
        invoke: row.invoke_policy === null ? 'inherit' : isInvoke(row.invoke_policy) ? row.invoke_policy : 'deny',
        secretRef: row.secret_ref,
        connectionIv: row.connection_iv,
        enabled: row.enabled === 1,
      };
    },

    /**
     * Replace an environment's sealed credential with the same credential sealed under the current
     * key, only while the slot still holds the sealing that was read (compare-and-set on its IV).
     * Not an edit: the environment's revision (`updated_at`) is left alone.
     */
    resealEnvironmentCredential(
      owner: string,
      connectionId: string,
      id: string,
      readIv: string,
      sealed: EncryptedCredential,
    ): SqlStatement {
      return db
        .prepare(
          `UPDATE api_environments SET credential_key_id = ?, credential_iv = ?, credential_ciphertext = ?
           WHERE owner = ? AND connection_id = ? AND id = ? AND credential_iv = ?`,
        )
        .bind(sealed.keyId, sealed.iv, sealed.ciphertext, owner, connectionId, id, readIv);
    },

    /**
     * Record (or, with null, clear) that the upstream refused a non-active environment's credential.
     * A refusal is recorded only while the environment is the revision the call was sent in, and is
     * cleared only for that revision; it is health, not an edit, so `updated_at` is left alone.
     */
    setEnvironmentAuthStatus(
      owner: string,
      connectionId: string,
      id: string,
      revision: number,
      status: 'auth_required' | null,
    ): SqlStatement {
      return db
        .prepare(
          `UPDATE api_environments SET auth_status = ?
           WHERE owner = ? AND connection_id = ? AND id = ? AND updated_at = ?`,
        )
        .bind(status, owner, connectionId, id, revision);
    },

    /**
     * Move a REST connection the upstream had rejected back to `connected` after a call in its
     * active environment succeeded with that environment's own credential: only while the
     * connection is still `auth_required` and the environment is still the active one at the
     * revision the call was sent in (a credential set since then would bump that revision).
     */
    restoreConnectedByEnvironment(owner: string, connectionId: string, id: string, revision: number): SqlStatement {
      const at = now();
      return db
        .prepare(
          `UPDATE upstream_connections SET status = 'connected', last_error = NULL, last_success_at = ?, updated_at = ?
           WHERE owner = ? AND id = ? AND status = 'auth_required' AND kind = 'rest'
             AND EXISTS (SELECT 1 FROM api_environments e WHERE e.owner = ? AND e.connection_id = ? AND e.id = ?
               AND e.active = 1 AND e.updated_at = ?)`,
        )
        .bind(at, at, owner, connectionId, owner, connectionId, id, revision);
    },

    /**
     * Fill (or, with null, empty) an environment's own credential slot and point its secret
     * reference at it. Emptying keeps the reference, so the environment sends nothing until a new
     * credential is set, never falling back to another secret.
     */
    setEnvironmentCredential(
      owner: string,
      connectionId: string,
      id: string,
      sealed: EncryptedCredential | null,
    ): SqlStatement {
      return db
        .prepare(
          `UPDATE api_environments SET credential_key_id = ?, credential_iv = ?, credential_ciphertext = ?,
             secret_ref = ?, auth_status = NULL, updated_at = ?
           WHERE owner = ? AND connection_id = ? AND id = ?`,
        )
        .bind(
          sealed?.keyId ?? null,
          sealed?.iv ?? null,
          sealed?.ciphertext ?? null,
          environmentSecretRef(id),
          now(),
          owner,
          connectionId,
          id,
        );
    },

    /**
     * Void every approval of the connection that could still be used (pending or approved and not
     * yet consumed): after a credential is replaced or removed, or an environment is removed, a
     * person's earlier decision was about a call that no longer exists.
     */
    voidApprovals(owner: string, connectionId: string): SqlStatement {
      // Workspace members' held calls of the shared collection (ADR 0039) go too: they live in a
      // workspace namespace, and connection ids are unique across owners.
      return db
        .prepare(
          `UPDATE approvals SET expires_at = ?, args_sealed = NULL, call_sealed = NULL
           WHERE (owner = ? OR (${OWNER_IN_RANGE})) AND connection_id = ?
             AND status IN ('pending', 'approved') AND expires_at > ?`,
        )
        .bind(now() - 1, owner, ...prefixRange(WORKSPACE_APPROVAL_PREFIX), connectionId, now() - 1);
    },

    /**
     * The `(connection, operation)` pairs of the owner that carry every tag in `tags`, at most the
     * per-connection operation limit times the connection limit (bounded by the owner's rows).
     */
    async operationsTagged(owner: string, tags: readonly string[]): Promise<Set<string>> {
      const clauses = tags.map(() => 'instr(tags, ?) > 0').join(' AND ');
      const { results } = await db
        .prepare(`SELECT connection_id, name FROM api_operations WHERE owner = ?${clauses ? ` AND ${clauses}` : ''}`)
        .bind(owner, ...tags.map((tag) => `,${tag},`))
        .all<{ connection_id: string; name: string }>();
      return new Set(results.map((row) => `${row.connection_id}/${row.name}`));
    },

    /**
     * Insert one environment while the owner's REST connection exists, the name is free and the
     * connection holds fewer than the limit. An active one is inserted inactive and then activated
     * (same batch) only once its row exists: the others are deactivated first, so the partial unique
     * index never sees two, and an insert that wrote nothing (a racing name or the limit) leaves the
     * active environment as it was.
     *
     * Without a credential of its own it sends the connection's, but only to a host that already
     * receives it (or as the connection's first environment). Anywhere else it starts with an empty slot
     * of its own: a key goes only to the host it was entered for (ADR 0034).
     */
    insertEnvironment(
      owner: string,
      connectionId: string,
      environment: Pick<RestEnvironment, 'id' | 'name' | 'baseUrl' | 'variables' | 'credentialQuery' | 'active'> & {
        /** The environment's own sealed credential; absent sends the connection's. */
        credential?: EncryptedCredential;
        /**
         * Point the secret reference at the environment's own slot even without a credential, so it
         * sends nothing until one is set (an imported environment whose API declares a credential).
         */
        ownSlot?: boolean;
      },
    ): SqlStatement[] {
      const at = now();
      const ownSlot = environment.credential !== undefined || environment.ownSlot === true;
      const statements: SqlStatement[] = [];
      statements.push(
        db
          .prepare(
            `INSERT INTO api_environments (id, owner, connection_id, name, base_url, variables, credential_query,
               secret_ref, active, created_at, updated_at, invoke_policy, credential_key_id, credential_iv,
               credential_ciphertext)
             SELECT ?, ?, ?, ?, ?, ?, ?,
               CASE WHEN ? = 0 AND ${CONNECTION_HOLDS_KEY}
                 AND EXISTS (SELECT 1 FROM api_environments e WHERE e.owner = ? AND e.connection_id = ?)
                 AND NOT EXISTS (SELECT 1 FROM api_environments e WHERE e.owner = ? AND e.connection_id = ?
                                   AND e.secret_ref = ? AND ${originSql('e.base_url')} = ?)
                 THEN ? ELSE ? END,
               ?, ?, ?, ?, ?, ?, ?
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
            ownSlot ? 1 : 0,
            owner,
            connectionId,
            owner,
            connectionId,
            owner,
            connectionId,
            connectionSecretRef(connectionId),
            new URL(environment.baseUrl).origin,
            environmentSecretRef(environment.id),
            ownSlot ? environmentSecretRef(environment.id) : connectionSecretRef(connectionId),
            0,
            at,
            at,
            // The call policy is an `environment` policy row now (ADR 0036); the column stays `inherit`.
            'inherit',
            environment.credential?.keyId ?? null,
            environment.credential?.iv ?? null,
            environment.credential?.ciphertext ?? null,
            owner,
            connectionId,
            owner,
            connectionId,
            API_VAULT_LIMITS.maxEnvironmentsPerConnection,
          ),
      );
      if (environment.active) statements.push(...this.activateEnvironment(owner, connectionId, environment.id));
      return statements;
    },

    /**
     * Change an environment. Moving it to another host leaves behind every key it sent (ADR 0034): its
     * own slot and the workspace members' credentials for it are emptied, and one that sent the
     * connection's credential gets an empty slot of its own. A person then enters a key for the new host.
     */
    updateEnvironment(
      owner: string,
      connectionId: string,
      id: string,
      patch: Partial<Pick<RestEnvironment, 'baseUrl' | 'variables' | 'credentialQuery'>>,
    ): SqlStatement[] {
      const statements: SqlStatement[] = [];
      if (patch.baseUrl !== undefined) {
        // Before the base URL below, which they compare with the stored one.
        const moved = `owner = ? AND connection_id = ? AND id = ? AND ${originSql('base_url')} != ?`;
        const movedParams = [owner, connectionId, id, new URL(patch.baseUrl).origin];
        statements.push(
          db
            .prepare(
              `DELETE FROM api_share_credentials
               WHERE environment_id = ? AND EXISTS (SELECT 1 FROM api_environments WHERE ${moved})`,
            )
            .bind(id, ...movedParams),
          db
            .prepare(
              `UPDATE api_environments SET credential_key_id = NULL, credential_iv = NULL, credential_ciphertext = NULL,
                 auth_status = NULL, secret_ref = CASE WHEN ${CONNECTION_HOLDS_KEY} THEN ? ELSE secret_ref END
               WHERE ${moved}`,
            )
            .bind(owner, connectionId, environmentSecretRef(id), ...movedParams),
        );
      }
      const columns: [string, SqlValue][] = [];
      if (patch.baseUrl !== undefined) columns.push(['base_url', patch.baseUrl]);
      if (patch.variables !== undefined) columns.push(['variables', JSON.stringify(patch.variables)]);
      if (patch.credentialQuery !== undefined) columns.push(['credential_query', patch.credentialQuery]);
      columns.push(['updated_at', now()]);
      statements.push(
        db
          .prepare(
            `UPDATE api_environments SET ${columns.map(([column]) => `${column} = ?`).join(', ')}
             WHERE owner = ? AND connection_id = ? AND id = ?`,
          )
          .bind(...columns.map(([, value]) => value), owner, connectionId, id),
      );
      return statements;
    },

    /**
     * Before the connection gets its first credential: every other environment at another host than the
     * active one stops naming the connection's, so the new key goes only to the active host.
     */
    keepKeyWithActiveHost(owner: string, connectionId: string): SqlStatement {
      return db
        .prepare(
          `UPDATE api_environments SET secret_ref = 'environment:' || id, updated_at = ?
           WHERE owner = ? AND connection_id = ? AND active = 0 AND secret_ref = ? AND NOT (${CONNECTION_HOLDS_KEY})
             AND ${originSql('base_url')} != (SELECT ${originSql('a.base_url')} FROM api_environments a
               WHERE a.owner = api_environments.owner AND a.connection_id = api_environments.connection_id
                 AND a.active = 1)`,
        )
        .bind(now(), owner, connectionId, connectionSecretRef(connectionId), owner, connectionId);
    },

    /**
     * What an environment write decides its approval forgets on (ADR 0034), read before it decides:
     * the environment (`{ id }`, or the one that is `'active'`), whether it is active, which secret it
     * sends and the sealing of that secret (its own slot's or the connection's credential). Empty
     * when there is no such environment. {@link expectEnvironmentState} pins it in the write's batch.
     */
    async environmentState(owner: string, connectionId: string, which: EnvironmentWhich): Promise<string> {
      const row = await db
        .prepare(`SELECT (${environmentStateSql(which)}) AS state`)
        .bind(...environmentStateParams(owner, connectionId, which))
        .first<{ state: string | null }>();
      return row?.state ?? '';
    },

    /**
     * A statement that fails its whole batch unless {@link environmentState} still reads `state`, so
     * a write never commits on a decision a concurrent change made stale. As in the version check,
     * `json()` of a text that is not JSON raises, which rolls the batch back.
     */
    expectEnvironmentState(owner: string, connectionId: string, which: EnvironmentWhich, state: string): SqlStatement {
      return db
        .prepare(
          `SELECT json(CASE WHEN COALESCE((${environmentStateSql(which)}), '') = ? THEN '0' ELSE 'environment_changed' END) AS fresh`,
        )
        .bind(...environmentStateParams(owner, connectionId, which), state);
    },

    /** A statement that fails its whole batch unless the environment exists and is (or is not) active. */
    expectEnvironmentActive(owner: string, connectionId: string, id: string, active: boolean): SqlStatement {
      return db
        .prepare(
          `SELECT json(CASE WHEN EXISTS (SELECT 1 FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ?
             AND active = ?) THEN '0' ELSE 'environment_changed' END) AS fresh`,
        )
        .bind(owner, connectionId, id, active ? 1 : 0);
    },

    /**
     * Activate one environment: deactivate the others first, in the same batch, and only while it
     * exists, so activating a row that is gone never leaves the connection without an active one.
     */
    activateEnvironment(owner: string, connectionId: string, id: string): SqlStatement[] {
      return [
        db
          .prepare(
            `UPDATE api_environments SET active = 0 WHERE owner = ? AND connection_id = ? AND active = 1 AND id <> ?
               AND EXISTS (SELECT 1 FROM api_environments WHERE owner = ? AND connection_id = ? AND id = ?)`,
          )
          .bind(owner, connectionId, id, owner, connectionId, id),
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
        db
          .prepare('DELETE FROM api_collection_versions WHERE owner = ? AND connection_id = ?')
          .bind(owner, connectionId),
      ];
    },
  };
}

export type ApiVaultStore = ReturnType<typeof createApiVaultStore>;
