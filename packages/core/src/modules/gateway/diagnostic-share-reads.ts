import type { Principal } from '../../auth/verifier.js';
import { sealedShareCursorCodec } from '../../observability/cursor.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import {
  DEFAULT_SHARE_PAGE_SIZE,
  type ShareEnvelope,
  ShareId,
  type ShareListQuery,
  type SharePage,
} from '../../observability/sharing-views.js';
import type { GatewayContext } from './context.js';
import { findShareFor, listOwnedShares, listReceivedShares, recordShareAccess } from './diagnostic-shares.js';
import { readShareSnapshot } from './diagnostics-export.js';

/**
 * The two reads of diagnostic shares, shared by the REST routes and the MCP read tools: a page of the
 * caller's own or received shares, and one share with its frozen snapshot. A share the caller neither
 * owns nor is named on reads exactly like one that does not exist.
 */

export type ShareReadError = { error: 'invalid_request' | 'not_found' | 'share_unavailable'; message: string };

/** One page of the shares the caller created (`owned`) or that name them (`received`). */
export async function listSharePage(
  gateway: GatewayContext,
  principal: Principal,
  query: ShareListQuery,
): Promise<SharePage | ShareReadError> {
  const role = query.role ?? 'owned';
  const limit = query.limit ?? DEFAULT_SHARE_PAGE_SIZE;
  const codec = sealedShareCursorCodec(gateway.vault);
  let after: { at: number; id: string } | null = null;
  if (query.cursor !== undefined) {
    const opened = await codec.open(principal.subject, query.cursor);
    if (!opened || opened.role !== role) {
      return { error: 'invalid_request', message: 'The cursor is not valid for this list; start again without it' };
    }
    after = { at: opened.at, id: opened.id };
  }
  const now = gateway.now();
  const page =
    role === 'owned'
      ? await listOwnedShares(gateway.db, principal.subject, { limit, after }, now)
      : await listReceivedShares(gateway.db, principal.subject, { limit, after }, now);
  const nextCursor = page.more && page.last ? await codec.seal(principal.subject, { ...page.last, role }) : null;
  return { schema: DIAGNOSTICS_SCHEMA, role, items: page.items, nextCursor };
}

/**
 * One share as the caller may see it. Its owner gets it whatever its status, with the snapshot while
 * it is stored. A recipient gets an active share only, and each read is counted and recorded in the
 * owner's audit trail before the snapshot is answered (the read throws `AuditWriteError` when that
 * record cannot be stored, and nothing is answered).
 */
export async function readShare(
  gateway: GatewayContext,
  principal: Principal,
  id: string,
): Promise<ShareEnvelope | ShareReadError> {
  const notFound: ShareReadError = { error: 'not_found', message: 'No such share' };
  if (!ShareId.safeParse(id).success) return notFound;
  const now = gateway.now();
  const found = await findShareFor(gateway.db, principal.subject, id, now);
  if (!found) return notFound;
  const { row, view } = found;
  if (row.owner === principal.subject) {
    return { schema: DIAGNOSTICS_SCHEMA, share: view, snapshot: await readShareSnapshot(gateway, row) };
  }
  if (view.status !== 'active') return notFound;
  const snapshot = await readShareSnapshot(gateway, row);
  if (!snapshot) {
    return {
      error: 'share_unavailable',
      message: 'The shared snapshot is no longer stored; ask its owner to share again',
    };
  }
  if (!(await recordShareAccess(gateway.db, gateway.audit, principal, row, now))) return notFound;
  return { schema: DIAGNOSTICS_SCHEMA, share: view, snapshot };
}
