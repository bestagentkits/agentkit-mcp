import { budgetOwner, type Principal, serviceOwnerLabel } from '../../auth/principal.js';
import { logFailure, writeLog } from '../../observability/log-line.js';
import type { OwnedClient } from '../../observability/run-summary.js';
import { type OwnerScope, ownerScope } from '../../store/owner-scope.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { GatewayContext } from './context.js';
import { DAY_MS, HOUR_MS } from './limits.js';
import type { RunCost } from './run-budget.js';
import { revokeConnectionGrant } from './upstream-ops.js';
import { ABANDONED_BACKGROUND_RUN_AFTER_MS, MAX_RUN_DEADLINE_MS } from './workflow-limits.js';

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
/**
 * How long after its owner's clients were last seen something of them can still be recorded: that time is
 * written once in a while, a run may go on in the background after the last request, and one that was lost
 * is noticed a while later, by a scheduled run that may come late itself.
 */
export const SERVICE_TENANT_TRACE_MS =
  SERVICE_TENANT_TOUCH_INTERVAL_MS + MAX_RUN_DEADLINE_MS + 2 * ABANDONED_BACKGROUND_RUN_AFTER_MS;
/** The scheduled catalog refresh skips a service tenant not seen for this long. */
export const SERVICE_TENANT_REFRESH_IDLE_MS = DAY_MS;
/** A service tenant not seen for this long is deleted by the scheduled maintenance run. */
export const SERVICE_TENANT_PURGE_IDLE_MS = 30 * DAY_MS;
/** Service tenants one scheduled run works on at most (see {@link purgeIdleServiceTenants}). */
export const SERVICE_TENANT_PURGE_LIMIT = 1;
/**
 * Upstream OAuth grants one scheduled run revokes at most, across the tenants it works on. Each
 * revocation reads one credential and sends at most 2 requests (the refresh and the access token),
 * 6 outbound fetches with their DNS lookups, so this bounds the purge to 2 D1 queries and 12 fetches
 * of revocation. A tenant holding more grants is revoked over several runs before it is deleted.
 */
export const SERVICE_TENANT_REVOKE_LIMIT = 2;
/** The tenant step's own query whatever it finds: the idle tenant selection. */
export const SERVICE_TENANT_STEP_COST: RunCost = { queries: 1, fetches: 0 };

/** Entries one runtime remembers per database before it forgets them all and writes again. */
const TOUCH_MEMORY_MAX = 10_000;

const lastTouched = new WeakMap<SqlDatabase, Map<string, { at: number; settings: string; exp: number }>>();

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
 * Record that a service principal was seen, and what its token says of it: the hosts, which bound the
 * scheduled work on its connections (`storedHostContext`), the mode, which decides whether a
 * compatible change of a tool stops it (`accountIsAutomatic`), its name, and its owner, who reads its
 * runs from the moment a token first named them (`ownedClients`). One upsert at most per tenant, limit and
 * touch interval per runtime, unless one of these changed, and none for any other principal. The newest
 * token's word stays. A failed write is logged and never fails the request: the tenant's own rows still
 * count toward its caps, and a later request writes again.
 */
