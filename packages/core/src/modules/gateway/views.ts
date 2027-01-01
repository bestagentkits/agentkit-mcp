import type { PendingUpdate } from '../../catalog/catalog-model.js';
import {
  type CatalogSummary,
  type CatalogTool,
  capText,
  MAX_DESCRIPTION_CHARS,
  MAX_TITLE_CHARS,
  policyRow,
} from '../../catalog/index.js';
import type { Approval } from '../../policy/approvals.js';
import { decide, type PolicyRule } from '../../policy/evaluate.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { scrubUpstreamText } from '../../upstream/upstream-error.js';

/** Listing entries show a shorter description than the full view. */
const MAX_SUMMARY_DESCRIPTION = 500;

/** A connection as shown to its owner: no credential material, only the auth type. */
export function connectionView(connection: UpstreamConnection) {
  return {
    id: connection.id,
    name: connection.name,
    // Only a REST connection (ADR 0033) names its kind, so an MCP connection's view is unchanged.
    ...(connection.kind !== 'mcp' ? { kind: connection.kind } : {}),
    url: connection.url,
    authType: connection.authType,
    status: connection.status,
    enabled: connection.enabled,
    trustAnnotations: connection.trustAnnotations,
    autoApproveContent: connection.autoApproveContent,
    appsFederation: connection.appsFederation,
    negotiatedVersion: connection.negotiatedVersion,
    serverInfo: connection.serverInfo,
    lastError: connection.lastError,
    lastRefreshedAt: connection.lastRefreshedAt,
    createdAt: connection.createdAt,
    updatedAt: connection.updatedAt,
  };
}

/**
 * Model-visible title and description of a catalog row, capped again on the way out so a row
 * stored before the ingest caps never reaches a model in full.
 */
export function visibleText(tool: CatalogTool) {
  return {
    title: capText(tool.title, MAX_TITLE_CHARS),
    description: capText(tool.description, MAX_DESCRIPTION_CHARS),
  };
}

/** Compact listing entry; titles and descriptions are untrusted upstream text and truncated. */
export function toolSummary(tool: CatalogSummary, server: string) {
  return {
    server,
    tool: tool.name,
    title: capText(tool.title, MAX_TITLE_CHARS),
    description: capText(tool.description ?? '', MAX_SUMMARY_DESCRIPTION),
    risk: tool.risk,
    state: tool.state,
  };
}

/** Longest compact input schema (JSON characters) one search hit carries. */
export const MAX_COMPACT_SCHEMA_CHARS = 2000;
const MAX_SCHEMA_DESCRIPTION = 120;
const MAX_SCHEMA_DEPTH = 8;
/** What a caller needs to form a call; validation keywords, titles and examples are left out. */
const PLAIN_KEYWORDS = ['type', 'format', 'enum', 'const', 'required', '$ref'];
const ONE_SCHEMA = ['items', 'additionalProperties'];
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions'];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

class TooDeep extends Error {}

function reduceSchema(node: unknown, descriptions: boolean, depth: number): unknown {
  if (!isObject(node)) return node;
  if (depth > MAX_SCHEMA_DEPTH) throw new TooDeep();
  const next = (child: unknown) => reduceSchema(child, descriptions, depth + 1);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (PLAIN_KEYWORDS.includes(key)) out[key] = value;
    else if (ONE_SCHEMA.includes(key)) out[key] = Array.isArray(value) ? value.map(next) : next(value);
    else if (SCHEMA_LISTS.includes(key) && Array.isArray(value)) out[key] = value.map(next);
    else if (SCHEMA_MAPS.includes(key) && isObject(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, next(child)]));
    } else if (key === 'default' && (value === null || typeof value !== 'object')) out[key] = value;
    else if (key === 'description' && descriptions && typeof value === 'string') {
      out[key] = capText(scrubUpstreamText(value, []), MAX_SCHEMA_DESCRIPTION);
    }
  }
  return out;
}

/**
 * An upstream input schema small enough to travel with a search hit: property names, types, allowed
 * values and capped, scrubbed descriptions. Undefined when it does not fit even without
 * descriptions, so a caller never sees half of one: it then asks `mcp_get_tool`.
 */
export function compactSearchSchema(schema: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const descriptions of [true, false]) {
    try {
      const out = reduceSchema(schema, descriptions, 0) as Record<string, unknown>;
      if (JSON.stringify(out).length <= MAX_COMPACT_SCHEMA_CHARS) return out;
    } catch (error) {
      if (!(error instanceof TooDeep)) throw error;
      return undefined;
    }
  }
  return undefined;
}

/** The newer definition a tool waits with, for the person who reviews it; never for an agent. */
function pendingUpdateView(update: PendingUpdate | null): PendingUpdate | null {
  if (!update) return null;
  const { fingerprint, title, description, inputSchema, outputSchema, annotations, risk, seenAt } = update;
  return { fingerprint, title, description, inputSchema, outputSchema, annotations, risk, seenAt };
}

/** Full management view of a catalog row. */
export function toolDetail(tool: CatalogTool) {
  return {
    connectionId: tool.connectionId,
    name: tool.name,
    ...visibleText(tool),
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    view: tool.view,
    viewLinkChanged: tool.viewLinkChanged,
    pendingUpdate: pendingUpdateView(tool.pendingUpdate),
    changeReasons: tool.changeReasons,
    fingerprint: tool.fingerprint,
    approvedFingerprint: tool.approvedFingerprint,
    hold: tool.hold,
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
    runsWhenApproved: approval.runsWhenApproved,
    continuation: approval.continuation,
    workflowStep: approval.workflowStep,
  };
}

/**
 * A predicate telling whether the owner's `discover` policies let a tool be seen. Rules are loaded
 * once, so search and listing filter before ranking without one query per tool.
 */
export async function discoverFilter(db: SqlDatabase, owner: string): Promise<(tool: CatalogSummary) => boolean> {
  const { results } = await db
    .prepare("SELECT id, level, target, action, effect FROM policies WHERE owner = ? AND action = 'discover'")
    .bind(owner)
    .all<PolicyRule>();
  return (tool) => decide({ subject: owner, action: 'discover', tool: policyRow(tool) }, results).effect === 'allow';
}
