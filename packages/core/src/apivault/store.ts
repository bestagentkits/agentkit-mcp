import { forgetToolApprovalsStatement } from '../catalog/catalog-store.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import type { EncryptedCredential } from '../upstream/credential-vault.js';
import { originOf } from './key-host.js';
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
  credential_origin: string | null;
  connection_auth: string | null;
  connection_origins: string | null;
}

/** The sealed credential columns of an environment's own secret slot. */
interface EnvironmentCredentialRow {
  credential_key_id: string | null;
  credential_iv: string | null;
  credential_ciphertext: string | null;
  credential_origin: string | null;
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
  created_at, updated_at, ${environmentInvokeSql('api_environments')} AS invoke_policy, credential_key_id, auth_status,
  credential_origin,
  (SELECT u.auth_type FROM upstream_connections u
    WHERE u.owner = api_environments.owner AND u.id = api_environments.connection_id) AS connection_auth,
  (SELECT u.origins FROM upstream_credentials u
    WHERE u.owner = api_environments.owner AND u.connection_id = api_environments.connection_id) AS connection_origins`;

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
  /** The gateway's own console client, when it has one: a person's hands, never an agent's. */
  consoleClientId?: string;
}

/**
 * The assignments that record `editor` on an operation. An approval covers every change since the
 * last one, so the editors before it stay recorded until then. The exception is the console of the same
 * person: next to a change of another of their clients it is left out, whichever came first, so the person
 * can always review that change there, and the other client never its own.
 */
function editedBy(editor: Editor): { set: string; params: (string | null)[] } {
  const me = [editor.subject, editor.clientId];
  const console = editor.consoleClientId ?? null;
  // Whether another client of this person has an unreviewed change, and this edit is the console's.
  const reviewing = `(? = ? AND unreviewed_editors IS NOT NULL AND (
      (COALESCE(edited_by_subject, owner) = ? AND edited_by_client <> ?)
      OR EXISTS (SELECT 1 FROM json_each(unreviewed_editors)
                 WHERE json_extract(value, '$[0]') = ? AND json_extract(value, '$[1]') <> ?)))`;
  const reviewingParams = [editor.clientId, console, ...me, ...me];
  return {
    set: `edited_by_subject = CASE WHEN ${reviewing} THEN edited_by_subject ELSE ? END,
          edited_by_client = CASE WHEN ${reviewing} THEN edited_by_client ELSE ? END,
          unreviewed_editors = CASE WHEN ${reviewing} THEN unreviewed_editors ELSE (
            SELECT json_group_array(entry) FROM (
              SELECT value AS entry FROM json_each(COALESCE(unreviewed_editors, '[]'))
              UNION SELECT json_array(COALESCE(edited_by_subject, owner), edited_by_client)
                WHERE unreviewed_editors IS NOT NULL AND edited_by_client IS NOT NULL)
            WHERE entry NOT IN (json_array(?, ?), json_array(?, ?))) END`,
    params: [
      ...reviewingParams,
      editor.subject,
      ...reviewingParams,
      editor.clientId,
      ...reviewingParams,
      ...me,
      editor.subject,
      console,
    ],
  };
}

/** Tags as stored for search: `,a,b,` so one `instr` finds a whole tag. */
export function storedTags(tags: readonly string[]): string {
  return tags.length === 0 ? '' : `,${tags.join(',')},`;
}

const isInvoke = (value: unknown): value is EnvironmentMode =>
  typeof value === 'string' && (value === 'allow' || (ENVIRONMENT_INVOKE as readonly string[]).includes(value));

/** The hosts of the key the environment names, when that key is bound to a host ({@link RestEnvironment.keyOrigins}). */
function keyOriginsOf(row: EnvironmentRow): Pick<RestEnvironment, 'keyOrigins'> {
  if (row.secret_ref === environmentSecretRef(row.id)) {
    return row.credential_key_id ? { keyOrigins: row.credential_origin } : {};
  }
  if (row.secret_ref !== connectionSecretRef(row.connection_id)) return {};
  return boundOrigins(row.connection_auth, row.connection_origins);
}

/** A connection without a credential sends none, and an OAuth grant names its own host (ADR 0044). */
function boundOrigins(authType: string | null, origins: string | null): Pick<RestEnvironment, 'keyOrigins'> {
  return authType === 'none' || authType === 'oauth' ? {} : { keyOrigins: origins };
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
    hasCredential: row.credential_key_id !== null && row.credential_key_id !== undefined,
    ...keyOriginsOf(row),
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
               edited_by_subject, edited_by_client, unreviewed_editors)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]'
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
      const edited = editedBy(editor);
      return db
        .prepare(
          `UPDATE api_operations SET definition = ?, tags = ?, updated_at = ?, ${edited.set}
           WHERE owner = ? AND connection_id = ? AND name = ?`,
        )
        .bind(
          storedOperation(operation),
          storedTags(operation.tags),
          now(),
          ...edited.params,
          owner,
          connectionId,
          operation.name,
        );
    },

    /**
     * Record `editor` as an editor of every operation of the connection: a change of its
     * environments or credential changes what each of them sends, and so what an approval approves.
     */
    markEdited(owner: string, connectionId: string, editor: Editor): SqlStatement {
      const edited = editedBy(editor);
      return db
        .prepare(`UPDATE api_operations SET ${edited.set} WHERE owner = ? AND connection_id = ?`)
        .bind(...edited.params, owner, connectionId);
    },

    /**
     * Whether `subject` (through `clientId`, or through any client without one) made a change of what the
     * operation sends that no approval covers yet, or the last one.
     */
    async isEditedBy(
      owner: string,
      connectionId: string,
      name: string,
      subject: string,
      clientId?: string,
    ): Promise<boolean> {
      const guard = this.notEditedBy(owner, connectionId, name, subject, clientId);
      const row = await db
        .prepare(`SELECT ${guard.sql} AS free`)
        .bind(...guard.params)
        .first<{ free: number }>();
      return row?.free === 0;
    },

    /**
     * The guard an approval of the operation commits under (evaluated in the approval's own batch, so an
     * edit racing it cannot slip past): neither its last edit nor an unreviewed one was made by the same
     * subject through `clientId`. Another person's edit through a client of the same id (a workspace editor in
     * the console, ADR 0039) is not the approver's own; a row from before subjects were recorded
     * compares the client only. Without `clientId`, for a workspace approver (ADR 0039), through any client.
     */
    notEditedBy(owner: string, connectionId: string, name: string, subject: string, clientId?: string) {
      const client = clientId ?? null;
      return {
        sql: `NOT EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ? AND (
                ((? IS NULL OR edited_by_client = ?) AND (edited_by_subject = ? OR (edited_by_subject IS NULL AND ? IS NOT NULL)))
                OR EXISTS (SELECT 1 FROM json_each(COALESCE(unreviewed_editors, '[]'))
                           WHERE json_extract(value, '$[0]') = ? AND (? IS NULL OR json_extract(value, '$[1]') = ?))))`,
        params: [owner, connectionId, name, client, client, subject, client, subject, client, client],
      };
    },

    /**
     * Forget the earlier editors of an operation its approval covered; for the approval's own batch, where
     * it applies only once the catalog holds that approval.
     */
    editsReviewed(owner: string, connectionId: string, name: string, fingerprint: string): SqlStatement {
      return db
        .prepare(
          `UPDATE api_operations SET unreviewed_editors = NULL WHERE owner = ? AND connection_id = ? AND name = ?
             AND EXISTS (SELECT 1 FROM catalog_tools t WHERE t.owner = api_operations.owner
                           AND t.connection_id = api_operations.connection_id AND t.name = api_operations.name
                           AND t.fingerprint = ? AND t.approved_fingerprint = t.fingerprint)`,
        )
        .bind(owner, connectionId, name, fingerprint);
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

    /** The hosts of the connection's own credential, as an environment that sends it would read them. */
    async connectionKeyOrigins(owner: string, connectionId: string): Promise<Pick<RestEnvironment, 'keyOrigins'>> {
      const row = await db
        .prepare(
          `SELECT u.auth_type, c.origins FROM upstream_connections u
           LEFT JOIN upstream_credentials c ON c.owner = u.owner AND c.connection_id = u.id
           WHERE u.owner = ? AND u.id = ?`,
        )
        .bind(owner, connectionId)
        .first<{ auth_type: string; origins: string | null }>();
      return row ? boundOrigins(row.auth_type, row.origins) : {};
    },

    /**
     * The sealed envelope in an environment's own credential slot with the host it was entered for, or
     * null when the slot is empty.
     */
    async environmentCredential(
      owner: string,
      connectionId: string,
      id: string,
    ): Promise<{ sealed: EncryptedCredential; origin: string | null } | null> {
      const row = await db
        .prepare(
          `SELECT credential_key_id, credential_iv, credential_ciphertext, credential_origin FROM api_environments
           WHERE owner = ? AND connection_id = ? AND id = ?`,
        )
        .bind(owner, connectionId, id)
        .first<EnvironmentCredentialRow>();
      if (!row?.credential_key_id || !row.credential_iv || !row.credential_ciphertext) return null;
      return {
        sealed: { keyId: row.credential_key_id, iv: row.credential_iv, ciphertext: row.credential_ciphertext },
        origin: row.credential_origin,
      };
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
     * credential is set, never falling back to another secret. `baseUrl` is the one the credential was
     * entered for, as the caller read it: its host is the only one it is sent to (ADR 0034).
     */
    setEnvironmentCredential(
      owner: string,
      connectionId: string,
      id: string,
      entered: { sealed: EncryptedCredential; baseUrl: string } | null,
    ): SqlStatement {
      return db
        .prepare(
          `UPDATE api_environments SET credential_key_id = ?, credential_iv = ?, credential_ciphertext = ?,
             credential_origin = ?, secret_ref = ?, auth_status = NULL, updated_at = ?
           WHERE owner = ? AND connection_id = ? AND id = ?`,
        )
        .bind(
          entered?.sealed.keyId ?? null,
          entered?.sealed.iv ?? null,
          entered?.sealed.ciphertext ?? null,
          entered ? originOf(entered.baseUrl) : null,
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
      const statements: SqlStatement[] = [];
      statements.push(
        db
          .prepare(
            `INSERT INTO api_environments (id, owner, connection_id, name, base_url, variables, credential_query,
               secret_ref, active, created_at, updated_at, invoke_policy, credential_key_id, credential_iv,
               credential_ciphertext, credential_origin)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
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
            environment.credential || environment.ownSlot
              ? environmentSecretRef(environment.id)
              : connectionSecretRef(connectionId),
            0,
            at,
            at,
            // The call policy is an `environment` policy row now (ADR 0036); the column stays `inherit`.
            'inherit',
            environment.credential?.keyId ?? null,
            environment.credential?.iv ?? null,
            environment.credential?.ciphertext ?? null,
            environment.credential ? originOf(environment.baseUrl) : null,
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