export async function touchServiceTenant(db: SqlDatabase, principal: Principal, now: number): Promise<void> {
  if (!isRecordableServiceTenant(principal)) return;
  let memory = lastTouched.get(db);
  if (!memory) {
    memory = new Map();
    lastTouched.set(db, memory);
  }
  const previous = memory.get(principal.subject);
  const hosts = principal.agentAccess?.hosts ? JSON.stringify(principal.agentAccess.hosts) : null;
  const mode = principal.agentAccess?.mode ?? null;
  const name = principal.serviceName ?? null;
  const owner = budgetOwner(principal);
  const settings = JSON.stringify([owner, hosts, mode, name]);
  const exp = principal.expiresAt;
  if (previous && now - previous.at < SERVICE_TENANT_TOUCH_INTERVAL_MS) {
    // An older token's word would not be stored either.
    if (previous.settings === settings || exp < previous.exp) return;
  }
  const newest = (column: string, value = `excluded.${column}`) =>
    `${column} = CASE WHEN excluded.agent_hosts_exp >= COALESCE(service_tenants.agent_hosts_exp, 0)
             THEN ${value} ELSE service_tenants.${column} END`;
  try {
    await db
      .prepare(
        `INSERT INTO service_tenants
           (subject, service_owner, owned_by, owned_since, first_seen_at, last_seen_at, agent_hosts, agent_mode, client_name,
            agent_hosts_exp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subject) DO UPDATE SET
           last_seen_at = MAX(service_tenants.last_seen_at, excluded.last_seen_at),
           ${newest(
             'owned_since',
             `CASE WHEN service_tenants.owned_by IS excluded.owned_by
               THEN COALESCE(service_tenants.owned_since, excluded.owned_since) ELSE excluded.owned_since END`,
           )},
           ${['service_owner', 'owned_by', 'agent_hosts', 'agent_mode', 'client_name'].map((column) => newest(column)).join(', ')},
           agent_hosts_exp = MAX(COALESCE(service_tenants.agent_hosts_exp, 0), excluded.agent_hosts_exp)`,
      )
      .bind(principal.subject, owner, owner, now, now, now, hosts, mode, name, exp)
      .run();
  } catch (error) {
    logFailure('gateway.service_tenant', 'touch_failed', error);
    return;
  }
  if (memory.size >= TOUCH_MEMORY_MAX) memory.clear();
  memory.set(principal.subject, { at: now, settings, exp });
}

/**
 * The person's own service clients that called between `since` and `until`, the latest first: those whose
 * newest token names the person as their owner, never those of a team. A client is theirs from the first
 * such token on, so nothing it did for an owner before is shown. One the scheduler deleted is gone.
 */
export async function ownedClients(
  db: SqlDatabase,
  person: string,
  since: number,
  until: number,
  limit: number,
): Promise<OwnedClient[]> {
  const { results } = await db
    .prepare(
      `SELECT subject, client_name AS name, owned_since AS ownedSince FROM service_tenants
        WHERE service_owner = ? AND owned_by = service_owner AND owned_since < ? AND last_seen_at >= ? AND subject <> ?
        ORDER BY last_seen_at DESC, subject LIMIT ?`,
    )
    .bind(serviceOwnerLabel({ type: 'user', id: person }), until, since - SERVICE_TENANT_TRACE_MS, person, limit)
    .all<OwnedClient>();
  return results;
}

/**
 * Tables holding a tenant's gateway state, deleted with it; audit events stay until retention.
 * Deleting rows from the catalog, policy, profile and connection tables fires the change-counter
 * triggers, which recreate the owner's `catalog_revisions` row, so any path that deletes an owner's
 * state removes that row after these tables and before the row that marks the tenant itself.
 *
 * The MCP Events tables are not listed. A service principal can never create a webhook
 * subscription (the API refuses every non-user principal), so `event_subscriptions` and the
 * `event_deliveries` fanned out to subscriptions never hold a service tenant's rows. What
 * `event_outbox` holds for one is a retention-bound log, like audit events: no scheduled refresh
 * runs for a tenant idle for a day, so by the time it is deleted its events are weeks past
 * `EVENT_RETENTION_MS` and, with no delivery pending, the events retention step deletes them.
 *
 * The response cache tables (ADR 0032) are not listed either, for the same reason: they never hold
 * a service tenant's rows. A service principal cannot create a cache rule (the API refuses it), an
 * entry or counter is written only under a rule, and a purge mark only while its owner has a rule
 * or an entry; what any of them could still hold is deleted by the cache's own scheduled retention
 * (expired entries, marks with no rule or entry, counters of owners without rules). Listing them
 * would add four statements to {@link SERVICE_TENANT_WORK_COST} for rows that cannot exist.
 *
 * A REST connection's operations and environments (ADR 0033) are not listed although a service
 * principal can create them: deleting its `upstream_connections` row deletes them through the
 * `api_vault_forget_connection` trigger (migration 0043), which costs the purge no statement.
 */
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
  'jobs',
] as const;

/**
 * Worst case of the work one run does on idle service tenants, past the selection: a credential
 * read for each grant it may revoke, then per tenant the deletion batch (each tenant table, the
 * change counters and the tenant row), the check and the audit row (17 by default), and each
 * revocation's 2 requests with their two DNS lookups (12). Charged only when the run worked on a
 * tenant (or the step failed partway), but it must fit before the step starts.
 */
