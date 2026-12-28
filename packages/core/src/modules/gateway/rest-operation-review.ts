import { type Approver, createEditLog } from '../../apivault/edit-log.js';
import { currentFingerprint } from '../../apivault/rest-connection-ops.js';
import type { ToolUpdate, ToolUpdateResult } from '../../catalog/catalog-store.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { rebuild } from './rest-api-vault.js';
import type { ApiContext } from './rest-helpers.js';

/**
 * A person's approval of a REST operation (ADR 0033, "Rights"), for the owner's route and a workspace
 * approver's: refused to anyone who made one of the changes it covers, and to a fingerprint the stored
 * definitions no longer give. Both are checked again in the approval's own batch.
 */

type Failure = Extract<ToolUpdateResult, { ok: false }>['reason'] | 'separation_of_duties';

export type OperationReview =
  | { ok: true; patch: Pick<ToolUpdate, 'approveGuard' | 'afterApprove'> }
  | { ok: false; reason: Exclude<Failure, 'guard_failed'> };

export async function reviewOperation(
  c: ApiContext,
  connection: UpstreamConnection,
  name: string,
  fingerprint: string,
  approver: Approver,
): Promise<OperationReview> {
  const { gateway } = c.var;
  const { owner, id } = connection;
  const edits = createEditLog(gateway.db);
  if (!(await edits.mayApprove(owner, id, name, approver))) return { ok: false, reason: 'separation_of_duties' };
  // Read first: a change between this and the approval refuses it.
  const head = await edits.head(owner, id);
  const current = await currentFingerprint(gateway, connection, name);
  if (current?.fingerprint !== fingerprint) {
    const tool = await gateway.catalog.get(owner, id, name);
    if (!tool) return { ok: false, reason: 'not_found' };
    // The catalog still shows what was stored before a change (its rebuild failed, or is on its
    // way): show the current definition, so the person can review that one.
    if (tool.fingerprint === fingerprint) await rebuild(c, connection);
    return { ok: false, reason: 'fingerprint_mismatch' };
  }
  return { ok: true, patch: edits.approval(owner, id, name, approver, { head, ...current }) };
}

/** Why the approval's own guard refused it: the approver changed the operation meanwhile, or someone else did. */
export async function refusedReview(
  c: ApiContext,
  connection: UpstreamConnection,
  name: string,
  approver: Approver,
): Promise<'separation_of_duties' | 'fingerprint_mismatch'> {
  const allowed = await createEditLog(c.var.gateway.db).mayApprove(connection.owner, connection.id, name, approver);
  return allowed ? 'fingerprint_mismatch' : 'separation_of_duties';
}
