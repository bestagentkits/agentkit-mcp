import { AuditWriteError, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import { loadChoice, type PermissionChoice, PRESET_NOTICE_MS, upcomingSwitch } from '../../policy/permission-choice.js';
import { batchChanges } from '../../store/sql.js';
import type { GatewayContext } from './context.js';
import { permissionsPageUrl } from './permission-service.js';

/** Where the owner keeps or changes the mode: the AgentKit account page, or the API on an instance with its own. */
function settingsHint(ctx: GatewayContext): string {
  const page = permissionsPageUrl(ctx);
  return page ? `at ${page}` : 'with PUT /api/v1/permissions {"mode":"default"} and an mcp:manage token';
}

/**
 * Starts the notice period of an account from before the automatic preset: it switches
 * {@link PRESET_NOTICE_MS} from now, which is returned. The change commits with its audit record. Null
 * when the owner chose a mode meanwhile or it could not be stored: the account then keeps asking.
 */
async function startNotice(ctx: GatewayContext, principal: Principal): Promise<number | null> {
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
    if (batchChanges(updated) === 0) {
      // Another call started it first: tell the same date.
      return upcomingSwitch(await loadChoice(ctx.db, owner), ctx.config.permissionPreset, now)?.at ?? null;
    }
  } catch (error) {
    if (error instanceof AuditWriteError) return null;
    throw error;
  }
  return at;
}

/**
 * The notice for a call the risk default held, or null when no switch is ahead. The first such call
 * of the person's own client starts the period; a delegated or enterprise principal does not, since
 * its answers reach someone else. Each later call until the switch repeats the same date, so an answer
 * that was lost or ignored does not use the notice up.
 */
export async function switchNotice(
  ctx: GatewayContext,
  principal: Principal,
  choice: PermissionChoice | null,
): Promise<string | null> {
  const upcoming = upcomingSwitch(choice, ctx.config.permissionPreset, ctx.now());
  if (!upcoming) return null;
  const at = upcoming.at ?? (principal.kind === 'user' ? await startNotice(ctx, principal) : null);
  if (at === null) return null;
  return (
    `From ${new Date(at).toISOString()} this account runs tools without asking for approval. ` +
    `To keep approving risky actions, the account owner can choose that mode ${settingsHint(ctx)}, or tell you to: then call permission_mode with mode review. ` +
    'Deny and ask overrides stay as they are.'
  );
}