export const SERVICE_TENANT_WORK_COST: RunCost = {
  queries: SERVICE_TENANT_REVOKE_LIMIT + SERVICE_TENANT_PURGE_LIMIT * (TENANT_TABLES.length + 2 + 1 + 1),
  fetches: SERVICE_TENANT_REVOKE_LIMIT * 2 * 3,
};

/** What one purge did. */
export interface ServiceTenantPurgeResult {
  /** Tenants deleted. */
  purged: number;
  /** Grant credentials handled: revocations sent upstream plus unreadable credentials dropped. */
  grants: number;
  /** Whether the run worked on any tenant (read its grants or ran its deletion). */
  worked: boolean;
}

/**
 * What became of one grant credential: `confirmed` or `unconfirmed` once its revocation was sent to
 * the authorization server, `unreadable` when the credential could not be opened (for example a
 * retired key) or holds no grant, so it is deleted without contacting the upstream.
 */
type GrantOutcome = 'confirmed' | 'unconfirmed' | 'unreadable';

/**
 * Revoke one upstream OAuth grant, best effort: reuses the connection delete's revocation. A
 * failure is logged without detail and never stops the purge. The revocation itself never throws,
 * so an error can only come from sending it and counts as unconfirmed.
 */
async function revokeGrant(gateway: GatewayContext, owner: string, connectionId: string): Promise<GrantOutcome> {
  try {
    const confirmed = await revokeConnectionGrant(gateway, owner, connectionId);
    if (confirmed === null) {
      writeLog({
        severity: 'warning',
        component: 'gateway.service_tenant',
        event: 'grant_deleted_unrevoked',
        outcome: 'error',
        errorCode: 'grant_unreadable',
      });
      return 'unreadable';
    }
    if (!confirmed) {
      writeLog({
        severity: 'warning',
        component: 'gateway.service_tenant',
        event: 'grant_revocation_unconfirmed',
        outcome: 'error',
        errorCode: 'revocation_unconfirmed',
      });
    }
    return confirmed ? 'confirmed' : 'unconfirmed';
  } catch (error) {
    logFailure('gateway.service_tenant', 'revocation_failed', error);
    return 'unconfirmed';
  }
}

/**
 * Work on up to `limit` service tenants not seen since `now - SERVICE_TENANT_PURGE_IDLE_MS`.
 *
 * First the tenant's upstream OAuth grants are revoked at their authorization servers (RFC 7009),
 * best effort, at most `revokeLimit` per run: a revocation that fails or is not confirmed is logged
 * and the purge goes on, because the client is gone and its sealed credential is deleted anyway.
 * A single credential that cannot be opened (a retired key) is deleted without contacting the
 * upstream and counted as unreadable; a keyring that cannot be used at all stops the purge before
 * anything is read, so nothing is deleted. The audit event counts the revocations attempted
 * (sent upstream), confirmed and the unreadable credentials. When the tenant holds more grants than the run may revoke, the revoked ones' credentials are
 * deleted, the step is audited as `gateway.service_tenant.revoke`, and a later run continues.
 *
 * Once no unrevoked grant remains, the tenant is deleted: its connections, sealed upstream
 * credentials and OAuth clients, catalogs, approvals, policies, profiles and change counters, in one
 * atomic batch.
 * Every statement re-checks the idle time, so a client that calls again meanwhile keeps everything
 * (a grant already revoked stays revoked; the client re-authorizes it). Each deletion is audited as
 * a system action on the tenant.
 *
 * D1 cost per run, each statement of a batch counted as one query: the selection, then per tenant
 * one credential read per revoked grant and either the 13-statement deletion batch, a check and an
 * audit row (15), or one credential delete and an audit row (2). With the default bounds that is
 * at most 1 + 2 + 15 = 18 queries and 12 outbound fetches.
 */
