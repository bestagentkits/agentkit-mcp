import type { AuditSink } from '../../audit/audit.js';
import { budgetOwner, type Principal } from '../../auth/principal.js';
import { type OwnerScope, ownerScope } from '../../store/owner-scope.js';
import type { SqlDatabase } from '../../store/sql.js';
import { DAY_MS, HOUR_MS } from './limits.js';

/**
 * Service principal tenants. A service client's tenant is keyed by its client ID, so the gateway
 * cannot learn from a token that a client was revoked: a revoked client simply stops calling. Each
 * tenant is therefore recorded with its service owner and when it was last seen, which lets the
 * owner's clients share one budget and lets the scheduler first stop refreshing, then delete, the
 * tenant of a client that went quiet. User tenants are never recorded and never touched.
 *
 * Only a principal whose client ID is its own subject is recorded. The built-in verifier guarantees
 * that for every service token, but an embedder's verifier could report a service principal whose
 * subject is a person; such a tenant is never recorded, so it is never skipped or deleted either.
 */

/** A tenant's last-seen time is rewritten at most this often per runtime. */
export const SERVICE_TENANT_TOUCH_INTERVAL_MS = HOUR_MS;
/** The scheduled catalog refresh skips a service tenant not seen for this long. */
export const SERVICE_TENANT_REFRESH_IDLE_MS = DAY_MS;
/** A service tenant not seen for this long is deleted by the scheduled maintenance run. */
export const SERVICE_TENANT_PURGE_IDLE_MS = 30 * DAY_MS;
/** Service tenants one scheduled run deletes at most (a select, then a batch, a check and an audit row each). */
export const SERVICE_TENANT_PURGE_LIMIT = 1;
/** Entries one runtime remembers per database before it forgets them all and writes again. */
const TOUCH_MEMORY_MAX = 10_000;

const lastTouched = new WeakMap<SqlDatabase, Map<string, number>>();

/** The owners a principal's per-owner caps count: its own tenant, or every tenant of its service owner. */
export function budgetScope(principal: Principal): OwnerScope {
  return ownerScope(principal.subject, budgetOwner(principal));
}

/** Who holds a full per-owner cap, as the start of a `limit_reached` message. */
export function capHolder(principal: Principal): string {
  return budgetOwner(principal) === null ? 'You already have' : "Your owner's service clients already have";
}

/**
 * Whether the principal's tenant is recorded as a service tenant: a service principal whose subject
 * is its own client ID, so a verifier that labels a person's subject `service` never gets that
 * person's tenant recorded, skipped by the refresh or deleted.
 */
export function isRecordableServiceTenant(principal: Principal): boolean {
  return principal.kind === 'service' && principal.clientId === principal.subject;
}

/**
 * Record that a service principal was seen. One upsert at most per tenant and touch interval per
 * runtime, and none for any other principal. A failed write is logged and never fails the request:
 * the tenant's own rows still count toward its caps, and a later request writes again.
 */
export async function touchServiceTenant(db: SqlDatabase, principal: Principal, now: number): Promise<void> {
  if (!isRecordableServiceTenant(principal)) return;
  let memory = lastTouched.get(db);
  if (!memory) {
    memory = new Map();
    lastTouched.set(db, memory);
  }
  const previous = memory.get(principal.subject);
  if (previous !== undefined && now - previous < SERVICE_TENANT_TOUCH_INTERVAL_MS) return;
  try {
    await db
      .prepare(
        `INSERT INTO service_tenants (subject, service_owner, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (subject) DO UPDATE SET service_owner = excluded.service_owner,
           last_seen_at = MAX(service_tenants.last_seen_at, excluded.last_seen_at)`,
      )
      .bind(principal.subject, budgetOwner(principal), now, now)
      .run();
  } catch (error) {
    console.error('service tenant touch failed', error instanceof Error ? error.name : 'unknown');
    return;
  }
  if (memory.size >= TOUCH_MEMORY_MAX) memory.clear();
  memory.set(principal.subject, now);
}

/** Tables holding a tenant's gateway state, deleted with it; audit events stay until retention. */
const TENANT_TABLES = [
  'upstream_credentials',
  'catalog_tools',
  'catalog_items',
  'catalog_refresh_state',
  'approvals',
  'oauth_flows',
  'oauth_clients',
  'policies',
  'exposure_profiles',
  'upstream_connections',
] as const;

/**
 * Delete up to `limit` service tenants not seen since `now - SERVICE_TENANT_PURGE_IDLE_MS`: their
 * connections, sealed upstream credentials and OAuth clients, catalogs, approvals, policies and
 * profiles, in one atomic batch per tenant. Every delete re-checks the idle time, so a client that
 * calls again meanwhile keeps everything. Each deletion is audited as a system action on the
 * tenant. Returns how many tenants were deleted.
 */
export async function purgeIdleServiceTenants(
  db: SqlDatabase,
  audit: AuditSink,
  principalFor: (subject: string) => Principal,
  now: number,
  limit = SERVICE_TENANT_PURGE_LIMIT,
): Promise<number> {
  const cutoff = now - SERVICE_TENANT_PURGE_IDLE_MS;
  const { results } = await db
    .prepare(
      `SELECT t.subject, t.service_owner, t.last_seen_at,
         (SELECT COUNT(*) FROM upstream_connections c WHERE c.owner = t.subject) AS connections
       FROM service_tenants t WHERE t.last_seen_at <= ? ORDER BY t.last_seen_at, t.subject LIMIT ?`,
    )
    .bind(cutoff, limit)
    .all<{ subject: string; service_owner: string | null; last_seen_at: number; connections: number }>();
  let purged = 0;
  for (const tenant of results) {
    const idle = 'EXISTS (SELECT 1 FROM service_tenants WHERE subject = ? AND last_seen_at <= ?)';
    await db.batch([
      ...TENANT_TABLES.map((table) =>
        db.prepare(`DELETE FROM ${table} WHERE owner = ? AND ${idle}`).bind(tenant.subject, tenant.subject, cutoff),
      ),
      db.prepare('DELETE FROM service_tenants WHERE subject = ? AND last_seen_at <= ?').bind(tenant.subject, cutoff),
    ]);
    // The tenant row goes last in the same transaction, so a row still there means the client called
    // again before the batch: every delete was skipped and nothing is audited.
    const kept = await db
      .prepare('SELECT 1 AS kept FROM service_tenants WHERE subject = ?')
      .bind(tenant.subject)
      .first();
    if (kept) continue;
    purged += 1;
    await audit.record(principalFor(tenant.subject), {
      action: 'gateway.service_tenant.purge',
      outcome: 'success',
      target: tenant.subject,
      detail: {
        reason: 'inactive',
        lastSeenAt: tenant.last_seen_at,
        connections: tenant.connections,
        ...(tenant.service_owner ? { serviceOwner: tenant.service_owner } : {}),
      },
    });
  }
  return purged;
}
