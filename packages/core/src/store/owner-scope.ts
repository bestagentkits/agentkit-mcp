/**
 * The owners whose rows count toward one per-owner cap, as a SQL condition on an `owner` column.
 * Usually the tenant alone; for a service principal, every tenant recorded for its service owner
 * in `service_tenants`, and the tenant itself even before its first record lands.
 */
export interface OwnerScope {
  /** A condition on `owner`, for example `owner = ?`. */
  readonly sql: string;
  readonly params: readonly string[];
}

/** The scope of one tenant, or of every tenant of `serviceOwner` when one is given. */
export function ownerScope(owner: string, serviceOwner: string | null = null): OwnerScope {
  if (serviceOwner === null) return { sql: 'owner = ?', params: [owner] };
  return {
    sql: '(owner = ? OR owner IN (SELECT subject FROM service_tenants WHERE service_owner = ?))',
    params: [owner, serviceOwner],
  };
}
