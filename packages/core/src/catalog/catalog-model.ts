import type { CatalogToolRow } from '../policy/evaluate.js';

/** Catalog row lifecycle. Only `active` tools can be invoked; see `evaluatePolicy`. */
export type CatalogState = 'active' | 'quarantined' | 'stale';

/** A tool definition as an upstream lists it (structurally the MCP `Tool`). Untrusted content. */
export interface UpstreamToolDefinition {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: object;
  outputSchema?: object | undefined;
  annotations?: object | undefined;
}

/** One cached upstream tool of one owner's connection. */
export interface CatalogTool {
  connectionId: string;
  owner: string;
  name: string;
  /** Starts at 1 and increments whenever the fingerprint changes. */
  revision: number;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  annotations: Record<string, unknown> | null;
  fingerprint: string;
  /** The fingerprint a manager (or the first discovery) approved; null until approved. */
  approvedFingerprint: string | null;
  risk: string;
  state: string;
  enabled: boolean;
  pinned: boolean;
  /** When a refresh last saw the tool upstream (Unix ms). */
  discoveredAt: number;
}

export interface CatalogRow {
  connection_id: string;
  owner: string;
  name: string;
  revision: number;
  title: string | null;
  description: string | null;
  input_schema: string;
  output_schema: string | null;
  annotations: string | null;
  fingerprint: string;
  approved_fingerprint: string | null;
  risk: string;
  state: string;
  enabled: number;
  pinned: number;
  discovered_at: number;
}

/** Upstream tool names the catalog accepts (MCP tool naming guidance). Others are skipped. */
export const TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/;

function parseObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function toCatalogTool(row: CatalogRow): CatalogTool {
  return {
    connectionId: row.connection_id,
    owner: row.owner,
    name: row.name,
    revision: row.revision,
    title: row.title,
    description: row.description,
    inputSchema: parseObject(row.input_schema) ?? {},
    outputSchema: parseObject(row.output_schema),
    annotations: parseObject(row.annotations),
    fingerprint: row.fingerprint,
    approvedFingerprint: row.approved_fingerprint,
    risk: row.risk,
    state: row.state,
    enabled: row.enabled === 1,
    pinned: row.pinned === 1,
    discoveredAt: row.discovered_at,
  };
}

/** The columns `evaluatePolicy` reads, from a catalog tool. */
export function policyRow(tool: CatalogTool): CatalogToolRow {
  return {
    connection_id: tool.connectionId,
    owner: tool.owner,
    name: tool.name,
    fingerprint: tool.fingerprint,
    approved_fingerprint: tool.approvedFingerprint,
    annotations: tool.annotations ? JSON.stringify(tool.annotations) : null,
    risk: tool.risk,
    state: tool.state,
    enabled: tool.enabled ? 1 : 0,
    discovered_at: tool.discoveredAt,
  };
}

/** Display title: the tool's own title, else the annotations title. */
export function toolTitle(tool: UpstreamToolDefinition): string | null {
  if (typeof tool.title === 'string') return tool.title;
  const title = (tool.annotations as { title?: unknown } | undefined)?.title;
  return typeof title === 'string' ? title : null;
}
