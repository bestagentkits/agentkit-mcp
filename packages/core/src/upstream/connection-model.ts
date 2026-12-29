import type { SqlValue } from '../store/sql.js';
import type { UpstreamCredential } from './credential.js';

/** Connection types, validation and row mapping shared by the connection store. */
export type ConnectionStatus = 'pending' | 'connected' | 'auth_required' | 'error';

/**
 * How a connection's catalog is built and its calls are sent: `mcp` (the default, every connection
 * before ADR 0033) lists tools from an upstream MCP server; `rest` builds them from stored REST
 * operations and sends one HTTP request per call (`API_VAULT_ENABLED`). Database runners use a restricted MCP transport.
 * Unknown stored kinds are rejected.
 */
export type ConnectionKind = 'mcp' | 'rest' | 'database';

export interface UpstreamConnection {
  id: string;
  owner: string;
  name: string;
  /** MCP, REST or a registered database runner; see {@link ConnectionKind}. */
  kind: ConnectionKind;
  /**
   * Stored URL, with credential-like query values redacted. For a `rest` connection, the base URL
   * of its active environment, for display only: calls always use the environment row itself.
   */
  url: string;
  authType: UpstreamCredential['type'];
  status: ConnectionStatus;
  enabled: boolean;
  /**
   * The owner vouches for this upstream's tool annotations, so a tool it marks `readOnlyHint` may
   * fill a hybrid listing. Never changes policy, approvals or drift quarantine.
   */
  trustAnnotations: boolean;
  /**
   * The owner lets resources, resource templates and prompts this upstream lists for the first time
   * be served without approving each one. Off by default: a new item waits for approval. Turning it
   * on approves the items already waiting for their first approval. A changed item is quarantined
   * either way.
   */
  autoApproveContent: boolean;
  /**
   * The owner opts this upstream into MCP Apps view federation (ADR 0026). Off by default. It takes
   * effect only while the operator turned on `MCP_APPS_FEDERATION_ENABLED`: the catalog then keeps
   * the tools' view links, which changes the fingerprint (and so needs a re-approval) of each tool
   * that links a view or is model-only. Turning it off withdraws every link at once.
   */
  appsFederation: boolean;
  negotiatedVersion: string | null;
  serverInfo: Record<string, unknown> | null;
  lastError: string | null;
  lastRefreshedAt: number | null;
  /** When an upstream operation last succeeded (Unix ms). */
  lastSuccessAt: number | null;
  /** Machine-readable code of the most recent failure, kept after a later success for diagnosis. */
  lastErrorCode: string | null;
  lastErrorAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewConnection {
  name: string;
  url: string;
  credential: UpstreamCredential;
  /** Defaults to `mcp`. */
  kind?: ConnectionKind;
}

/**
 * A partial update. Health timestamps are maintained by the store: moving to `connected` records a
 * success, moving to `error` or `auth_required` records a failure with `lastErrorCode` (or, when the
 * caller gives none, the status itself as the code). A `lastErrorCode` without a status records a
 * failure that leaves the status alone, such as an abandoned re-authorization.
 */
export interface ConnectionUpdate {
  status?: ConnectionStatus;
  enabled?: boolean;
  trustAnnotations?: boolean;
  autoApproveContent?: boolean;
  appsFederation?: boolean;
  lastError?: string | null;
  lastErrorCode?: string;
  negotiatedVersion?: string | null;
  serverInfo?: Record<string, unknown> | null;
  lastRefreshedAt?: number | null;
  /**
   * `obtainedAt` of the OAuth grant whose access token the upstream rejected. Only that grant is
   * renewed on the connection's next use; a grant renewed since is used as is.
   */
  rejectedGrantAt?: number;
}

export type ConnectionStoreErrorCode =
  | 'invalid_name'
  | 'invalid_url'
  | 'invalid_update'
  | 'name_taken'
  | 'limit_reached'
  | 'not_found';

export class ConnectionStoreError extends Error {
  override name = 'ConnectionStoreError';
  constructor(
    readonly code: ConnectionStoreErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const CONNECTION_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const STATUSES: readonly ConnectionStatus[] = ['pending', 'connected', 'auth_required', 'error'];
const MAX_LAST_ERROR = 500;
const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_SERVER_INFO_BYTES = 16_384;

export interface ConnectionRow {
  [column: string]: SqlValue;
}

export function toConnection(row: ConnectionRow): UpstreamConnection {
  if (row.kind != null && row.kind !== 'mcp' && row.kind !== 'rest' && row.kind !== 'database') {
    throw new ConnectionStoreError('invalid_update', 'Unknown connection kind');
  }
  let serverInfo: Record<string, unknown> | null = null;
  if (typeof row.server_info === 'string') {
    try {
      const parsed: unknown = JSON.parse(row.server_info);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        serverInfo = parsed as Record<string, unknown>;
    } catch {
      // A corrupt cache column is shown as unknown; the next test or refresh rewrites it.
    }
  }
  return {
    id: String(row.id),
    owner: String(row.owner),
    name: String(row.name),
    // A row read before the column was migrated is an MCP connection; any other stored value fails closed.
    kind: row.kind ?? 'mcp',
    url: String(row.url),
    authType: row.auth_type as UpstreamCredential['type'],
    status: row.status as ConnectionStatus,
    enabled: row.enabled === 1,
    trustAnnotations: row.trust_annotations === 1,
    autoApproveContent: row.auto_approve_content === 1,
    appsFederation: row.apps_federation === 1,
    negotiatedVersion: (row.negotiated_version as string | null) ?? null,
    serverInfo,
    lastError: (row.last_error as string | null) ?? null,
    lastRefreshedAt: (row.last_refreshed_at as number | null) ?? null,
    lastSuccessAt: (row.last_success_at as number | null) ?? null,
    lastErrorCode: (row.last_error_code as string | null) ?? null,
    lastErrorAt: (row.last_error_at as number | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function requireOwner(owner: string): void {
  if (typeof owner !== 'string' || owner.length === 0) throw new Error('owner is required');
}

export function updateColumns(patch: ConnectionUpdate, at: number): [string, SqlValue][] {
  const columns: [string, SqlValue][] = [];
  if (patch.lastErrorCode !== undefined && !ERROR_CODE.test(patch.lastErrorCode)) {
    throw new ConnectionStoreError('invalid_update', 'invalid error code');
  }
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status)) throw new ConnectionStoreError('invalid_update', 'unknown status');
    columns.push(['status', patch.status]);
    if (patch.status === 'connected') columns.push(['last_success_at', at]);
    if (patch.status === 'error' || patch.status === 'auth_required') {
      columns.push(['last_error_at', at], ['last_error_code', patch.lastErrorCode ?? patch.status]);
    }
  } else if (patch.lastErrorCode !== undefined) {
    columns.push(['last_error_code', patch.lastErrorCode], ['last_error_at', at]);
  }
  if (patch.enabled !== undefined) columns.push(['enabled', patch.enabled ? 1 : 0]);
  if (patch.trustAnnotations !== undefined) columns.push(['trust_annotations', patch.trustAnnotations ? 1 : 0]);
  if (patch.autoApproveContent !== undefined) {
    columns.push(['auto_approve_content', patch.autoApproveContent ? 1 : 0]);
  }
  if (patch.appsFederation !== undefined) columns.push(['apps_federation', patch.appsFederation ? 1 : 0]);
  if (patch.lastError !== undefined) columns.push(['last_error', patch.lastError?.slice(0, MAX_LAST_ERROR) ?? null]);
  if (patch.negotiatedVersion !== undefined) columns.push(['negotiated_version', patch.negotiatedVersion]);
  if (patch.lastRefreshedAt !== undefined) columns.push(['last_refreshed_at', patch.lastRefreshedAt]);
  if (patch.rejectedGrantAt !== undefined) {
    if (!Number.isSafeInteger(patch.rejectedGrantAt)) throw new ConnectionStoreError('invalid_update', 'invalid time');
    columns.push(['rejected_grant_at', patch.rejectedGrantAt]);
  }
  if (patch.serverInfo !== undefined) {
    const json = patch.serverInfo === null ? null : JSON.stringify(patch.serverInfo);
    if (json && new TextEncoder().encode(json).length > MAX_SERVER_INFO_BYTES) {
      throw new ConnectionStoreError('invalid_update', `server info exceeds ${MAX_SERVER_INFO_BYTES} bytes`);
    }
    columns.push(['server_info', json]);
  }
  return columns;
}
