import {
  type ApprovalCard,
  type ApprovalCardPage,
  type ApprovalCardQuery,
  DEFAULT_APPROVAL_CARDS,
} from '../../observability/approval-views.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import type { Approval } from '../../policy/approvals.js';
import { approvalPageUrl } from './approval-continuation.js';
import type { GatewayContext } from './context.js';

/**
 * Approval cards over the approval service: the caller's own approvals with the exact target, the
 * tool's impact and revision as the catalog has them now, and, while one waits, the trusted approval
 * page that decides it. Never the call's arguments: the approval page reads those with a management
 * token, and each such read is audited. Reading a card decides nothing and changes nothing.
 */

interface CatalogFacts {
  connection_id: string;
  name: string;
  title: string | null;
  risk: string;
  state: string;
  annotations: string | null;
  revision: number;
  fingerprint: string;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function parseAnnotations(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * The catalog row and connection name of each approval's target, in two statements whatever the
 * page size. A page holds at most `MAX_APPROVAL_CARDS` (25) approvals, so neither statement binds
 * more than 51 parameters.
 */
async function targetsOf(ctx: GatewayContext, owner: string, approvals: readonly Approval[]) {
  const pairs = [...new Map(approvals.map((a) => [`${a.connectionId}\n${a.toolName}`, a])).values()];
  const connectionIds = [...new Set(approvals.map((a) => a.connectionId))];
  if (pairs.length === 0) return { tools: new Map<string, CatalogFacts>(), names: new Map<string, string>() };
  const [tools, connections] = await Promise.all([
    ctx.db
      .prepare(
        `SELECT connection_id, name, title, risk, state, annotations, revision, fingerprint FROM catalog_tools
         WHERE owner = ? AND (${pairs.map(() => '(connection_id = ? AND name = ?)').join(' OR ')})`,
      )
      .bind(owner, ...pairs.flatMap((a) => [a.connectionId, a.toolName]))
      .all<CatalogFacts>(),
    ctx.db
      .prepare(
        `SELECT id, name FROM upstream_connections WHERE owner = ? AND id IN (${connectionIds.map(() => '?').join(', ')})`,
      )
      .bind(owner, ...connectionIds)
      .all<{ id: string; name: string }>(),
  ]);
  return {
    tools: new Map(tools.results.map((row) => [`${row.connection_id}\n${row.name}`, row])),
    names: new Map(connections.results.map((row) => [row.id, row.name])),
  };
}

function card(
  ctx: GatewayContext,
  approval: Approval,
  tool: CatalogFacts | undefined,
  connectionName: string | undefined,
): ApprovalCard {
  return {
    id: approval.id,
    status: approval.status,
    target: {
      connectionId: approval.connectionId,
      connectionName: connectionName ?? null,
      tool: approval.toolName,
      toolTitle: tool?.title ?? null,
    },
    binding: { fingerprint: approval.fingerprint, argsDigest: approval.argsDigest },
    impact: {
      risk: tool?.risk ?? null,
      state: tool?.state ?? null,
      annotations: parseAnnotations(tool?.annotations ?? null),
    },
    revision: {
      current: tool?.revision ?? null,
      boundToCurrent: tool !== undefined && tool.fingerprint === approval.fingerprint,
    },
    requesterClientId: approval.requesterClientId,
    createdAt: new Date(approval.createdAt).toISOString(),
    expiresAt: new Date(approval.expiresAt).toISOString(),
    decidedAt: iso(approval.decidedAt),
    consumedAt: iso(approval.consumedAt),
    approvalUrl: approval.status === 'pending' ? approvalPageUrl(ctx, approval.id) : null,
  };
}

async function cardsOf(ctx: GatewayContext, owner: string, approvals: readonly Approval[]): Promise<ApprovalCard[]> {
  const { tools, names } = await targetsOf(ctx, owner, approvals);
  return approvals.map((approval) =>
    card(ctx, approval, tools.get(`${approval.connectionId}\n${approval.toolName}`), names.get(approval.connectionId)),
  );
}

/** One page of the owner's approval cards, newest first; pending ones by default. */
export async function listApprovalCards(
  ctx: GatewayContext,
  owner: string,
  query: ApprovalCardQuery,
): Promise<ApprovalCardPage> {
  const status = query.status ?? 'pending';
  const page = await ctx.approvals.listApprovals(owner, status === 'all' ? undefined : status, {
    limit: query.limit ?? DEFAULT_APPROVAL_CARDS,
    offset: query.offset ?? 0,
  });
  return {
    schema: DIAGNOSTICS_SCHEMA,
    status,
    items: await cardsOf(ctx, owner, page.items),
    nextOffset: page.nextOffset,
  };
}

/** One of the owner's approval cards, or null when the owner has no approval with this id. */
export async function getApprovalCard(ctx: GatewayContext, owner: string, id: string): Promise<ApprovalCard | null> {
  const approval = await ctx.approvals.get(owner, id);
  if (!approval) return null;
  const [only] = await cardsOf(ctx, owner, [approval]);
  return only ?? null;
}
