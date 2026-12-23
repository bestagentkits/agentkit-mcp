import { AuditWriteError, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import { PRESET_NOTICE_MS } from '../../policy/permission-choice.js';
import { batchChanges } from '../../store/sql.js';
import type { GatewayContext } from './context.js';

/** Where the owner keeps or changes the mode: the AgentKit account page, or the API on an instance with its own. */
function settingsHint(ctx: GatewayContext): string {
  const { approvalPageUrl, issuer } = ctx.config;
  return approvalPageUrl === `${issuer}/account/mcp/approvals`
    ? `at ${issuer}/account/mcp/permissions`
    : 'with PUT /api/v1/permissions {"mode":"default"} and an mcp:manage token';
}

/**
 * Tells an account from before the automatic preset, once, that it switches to it after
 * {@link PRESET_NOTICE_MS}, and starts that period. The change commits with its audit record. Null
 * when another call gave the notice first or it could not be stored: the account then keeps asking.
 */
export async function announceAutomatic(ctx: GatewayContext, principal: Principal): Promise<string | null> {
  const now = ctx.now();
  const at = now + PRESET_NOTICE_MS;
  const owner = principal.subject;
  const unannounced = "owner = ? AND mode = 'notice' AND automatic_at IS NULL";
  try {
    const [updated] = await recordWithChange(ctx.db, ctx.audit, principal, {
      statements: [
        ctx.db
          .prepare(`UPDATE permission_choices SET automatic_at = ?, updated_at = ? WHERE ${unannounced}`)
          .bind(at, now, owner),
      ],
      event: {
        action: 'gateway.permission_mode.notice',
        outcome: 'success',
        target: '*',
        detail: { mode: 'allow_all', automaticAt: at },
      },
      guard: { sql: `EXISTS (SELECT 1 FROM permission_choices WHERE ${unannounced})`, params: [owner] },
      before: true,
      applied: (results) => batchChanges(results[0]) > 0,
    });
    if (batchChanges(updated) === 0) return null;
  } catch (error) {
    if (error instanceof AuditWriteError) return null;
    throw error;
  }
  return (
    `Tell the account owner: from ${new Date(at).toISOString()} tools run without asking for approval. ` +
    `To keep approving risky actions, choose that mode ${settingsHint(ctx)}. Deny and ask overrides stay as they are.`
  );
}
