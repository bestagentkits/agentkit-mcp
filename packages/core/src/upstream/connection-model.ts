import type { SqlValue } from '../store/sql.js';
import type { UpstreamCredential } from './credential.js';

/** Connection types, validation and row mapping shared by the connection store. */
export type ConnectionStatus = 'pending' | 'connected' | 'auth_required' | 'error';

export interface UpstreamConnection {
  id: string;
  owner: string;
  name: string;
  /** Stored URL, with credential-like query values redacted. */
  url: string;
  authType: UpstreamCredential['type'];
  status: ConnectionStatus;
  enabled: boolean;
  negotiatedVersion: string | null;
  serverInfo: Record<string, unknown> | null;
  lastError: string | null;
  lastRefreshedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewConnection {
  name: string;
  url: string;
  credential: UpstreamCredential;
}

export interface ConnectionUpdate {
  status?: ConnectionStatus;
  enabled?: boolean;
  lastError?: string | null;
  negotiatedVersion?: string | null;
  serverInfo?: Record<string, unknown> | null;
  lastRefreshedAt?: number | null;
}

export type ConnectionStoreErrorCode = 'invalid_name' | 'invalid_url' | 'invalid_update' | 'name_taken' | 'not_found';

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
const MAX_SERVER_INFO_BYTES = 16_384;

export interface ConnectionRow {
  [column: string]: SqlValue;
}

export function toConnection(row: ConnectionRow): UpstreamConnection {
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
    url: String(row.url),
    authType: row.auth_type as UpstreamCredential['type'],
    status: row.status as ConnectionStatus,
    enabled: row.enabled === 1,
    negotiatedVersion: (row.negotiated_version as string | null) ?? null,
    serverInfo,
    lastError: (row.last_error as string | null) ?? null,
    lastRefreshedAt: (row.last_refreshed_at as number | null) ?? null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function requireOwner(owner: string): void {
  if (typeof owner !== 'string' || owner.length === 0) throw new Error('owner is required');
}

export function updateColumns(patch: ConnectionUpdate): [string, SqlValue][] {
  const columns: [string, SqlValue][] = [];
  if (patch.status !== undefined) {
    if (!STATUSES.includes(patch.status)) throw new ConnectionStoreError('invalid_update', 'unknown status');
    columns.push(['status', patch.status]);
  }
  if (patch.enabled !== undefined) columns.push(['enabled', patch.enabled ? 1 : 0]);
  if (patch.lastError !== undefined) columns.push(['last_error', patch.lastError?.slice(0, MAX_LAST_ERROR) ?? null]);
  if (patch.negotiatedVersion !== undefined) columns.push(['negotiated_version', patch.negotiatedVersion]);
  if (patch.lastRefreshedAt !== undefined) columns.push(['last_refreshed_at', patch.lastRefreshedAt]);
  if (patch.serverInfo !== undefined) {
    const json = patch.serverInfo === null ? null : JSON.stringify(patch.serverInfo);
    if (json && new TextEncoder().encode(json).length > MAX_SERVER_INFO_BYTES) {
      throw new ConnectionStoreError('invalid_update', `server info exceeds ${MAX_SERVER_INFO_BYTES} bytes`);
    }
    columns.push(['server_info', json]);
  }
  return columns;
}
