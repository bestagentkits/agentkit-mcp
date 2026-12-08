import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { durableCommit } from '../../audit/audit.js';
import {
  approveCatalogItem,
  type CatalogItemKind,
  listManagedCatalogItems,
  MAX_RESOURCE_URI_CHARS,
  type ManagedCatalogItem,
} from '../../catalog/catalog-items.js';
import {
  type ApiContext,
  type ApiEnv,
  apiError,
  pageParams,
  readBody,
  refuseServicePrincipal,
} from './rest-helpers.js';

const CONNECTION_ID = z.string().min(1).max(64);
const FINGERPRINT = z.string().max(80);

export const ResourceApprovalBody = z
  .object({
    connectionId: CONNECTION_ID,
    kind: z.enum(['resource', 'resource_template']),
    /** The resource URI or the URI template, exactly as listed. */
    key: z.string().min(1).max(MAX_RESOURCE_URI_CHARS),
    fingerprint: FINGERPRINT,
  })
  .strict();

export const PromptApprovalBody = z
  .object({ connectionId: CONNECTION_ID, name: z.string().min(1).max(128), fingerprint: FINGERPRINT })
  .strict();

export const CATALOG_ITEM_FAILURES = {
  not_found: [404, 'No such item on this connection'],
  fingerprint_mismatch: [409, 'The item changed since you reviewed it; review the current definition'],
} as const;

/** One stored item as the management API returns it. */
export function catalogItemView(item: ManagedCatalogItem) {
  return {
    connectionId: item.connectionId,
    connection: item.connectionName,
    kind: item.kind,
    key: item.key,
    state: item.state,
    fingerprint: item.fingerprint,
    approved: item.approved,
    hold: item.hold,
    definition: item.definition,
    discoveredAt: item.discoveredAt,
  };
}

/** One page of the owner's items of `kinds`, optionally of one owned connection (`?connectionId=`). */
async function listItems(c: ApiContext, kinds: readonly CatalogItemKind[]) {
  const page = pageParams(c);
  if (page instanceof Response) return page;
  const { gateway, principal } = c.var;
  const connectionId = c.req.query('connectionId') ?? null;
  if (connectionId !== null && !(await gateway.connections.get(principal.subject, connectionId))) {
    return apiError(c, 404, 'not_found', 'No such connection');
  }
  const { items, nextOffset } = await listManagedCatalogItems(gateway.db, principal.subject, kinds, connectionId, page);
  return c.json({ items: items.map(catalogItemView), nextOffset });
}

/**
 * Approve the reviewed fingerprint of one item, audited with its ids and fingerprint. A refused
 * approval (no such item, or one that changed since the review, also when a refresh changed it
 * between the check and the write) answers its error and is audited as `denied`, never `success`.
 * A service principal is refused: it cannot vouch for the upstreams it connected itself.
 */
async function approve(c: ApiContext, connectionId: string, kind: CatalogItemKind, key: string, fingerprint: string) {
  const { gateway, principal } = c.var;
  if (principal.kind === 'service') {
    return refuseServicePrincipal(
      c,
      'gateway.catalog_item.approve',
      'A service principal cannot approve resources or prompts; a person must review and approve them',
      { target: connectionId, detail: { kind } },
    );
  }
  // The approval commits with its audit row (fail closed); a refused one is recorded best effort.
  const result = await approveCatalogItem(
    gateway.db,
    principal.subject,
    connectionId,
    kind,
    key,
    fingerprint,
    durableCommit(gateway.db, gateway.audit, principal, {
      action: 'gateway.catalog_item.approve',
      outcome: 'success',
      target: connectionId,
      detail: { kind, item: key.slice(0, 256) },
    }),
  );
  if (!result.ok) {
    await gateway.audit.record(principal, {
      action: 'gateway.catalog_item.approve',
      outcome: 'denied',
      target: connectionId,
      detail: {
        kind,
        item: key.slice(0, 256),
        reason: result.reason,
        reviewed: fingerprint,
        ...(result.item ? { fingerprint: result.item.fingerprint } : {}),
      },
    });
    const [status, message] = CATALOG_ITEM_FAILURES[result.reason];
    return apiError(c, status, result.reason, message);
  }
  return c.json({ item: catalogItemView(result.item) });
}

/**
 * The stored resource, resource template and prompt catalog of the owner's connections, in every
 * state, and the approval that clears a changed item's quarantine; mounted behind the `mcp:manage`
 * gate (approvals, like every change, also need a token without `mcp:invoke`).
 */
export function registerCatalogItemRoutes(api: Hono<ApiEnv>): void {
  api.get('/resources', (c) => listItems(c, ['resource', 'resource_template']));
  api.get('/prompts', (c) => listItems(c, ['prompt']));

  api.post('/resources/approve', async (c) => {
    const body = await readBody(c, ResourceApprovalBody);
    if (body instanceof Response) return body;
    return approve(c, body.connectionId, body.kind, body.key, body.fingerprint);
  });

  api.post('/prompts/approve', async (c) => {
    const body = await readBody(c, PromptApprovalBody);
    if (body instanceof Response) return body;
    return approve(c, body.connectionId, 'prompt', body.name, body.fingerprint);
  });
}
