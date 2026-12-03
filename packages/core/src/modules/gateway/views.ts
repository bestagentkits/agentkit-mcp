import { type CatalogTool, policyRow } from '../../catalog/index.js';
import type { Approval } from '../../policy/approvals.js';
import { decide, type PolicyRule } from '../../policy/evaluate.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';

const MAX_DESCRIPTION = 500;

/** A connection as shown to its owner: no credential material, only the auth type. */
export function connectionView(connection: UpstreamConnection) {
  return {
    id: connection.id,
    name: connection.name,
    url: connection.url,
    authType: connection.authType,
    status: connection.status,
    enabled: connection.enabled,
    negotiatedVersion: connection.negotiatedVersion,
    serverInfo: connection.serverInfo,
    lastError: connection.lastError,
    lastRefreshedAt: connection.lastRefreshedAt,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

/** Compact listing entry; descriptions are untrusted upstream text and truncated. */
export function toolSummary(tool: CatalogTool, server: string) {
  const description = tool.description ?? '';
  return {
    server,
    tool: tool.name,
    title: tool.title,
    description: description.length > MAX_DESCRIPTION ? `${description.slice(0, MAX_DESCRIPTION)}...` : description,
    risk: tool.risk,
    state: tool.state,
  };
}

/** Full management view of a catalog row. */
export function toolDetail(tool: CatalogTool) {
  return {
    connectionId: tool.connectionId,
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    fingerprint: tool.fingerprint,
    approvedFingerprint: tool.approvedFingerprint,
    revision: tool.revision,
    risk: tool.risk,
    state: tool.state,
    enabled: tool.enabled,
    discoveredAt: tool.discoveredAt,
  };
}

export function approvalView(approval: Approval) {
  return {
    id: approval.id,
    status: approval.status,
    connectionId: approval.connectionId,
    toolName: approval.toolName,
    fingerprint: approval.fingerprint,
    argsDigest: approval.argsDigest,
    requesterClientId: approval.requesterClientId,
    decidedByClientId: approval.decidedByClientId,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
    decidedAt: approval.decidedAt,
    consumedAt: approval.consumedAt,
  };
}

/**
 * A predicate telling whether the owner's `discover` policies let a tool be seen. Rules are loaded
 * once, so search and listing filter before ranking without one query per tool.
 */
export async function discoverFilter(db: SqlDatabase, owner: string): Promise<(tool: CatalogTool) => boolean> {
  const { results } = await db
    .prepare("SELECT id, level, target, action, effect FROM policies WHERE owner = ? AND action = 'discover'")
    .bind(owner)
    .all<PolicyRule>();
  return (tool) => decide({ subject: owner, action: 'discover', tool: policyRow(tool) }, results).effect === 'allow';
}