export async function purgeIdleServiceTenants(
  gateway: GatewayContext,
  principalFor: (subject: string) => Principal,
  now: number,
  { limit = SERVICE_TENANT_PURGE_LIMIT, revokeLimit = SERVICE_TENANT_REVOKE_LIMIT } = {},
): Promise<ServiceTenantPurgeResult> {
  const { db, audit } = gateway;
  const cutoff = now - SERVICE_TENANT_PURGE_IDLE_MS;
  // One more grant than the run may revoke, to tell whether any would remain.
  const { results } = await db
    .prepare(
      `SELECT t.subject, t.service_owner, t.last_seen_at,
         (SELECT COUNT(*) FROM upstream_connections c WHERE c.owner = t.subject) AS connections,
         (SELECT json_group_array(id) FROM (
           SELECT g.connection_id AS id FROM upstream_credentials g
           JOIN upstream_connections u ON u.id = g.connection_id AND u.owner = g.owner
           WHERE g.owner = t.subject AND u.auth_type = 'oauth' ORDER BY g.connection_id LIMIT ?)) AS grants
       FROM service_tenants t WHERE t.last_seen_at <= ? ORDER BY t.last_seen_at, t.subject LIMIT ?`,
    )
    .bind(revokeLimit + 1, cutoff, limit)
    .all<{
      subject: string;
      service_owner: string | null;
      last_seen_at: number;
      connections: number;
      grants: string;
    }>();
  const outcome: ServiceTenantPurgeResult = { purged: 0, grants: 0, worked: results.length > 0 };
  const idle = 'EXISTS (SELECT 1 FROM service_tenants WHERE subject = ? AND last_seen_at <= ?)';
  for (const tenant of results) {
    const grants = JSON.parse(tenant.grants) as string[];
    const room = Math.max(0, revokeLimit - outcome.grants);
    const batch = grants.slice(0, room);
    const revocations = { grantsAttempted: 0, grantsConfirmed: 0, grantsUnreadable: 0 };
    for (const connectionId of batch) {
      const result = await revokeGrant(gateway, tenant.subject, connectionId);
      if (result === 'unreadable') {
        revocations.grantsUnreadable += 1;
        continue;
      }
      revocations.grantsAttempted += 1;
      if (result === 'confirmed') revocations.grantsConfirmed += 1;
    }
    outcome.grants += batch.length;
    const serviceOwner: Record<string, string> = tenant.service_owner ? { serviceOwner: tenant.service_owner } : {};
    if (grants.length > batch.length) {
      // More grants than this run may revoke: drop the revoked ones and continue on a later run.
      if (batch.length === 0) continue;
      await db
        .prepare(
          `DELETE FROM upstream_credentials WHERE owner = ? AND connection_id IN (${batch.map(() => '?').join(', ')})
             AND ${idle}`,
        )
        .bind(tenant.subject, ...batch, tenant.subject, cutoff)
        .run();
      await audit.record(principalFor(tenant.subject), {
        action: 'gateway.service_tenant.revoke',
        outcome: 'success',
        target: tenant.subject,
        detail: { reason: 'inactive', lastSeenAt: tenant.last_seen_at, ...revocations, ...serviceOwner },
      });
      continue;
    }
    await db.batch([
      ...TENANT_TABLES.map((table) =>
        db.prepare(`DELETE FROM ${table} WHERE owner = ? AND ${idle}`).bind(tenant.subject, tenant.subject, cutoff),
      ),
      // After every table whose deletes fire the change-counter triggers, so none recreates the row.
      db
        .prepare(`DELETE FROM catalog_revisions WHERE owner = ? AND ${idle}`)
        .bind(tenant.subject, tenant.subject, cutoff),
      db.prepare('DELETE FROM service_tenants WHERE subject = ? AND last_seen_at <= ?').bind(tenant.subject, cutoff),
    ]);
    // The tenant row goes last in the same transaction, so a row still there means the client called
    // again before the batch: every delete was skipped and nothing is audited.
    const kept = await db
      .prepare('SELECT 1 AS kept FROM service_tenants WHERE subject = ?')
      .bind(tenant.subject)
      .first();
    if (kept) continue;
    outcome.purged += 1;
    await audit.record(principalFor(tenant.subject), {
      action: 'gateway.service_tenant.purge',
      outcome: 'success',
      target: tenant.subject,
      detail: {
        reason: 'inactive',
        lastSeenAt: tenant.last_seen_at,
        connections: tenant.connections,
        ...revocations,
        ...serviceOwner,
      },
    });
  }
  return outcome;
}
