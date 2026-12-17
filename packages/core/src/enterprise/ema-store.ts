import {
  batchChanges,
  batchRows,
  type ChangeCommit,
  plainCommit,
  type SqlDatabase,
  type SqlStatement,
} from '../store/sql.js';
import {
  type ConsentedPolicy,
  consentedPolicy,
  EMA_GRANT_RETENTION_MS,
  type EmaAlgorithm,
  type EmaClient,
  type EmaConsent,
  type EmaGrant,
  type EmaIssuer,
  type EmaLink,
  type EmaLinkStatus,
  type EmaOrg,
  type EmaPolicy,
  type EmaRevocationReason,
  MAX_EMA_CLIENTS_PER_ORG,
  MAX_EMA_ISSUERS_PER_ORG,
  MAX_EMA_LINKS_PER_ORG,
  MAX_EMA_ORGS_PER_ADMIN,
  MAX_EMA_POLICIES_PER_ORG,
  stringList,
} from './ema-model.js';

/**
 * Storage of Enterprise-Managed Authorization. Every admin operation takes the admin's subject
 * (`owner`) and touches only organizations that subject created; child rows are reached through
 * their organization, so one admin can never read or change another's organization. Every change
 * that can narrow what a grant was issued for (membership, policy, link, issuer, client, organization) revokes the
 * affected grants in the same batch, so the next request with their tokens is refused.
 */

interface OrgRow {
  id: string;
  owner: string;
  name: string;
  audience: string;
  disabled_at: number | null;
  created_at: number;
  updated_at: number;
}
interface IssuerRow {
  id: string;
  org_id: string;
  issuer: string;
  tenant: string;
  jwks_url: string;
  algorithms: string;
  created_at: number;
  updated_at: number;
}
interface ClientRow {
  id: string;
  org_id: string;
  client_id: string;
  secret_hash: string;
  created_at: number;
  updated_at: number;
}
interface PolicyRow {
  id: string;
  org_id: string;
  role: string;
  scopes: string;
  servers: string;
  profile: string | null;
  created_at: number;
  updated_at: number;
}
interface LinkRow {
  id: string;
  org_id: string;
  issuer_id: string;
  enterprise_subject: string;
  role: string;
  agentkit_subject: string | null;
  status: string;
  code_expires_at: number | null;
  created_at: number;
  updated_at: number;
  confirmed_at: number | null;
  consented_scopes: string | null;
  consented_servers: string | null;
  consented_profile: string | null;
}
interface GrantRow {
  id: string;
  org_id: string;
  link_id: string;
  issuer_id: string;
  agentkit_subject: string;
  client_id: string;
  scopes: string;
  issued_at: number;
  expires_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
}

const toOrg = (row: OrgRow): EmaOrg => ({
  id: row.id,
  name: row.name,
  audience: row.audience,
  disabledAt: row.disabled_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const toIssuer = (row: IssuerRow): EmaIssuer => ({
  id: row.id,
  orgId: row.org_id,
  issuer: row.issuer,
  tenant: row.tenant,
  jwksUrl: row.jwks_url,
  algorithms: stringList(row.algorithms) as EmaAlgorithm[],
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const toClient = (row: ClientRow): EmaClient => ({
  id: row.id,
  orgId: row.org_id,
  clientId: row.client_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const toPolicy = (row: PolicyRow): EmaPolicy => ({
  id: row.id,
  orgId: row.org_id,
  role: row.role,
  scopes: stringList(row.scopes),
  servers: stringList(row.servers),
  profile: row.profile,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const toLink = (row: LinkRow): EmaLink => ({
  id: row.id,
  orgId: row.org_id,
  issuerId: row.issuer_id,
  enterpriseSubject: row.enterprise_subject,
  role: row.role,
  agentkitSubject: row.agentkit_subject,
  status: row.status === 'active' ? 'active' : 'pending',
  codeExpiresAt: row.code_expires_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  confirmedAt: row.confirmed_at,
  consent: consentOf(row),
});
const toGrant = (row: GrantRow): EmaGrant => ({
  id: row.id,
  orgId: row.org_id,
  linkId: row.link_id,
  issuerId: row.issuer_id,
  agentkitSubject: row.agentkit_subject,
  clientId: row.client_id,
  scopes: stringList(row.scopes),
  issuedAt: row.issued_at,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
  revokedReason: row.revoked_reason,
});

export interface OrgDetail {
  org: EmaOrg;
  issuers: EmaIssuer[];
  clients: EmaClient[];
  policies: EmaPolicy[];
}

export type EmaWriteFailure = 'not_found' | 'limit_reached' | 'name_taken' | 'issuer_taken' | 'unknown_role';
export type EmaWrite<T> = { ok: true; value: T } | { ok: false; reason: EmaWriteFailure };

export interface Page {
  limit: number;
  offset: number;
}

export interface NewIssuer {
  issuer: string;
  tenant: string;
  jwksUrl: string;
  algorithms: readonly EmaAlgorithm[];
}

export interface PolicyFields {
  role: string;
  scopes: readonly string[];
  servers: readonly string[];
  profile: string | null;
}

/** What the token endpoint resolves from an ID-JAG's issuer and tenant. */
export interface TrustedIssuer {
  org: EmaOrg;
  issuer: EmaIssuer;
  /** The admin who owns the organization; refusals for it are audited under this subject. */
  owner: string;
}

/** An active link with the policy of its role, as the token endpoint needs it. */
export interface LinkedIdentity {
  link: EmaLink & { agentkitSubject: string };
  policy: EmaPolicy;
}

/** A registered client sharing a presented client ID, for authenticating a token request. */
/** The `updated_at` of each row a token request read before deciding. */
export interface ObservedRows {
  link: number;
  issuer: number;
  client: number;
  policy: number;
  org: number;
}

export interface ClientCandidate {
  orgId: string;
  /** The admin who owns the client's organization; refusals for it are audited under this subject. */
  owner: string;
  secretHash: string;
  /** When the client row last changed, as read. */
  updatedAt: number;
}

/**
 * What a person is asked to consent to for a link: the organization, the link's role and that role's
 * current policy. `policyUpdatedAt` pins the policy version, so consent is recorded only for the
 * exact policy shown.
 */
export interface ConsentOffer {
  linkId: string;
  organization: { id: string; name: string };
  role: string;
  scopes: string[];
  servers: string[];
  profile: string | null;
  policyUpdatedAt: number;
}

/** The ID-JAG identifier a grant consumes, keyed on the issuer identifier string and tenant. */
export interface ReplayKey {
  issuer: string;
  tenant: string;
  jti: string;
  /** Unix milliseconds after which the assertion can no longer be accepted anyway. */
  expiresAt: number;
}

/** A live grant behind an access token, as the resource server needs it. */
export interface LiveGrant {
  grantId: string;
  orgId: string;
  linkId: string;
  agentkitSubject: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
}

/** Most clients sharing one client ID that one token request compares its secret against. */
const MAX_CLIENT_CANDIDATES = 20;

interface OfferColumns {
  role: string;
  org_id: string;
  org_name?: string;
  p_scopes: string | null;
  p_servers: string | null;
  p_profile: string | null;
}

const toOffer = (row: OfferColumns & { link_id: string; org_name?: string; p_updated_at: number }): ConsentOffer => ({
  linkId: row.link_id,
  organization: { id: row.org_id, name: row.org_name ?? '' },
  role: row.role,
  scopes: stringList(row.p_scopes),
  servers: stringList(row.p_servers),
  profile: row.p_profile,
  policyUpdatedAt: row.p_updated_at,
});

const consentOf = (row: Pick<LinkRow, 'consented_scopes' | 'consented_servers' | 'consented_profile'>) =>
  row.consented_scopes === null
    ? null
    : ({
        scopes: stringList(row.consented_scopes),
        servers: stringList(row.consented_servers),
        profile: row.consented_profile,
      } satisfies EmaConsent);

/** The stored consent columns for an offer. */
const consentValues = (consent: ConsentOffer) =>
  [JSON.stringify(consent.scopes), JSON.stringify(consent.servers), consent.profile] as const;

/**
 * The joins that make an `ema_grants g` row live: its link still active and bound to the same
 * AgentKit user, its issuer, client, role policy and enabled organization all unchanged since
 * strictly before the grant's `issued_at`.
 */
const LIVE_GRANT_JOINS = `JOIN ema_links l ON l.id = g.link_id AND l.org_id = g.org_id AND l.status = 'active'
             AND l.agentkit_subject = g.agentkit_subject AND l.updated_at < g.issued_at
           JOIN ema_issuers i ON i.id = g.issuer_id AND i.org_id = g.org_id AND i.updated_at < g.issued_at
           JOIN ema_clients c ON c.org_id = g.org_id AND c.client_id = g.client_id AND c.updated_at < g.issued_at
           JOIN ema_policies p ON p.org_id = g.org_id AND p.role = l.role AND p.updated_at < g.issued_at
           JOIN ema_orgs o ON o.id = g.org_id AND o.disabled_at IS NULL AND o.updated_at < g.issued_at`;

/**
 * A condition on an `ema_links` row being updated: its role is the offer's and that role's policy
 * still is exactly the offer (same scopes, servers, profile and version).
 */
const OFFER_STILL_CURRENT = `role = ? AND EXISTS (SELECT 1 FROM ema_policies p WHERE p.org_id = ema_links.org_id
  AND p.role = ema_links.role AND p.scopes = ? AND p.servers = ? AND p.profile IS ? AND p.updated_at = ?)`;

const offerMatch = (consent: ConsentOffer) =>
  [consent.role, ...consentValues(consent), consent.policyUpdatedAt] as const;

function unique(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

export function createEmaStore(db: SqlDatabase, now: () => number = Date.now) {
  async function ownedOrg(owner: string, orgId: string): Promise<OrgRow | null> {
    return db.prepare('SELECT * FROM ema_orgs WHERE owner = ? AND id = ?').bind(owner, orgId).first<OrgRow>();
  }

  async function getIssuer(owner: string, orgId: string, issuerId: string): Promise<EmaIssuer | null> {
    if (!(await ownedOrg(owner, orgId))) return null;
    const row = await db
      .prepare('SELECT * FROM ema_issuers WHERE org_id = ? AND id = ?')
      .bind(orgId, issuerId)
      .first<IssuerRow>();
    return row ? toIssuer(row) : null;
  }

  /** Revokes the live grants a WHERE clause over `ema_grants` selects. */
  function revoke(where: string, values: (string | number)[], reason: EmaRevocationReason): SqlStatement {
    return db
      .prepare(
        `UPDATE ema_grants SET revoked_at = ?, revoked_reason = ? WHERE revoked_at IS NULL AND expires_at > ? AND ${where}`,
      )
      .bind(now(), reason, now(), ...values);
  }

  /**
   * Revoke first, as its own statement, then change the row that caused it: a failure in between
   * leaves grants revoked (the safe side). A grant this statement misses (a token request that read
   * the old row and inserts its grant afterwards) is refused by the resource server instead: the token
   * endpoint stamps a grant's `issued_at` before its first read, and `findLiveGrant` accepts a grant
   * only while every row it depends on last changed strictly before that time.
   */
  async function revokeNow(where: string, values: (string | number)[], reason: EmaRevocationReason): Promise<number> {
    return (await revoke(where, values, reason).run()).meta.changes;
  }

  /** The consent offer of the one link `where` (over `ema_links l`) selects, or null. */
  async function offer(where: string, values: (string | number)[]): Promise<ConsentOffer | null> {
    const row = await db
      .prepare(
        `SELECT l.id AS link_id, l.role, l.org_id, o.name AS org_name, p.scopes AS p_scopes, p.servers AS p_servers,
                p.profile AS p_profile, p.updated_at AS p_updated_at
         FROM ema_links l JOIN ema_orgs o ON o.id = l.org_id
           JOIN ema_policies p ON p.org_id = l.org_id AND p.role = l.role
         WHERE ${where}`,
      )
      .bind(...values)
      .first<OfferColumns & { link_id: string; p_updated_at: number }>();
    return row ? toOffer(row) : null;
  }

  return {
    async listOrgs(owner: string, page: Page): Promise<{ items: EmaOrg[]; nextOffset: number | null }> {
      const { results } = await db
        .prepare('SELECT * FROM ema_orgs WHERE owner = ? ORDER BY name LIMIT ? OFFSET ?')
        .bind(owner, page.limit + 1, page.offset)
        .all<OrgRow>();
      return {
        items: results.slice(0, page.limit).map(toOrg),
        nextOffset: results.length > page.limit ? page.offset + page.limit : null,
      };
    },

    /** Create an organization; the cap and the name are checked inside the insert. */
    async createOrg(owner: string, name: string, audience: string): Promise<EmaWrite<EmaOrg>> {
      const at = now();
      const id = crypto.randomUUID();
      try {
        const row = await db
          .prepare(
            `INSERT INTO ema_orgs (id, owner, name, audience, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM ema_orgs WHERE owner = ?) < ?
             RETURNING *`,
          )
          .bind(id, owner, name, audience, at, at, owner, MAX_EMA_ORGS_PER_ADMIN)
          .first<OrgRow>();
        return row ? { ok: true, value: toOrg(row) } : { ok: false, reason: 'limit_reached' };
      } catch (error) {
        if (unique(error)) return { ok: false, reason: 'name_taken' };
        throw error;
      }
    },

    async getOrg(owner: string, orgId: string): Promise<OrgDetail | null> {
      const org = await ownedOrg(owner, orgId);
      if (!org) return null;
      const [issuers, clients, policies] = await Promise.all([
        db.prepare('SELECT * FROM ema_issuers WHERE org_id = ? ORDER BY issuer').bind(orgId).all<IssuerRow>(),
        db.prepare('SELECT * FROM ema_clients WHERE org_id = ? ORDER BY client_id').bind(orgId).all<ClientRow>(),
        db.prepare('SELECT * FROM ema_policies WHERE org_id = ? ORDER BY role').bind(orgId).all<PolicyRow>(),
      ]);
      return {
        org: toOrg(org),
        issuers: issuers.results.map(toIssuer),
        clients: clients.results.map(toClient),
        policies: policies.results.map(toPolicy),
      };
    },

    /**
     * Disable or re-enable an organization. Disabling revokes every live grant first, then marks
     * the row; the resource server also refuses any grant issued before the row last changed, and the
     * token endpoint refuses a disabled organization, so nothing it holds works until re-enabled.
     * Null when the admin has no such organization.
     */
    async setOrgDisabled(
      owner: string,
      orgId: string,
      disabled: boolean,
    ): Promise<{ org: EmaOrg; revoked: number } | null> {
      const current = await ownedOrg(owner, orgId);
      if (!current) return null;
      if ((current.disabled_at !== null) === disabled) return { org: toOrg(current), revoked: 0 };
      const revoked = disabled ? await revokeNow('org_id = ?', [orgId], 'org_disabled') : 0;
      const at = now();
      const row = await db
        .prepare('UPDATE ema_orgs SET disabled_at = ?, updated_at = ? WHERE owner = ? AND id = ? RETURNING *')
        .bind(disabled ? at : null, at, owner, orgId)
        .first<OrgRow>();
      return row ? { org: toOrg(row), revoked } : null;
    },

    /**
     * Whether an organization is entitled under the default entitlement: it exists, is not disabled,
     * and the admin who registered it is still one of `adminSubjects`.
     */
    async organizationEntitled(orgId: string, adminSubjects: readonly string[]): Promise<boolean> {
      const row = await db
        .prepare('SELECT owner FROM ema_orgs WHERE id = ? AND disabled_at IS NULL')
        .bind(orgId)
        .first<{ owner: string }>();
      return row !== null && adminSubjects.includes(row.owner);
    },

    /** Delete an organization with every issuer, client, policy, link and grant it holds. */
    async deleteOrg(owner: string, orgId: string): Promise<{ deleted: boolean; revoked: number }> {
      if (!(await ownedOrg(owner, orgId))) return { deleted: false, revoked: 0 };
      const revoked = await revokeNow('org_id = ?', [orgId], 'org_deleted');
      await db.batch([
        ...['ema_grants', 'ema_links', 'ema_policies', 'ema_clients', 'ema_issuers'].map((table) =>
          db.prepare(`DELETE FROM ${table} WHERE org_id = ?`).bind(orgId),
        ),
        db.prepare('DELETE FROM ema_orgs WHERE owner = ? AND id = ?').bind(owner, orgId),
      ]);
      return { deleted: true, revoked };
    },

    /**
     * Trust an issuer for an organization. An issuer and tenant pair is trusted by at most one
     * organization on the instance (`issuer_taken`), which is what keeps one IdP's ID-JAG from ever
     * being read against another organization's links.
     */
    async addIssuer(owner: string, orgId: string, input: NewIssuer): Promise<EmaWrite<EmaIssuer>> {
      if (!(await ownedOrg(owner, orgId))) return { ok: false, reason: 'not_found' };
      const at = now();
      try {
        const row = await db
          .prepare(
            `INSERT INTO ema_issuers (id, org_id, issuer, tenant, jwks_url, algorithms, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM ema_issuers WHERE org_id = ?) < ?
             RETURNING *`,
          )
          .bind(
            crypto.randomUUID(),
            orgId,
            input.issuer,
            input.tenant,
            input.jwksUrl,
            JSON.stringify(input.algorithms),
            at,
            at,
            orgId,
            MAX_EMA_ISSUERS_PER_ORG,
          )
          .first<IssuerRow>();
        return row ? { ok: true, value: toIssuer(row) } : { ok: false, reason: 'limit_reached' };
      } catch (error) {
        if (unique(error)) return { ok: false, reason: 'issuer_taken' };
        throw error;
      }
    },

    getIssuer,

    /** Stop trusting an issuer: its links and their grants go with it. */
    async removeIssuer(owner: string, orgId: string, issuerId: string): Promise<{ removed: boolean; revoked: number }> {
      const issuer = await getIssuer(owner, orgId, issuerId);
      if (!issuer) return { removed: false, revoked: 0 };
      const revoked = await revokeNow('org_id = ? AND issuer_id = ?', [orgId, issuerId], 'issuer_removed');
      await db.batch([
        db.prepare('DELETE FROM ema_links WHERE org_id = ? AND issuer_id = ?').bind(orgId, issuerId),
        db.prepare('DELETE FROM ema_issuers WHERE org_id = ? AND id = ?').bind(orgId, issuerId),
      ]);
      return { removed: true, revoked };
    },

    /**
     * Key rotation or compromise at the IdP: optionally point the issuer at a new JWKS URL, and
     * revoke every live grant it vouched for so tokens minted from an old key end now.
     */
    async rotateIssuer(
      owner: string,
      orgId: string,
      issuerId: string,
      jwksUrl: string | undefined,
    ): Promise<{ issuer: EmaIssuer; revoked: number } | null> {
      const issuer = await getIssuer(owner, orgId, issuerId);
      if (!issuer) return null;
      const at = now();
      const revoked = await revokeNow('org_id = ? AND issuer_id = ?', [orgId, issuerId], 'key_rotated');
      await db
        .prepare('UPDATE ema_issuers SET jwks_url = ?, updated_at = ? WHERE org_id = ? AND id = ?')
        .bind(jwksUrl ?? issuer.jwksUrl, at, orgId, issuerId)
        .run();
      return { issuer: { ...issuer, jwksUrl: jwksUrl ?? issuer.jwksUrl, updatedAt: at }, revoked };
    },

    async addClient(owner: string, orgId: string, clientId: string, secretHash: string): Promise<EmaWrite<EmaClient>> {
      if (!(await ownedOrg(owner, orgId))) return { ok: false, reason: 'not_found' };
      const at = now();
      try {
        const row = await db
          .prepare(
            `INSERT INTO ema_clients (id, org_id, client_id, secret_hash, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM ema_clients WHERE org_id = ?) < ?
             RETURNING *`,
          )
          .bind(crypto.randomUUID(), orgId, clientId, secretHash, at, at, orgId, MAX_EMA_CLIENTS_PER_ORG)
          .first<ClientRow>();
        return row ? { ok: true, value: toClient(row) } : { ok: false, reason: 'limit_reached' };
      } catch (error) {
        if (unique(error)) return { ok: false, reason: 'name_taken' };
        throw error;
      }
    },

    /**
     * Remove a client; grants issued to it end. The resource server also requires a grant's client to
     * still exist, unchanged since the grant was issued, so a grant inserted after the revocation is
     * refused too, and a client ID removed and registered again does not revive old grants.
     */
    async removeClient(owner: string, orgId: string, id: string): Promise<{ removed: boolean; revoked: number }> {
      if (!(await ownedOrg(owner, orgId))) return { removed: false, revoked: 0 };
      const row = await db
        .prepare('SELECT * FROM ema_clients WHERE org_id = ? AND id = ?')
        .bind(orgId, id)
        .first<ClientRow>();
      if (!row) return { removed: false, revoked: 0 };
      const revoked = await revokeNow('org_id = ? AND client_id = ?', [orgId, row.client_id], 'client_removed');
      await db.prepare('DELETE FROM ema_clients WHERE org_id = ? AND id = ?').bind(orgId, id).run();
      return { removed: true, revoked };
    },

    /**
     * Add a role's policy. `commit` lets the caller commit audit evidence with the insert, guarded on
     * the inserted row; a role that already has a policy or an organization at its limit inserts
     * nothing and records nothing.
     */
    async createPolicy(
      owner: string,
      orgId: string,
      fields: PolicyFields,
      commit: ChangeCommit = plainCommit(db),
    ): Promise<EmaWrite<EmaPolicy>> {
      if (!(await ownedOrg(owner, orgId))) return { ok: false, reason: 'not_found' };
      const at = now();
      const id = crypto.randomUUID();
      // The taken role is checked in the insert itself, so the batch carrying its evidence does not
      // fail on the unique constraint (which would read as an audit failure).
      const [inserted] = await commit(
        [
          db
            .prepare(
              `INSERT INTO ema_policies (id, org_id, role, scopes, servers, profile, created_at, updated_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM ema_policies WHERE org_id = ? AND role = ?)
                 AND (SELECT COUNT(*) FROM ema_policies WHERE org_id = ?) < ?
               RETURNING *`,
            )
            .bind(
              id,
              orgId,
              fields.role,
              JSON.stringify(fields.scopes),
              JSON.stringify(fields.servers),
              fields.profile,
              at,
              at,
              orgId,
              fields.role,
              orgId,
              MAX_EMA_POLICIES_PER_ORG,
            ),
        ],
        {
          guard: { sql: 'EXISTS (SELECT 1 FROM ema_policies WHERE id = ?)', params: [id] },
          applied: (results) => batchChanges(results[0]) > 0,
          detail: { policy: id, role: fields.role },
        },
      );
      const [row] = batchRows<PolicyRow>(inserted);
      if (row) return { ok: true, value: toPolicy(row) };
      // A full organization answers `limit_reached` even when the role is also taken, as it did
      // before the role check moved into the insert.
      const counts = await db
        .prepare(`SELECT COUNT(*) AS policies, COALESCE(SUM(role = ?), 0) AS taken FROM ema_policies WHERE org_id = ?`)
        .bind(fields.role, orgId)
        .first<{ policies: number; taken: number }>();
      const full = (counts?.policies ?? 0) >= MAX_EMA_POLICIES_PER_ORG;
      return { ok: false, reason: !full && (counts?.taken ?? 0) > 0 ? 'name_taken' : 'limit_reached' };
    },

    /**
     * Replace a role's scopes, servers or profile; live grants of that role end first. `commit` lets
     * the caller commit audit evidence with the update, guarded on the policy still existing; the
     * revocations before it only remove access, so they stand even if that batch fails.
     */
    async updatePolicy(
      owner: string,
      orgId: string,
      policyId: string,
      patch: Partial<Omit<PolicyFields, 'role'>>,
      commit: ChangeCommit = plainCommit(db),
    ): Promise<{ policy: EmaPolicy; revoked: number } | null> {
      if (!(await ownedOrg(owner, orgId))) return null;
      const current = await db
        .prepare('SELECT * FROM ema_policies WHERE org_id = ? AND id = ?')
        .bind(orgId, policyId)
        .first<PolicyRow>();
      if (!current) return null;
      const next = toPolicy(current);
      const fields = {
        scopes: [...(patch.scopes ?? next.scopes)],
        servers: [...(patch.servers ?? next.servers)],
        profile: patch.profile === undefined ? next.profile : patch.profile,
      };
      const at = now();
      const revoked = await revokeNow(
        'org_id = ? AND link_id IN (SELECT id FROM ema_links WHERE org_id = ? AND role = ?)',
        [orgId, orgId, current.role],
        'policy_changed',
      );
      const [updated] = await commit(
        [
          db
            .prepare(
              'UPDATE ema_policies SET scopes = ?, servers = ?, profile = ?, updated_at = ? WHERE org_id = ? AND id = ?',
            )
            .bind(JSON.stringify(fields.scopes), JSON.stringify(fields.servers), fields.profile, at, orgId, policyId),
        ],
        {
          guard: { sql: 'EXISTS (SELECT 1 FROM ema_policies WHERE org_id = ? AND id = ?)', params: [orgId, policyId] },
          applied: (results) => batchChanges(results[0]) > 0,
          detail: { policy: policyId, role: current.role, revoked },
        },
      );
      // Deleted meanwhile: nothing was updated or recorded.
      if (batchChanges(updated) === 0) return null;
      return { policy: { ...next, ...fields, updatedAt: at }, revoked };
    },

    /**
     * Delete a role's policy; its links stay but grant nothing, and their live grants end first.
     * `commit` lets the caller commit audit evidence with the delete, guarded on the policy existing
     * before it.
     */
    async deletePolicy(
      owner: string,
      orgId: string,
      policyId: string,
      commit: ChangeCommit = plainCommit(db),
    ): Promise<{ removed: boolean; revoked: number }> {
      if (!(await ownedOrg(owner, orgId))) return { removed: false, revoked: 0 };
      const current = await db
        .prepare('SELECT role FROM ema_policies WHERE org_id = ? AND id = ?')
        .bind(orgId, policyId)
        .first<{ role: string }>();
      if (!current) return { removed: false, revoked: 0 };
      const revoked = await revokeNow(
        'org_id = ? AND link_id IN (SELECT id FROM ema_links WHERE org_id = ? AND role = ?)',
        [orgId, orgId, current.role],
        'policy_changed',
      );
      const [deleted] = await commit(
        [db.prepare('DELETE FROM ema_policies WHERE org_id = ? AND id = ?').bind(orgId, policyId)],
        {
          guard: { sql: 'EXISTS (SELECT 1 FROM ema_policies WHERE org_id = ? AND id = ?)', params: [orgId, policyId] },
          before: true,
          applied: (results) => batchChanges(results[0]) > 0,
          detail: { policy: policyId, revoked },
        },
      );
      return { removed: batchChanges(deleted) > 0, revoked };
    },

    /**
     * Declare a pending link of an enterprise subject of one of the organization's issuers, with a
     * role that has a policy. It grants nothing until the AgentKit user redeems its code.
     */
    async createLink(
      owner: string,
      orgId: string,
      input: { issuerId: string; enterpriseSubject: string; role: string },
      code: { hash: string; expiresAt: number },
    ): Promise<EmaWrite<EmaLink>> {
      if (!(await ownedOrg(owner, orgId))) return { ok: false, reason: 'not_found' };
      const refs = await db
        .prepare(
          `SELECT (SELECT 1 FROM ema_issuers WHERE org_id = ? AND id = ?) AS issuer,
                  (SELECT 1 FROM ema_policies WHERE org_id = ? AND role = ?) AS role`,
        )
        .bind(orgId, input.issuerId, orgId, input.role)
        .first<{ issuer: number | null; role: number | null }>();
      if (!refs?.issuer) return { ok: false, reason: 'not_found' };
      if (!refs.role) return { ok: false, reason: 'unknown_role' };
      const at = now();
      try {
        const row = await db
          .prepare(
            `INSERT INTO ema_links (id, org_id, issuer_id, enterprise_subject, role, agentkit_subject, status,
               code_hash, code_expires_at, created_at, updated_at, confirmed_at)
             SELECT ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, ?, ?, NULL
             WHERE (SELECT COUNT(*) FROM ema_links WHERE org_id = ?) < ?
             RETURNING *`,
          )
          .bind(
            crypto.randomUUID(),
            orgId,
            input.issuerId,
            input.enterpriseSubject,
            input.role,
            code.hash,
            code.expiresAt,
            at,
            at,
            orgId,
            MAX_EMA_LINKS_PER_ORG,
          )
          .first<LinkRow>();
        return row ? { ok: true, value: toLink(row) } : { ok: false, reason: 'limit_reached' };
      } catch (error) {
        if (unique(error)) return { ok: false, reason: 'name_taken' };
        throw error;
      }
    },

    async listLinks(
      owner: string,
      orgId: string,
      page: Page,
    ): Promise<{ items: EmaLink[]; nextOffset: number | null } | null> {
      if (!(await ownedOrg(owner, orgId))) return null;
      const { results } = await db
        .prepare('SELECT * FROM ema_links WHERE org_id = ? ORDER BY created_at, id LIMIT ? OFFSET ?')
        .bind(orgId, page.limit + 1, page.offset)
        .all<LinkRow>();
      return {
        items: results.slice(0, page.limit).map(toLink),
        nextOffset: results.length > page.limit ? page.offset + page.limit : null,
      };
    },

    /** Membership change: move a link to another role; its live grants end. */
    async updateLinkRole(
      owner: string,
      orgId: string,
      linkId: string,
      role: string,
    ): Promise<EmaWrite<{ link: EmaLink; revoked: number }>> {
      if (!(await ownedOrg(owner, orgId))) return { ok: false, reason: 'not_found' };
      const known = await db
        .prepare('SELECT 1 AS ok FROM ema_policies WHERE org_id = ? AND role = ?')
        .bind(orgId, role)
        .first();
      if (!known) return { ok: false, reason: 'unknown_role' };
      const revoked = await revokeNow('org_id = ? AND link_id = ?', [orgId, linkId], 'membership_changed');
      const updated = await db
        .prepare('UPDATE ema_links SET role = ?, updated_at = ? WHERE org_id = ? AND id = ? RETURNING *')
        .bind(role, now(), orgId, linkId)
        .first<LinkRow>();
      if (!updated) return { ok: false, reason: 'not_found' };
      return { ok: true, value: { link: toLink(updated), revoked } };
    },

    /** Remove a link (the admin side of unlinking); its live grants end. */
    async deleteLink(owner: string, orgId: string, linkId: string): Promise<{ removed: boolean; revoked: number }> {
      if (!(await ownedOrg(owner, orgId))) return { removed: false, revoked: 0 };
      return removeLink('org_id = ? AND id = ?', [orgId, linkId]);
    },

    /** What confirming a pending link with this code hash would consent to, or null for no such code. */
    async previewLink(codeHash: string): Promise<ConsentOffer | null> {
      return offer("l.code_hash = ? AND l.status = 'pending' AND l.code_expires_at > ?", [codeHash, now()]);
    },

    /**
     * Confirm a pending link with its one-time code, binding it to the redeeming AgentKit user and
     * recording `consent` (the offer the person saw) as what they agreed to. The statement matches
     * only while the role's policy still is exactly that offer, and clears the code, so a code is
     * redeemed once and never for a policy the person was not shown. Null when nothing matched.
     */
    async confirmLink(codeHash: string, agentkitSubject: string, consent: ConsentOffer): Promise<EmaLink | null> {
      const at = now();
      const row = await db
        .prepare(
          `UPDATE ema_links SET agentkit_subject = ?, status = 'active', code_hash = NULL, code_expires_at = NULL,
             confirmed_at = ?, updated_at = ?, consented_scopes = ?, consented_servers = ?, consented_profile = ?
           WHERE id = ? AND code_hash = ? AND status = 'pending' AND code_expires_at > ? AND ${OFFER_STILL_CURRENT}
           RETURNING *`,
        )
        .bind(agentkitSubject, at, at, ...consentValues(consent), consent.linkId, codeHash, at, ...offerMatch(consent))
        .first<LinkRow>();
      return row ? toLink(row) : null;
    },

    /**
     * The links an AgentKit user confirmed, newest first (at most 100), each with what its role's
     * current policy offers (null when the role has no policy), so the person can tell whether the
     * organization changed it since they consented.
     */
    async listLinksOf(agentkitSubject: string): Promise<{ link: EmaLink; offer: ConsentOffer | null }[]> {
      const { results } = await db
        .prepare(
          `SELECT l.*, o.name AS o_name, p.scopes AS p_scopes, p.servers AS p_servers, p.profile AS p_profile,
                  p.updated_at AS p_updated_at
           FROM ema_links l JOIN ema_orgs o ON o.id = l.org_id
             LEFT JOIN ema_policies p ON p.org_id = l.org_id AND p.role = l.role
           WHERE l.agentkit_subject = ? ORDER BY l.confirmed_at DESC, l.id LIMIT 100`,
        )
        .bind(agentkitSubject)
        .all<LinkRow & OfferColumns & { o_name: string; p_updated_at: number | null }>();
      return results.map((row) => ({
        link: toLink(row),
        offer:
          row.p_updated_at === null
            ? null
            : toOffer({ ...row, link_id: row.id, org_name: row.o_name, p_updated_at: row.p_updated_at }),
      }));
    },

    /** What consenting again to an active link of the user's would record, or null for no such link or policy. */
    async consentOffer(agentkitSubject: string, linkId: string): Promise<ConsentOffer | null> {
      return offer("l.agentkit_subject = ? AND l.id = ? AND l.status = 'active'", [agentkitSubject, linkId]);
    },

    /**
     * Record that the linked user consents to `consent`, their link's role's current policy. Matches
     * only while the policy still is exactly that offer. The link's `updated_at` is left alone: the
     * effective policy (the role's policy narrowed to the consent) can only grow here, so live grants
     * need not end. Null when nothing matched.
     */
    async consentOwn(agentkitSubject: string, consent: ConsentOffer): Promise<EmaLink | null> {
      const row = await db
        .prepare(
          `UPDATE ema_links SET consented_scopes = ?, consented_servers = ?, consented_profile = ?
           WHERE agentkit_subject = ? AND id = ? AND status = 'active' AND ${OFFER_STILL_CURRENT}
           RETURNING *`,
        )
        .bind(...consentValues(consent), agentkitSubject, consent.linkId, ...offerMatch(consent))
        .first<LinkRow>();
      return row ? toLink(row) : null;
    },

    /** The user side of unlinking: an AgentKit user removes a link bound to them. */
    async unlinkOwn(
      agentkitSubject: string,
      linkId: string,
    ): Promise<{ removed: boolean; revoked: number; orgId?: string }> {
      const row = await db
        .prepare('SELECT org_id FROM ema_links WHERE agentkit_subject = ? AND id = ?')
        .bind(agentkitSubject, linkId)
        .first<{ org_id: string }>();
      if (!row) return { removed: false, revoked: 0 };
      return { ...(await removeLink('agentkit_subject = ? AND id = ?', [agentkitSubject, linkId])), orgId: row.org_id };
    },

    async listGrants(
      owner: string,
      orgId: string,
      page: Page,
    ): Promise<{ items: EmaGrant[]; nextOffset: number | null } | null> {
      if (!(await ownedOrg(owner, orgId))) return null;
      const { results } = await db
        .prepare('SELECT * FROM ema_grants WHERE org_id = ? ORDER BY issued_at DESC, id LIMIT ? OFFSET ?')
        .bind(orgId, page.limit + 1, page.offset)
        .all<GrantRow>();
      return {
        items: results.slice(0, page.limit).map(toGrant),
        nextOffset: results.length > page.limit ? page.offset + page.limit : null,
      };
    },

    /** Revoke one grant now. False when the organization has no such live grant. */
    async revokeGrant(owner: string, orgId: string, grantId: string): Promise<boolean> {
      if (!(await ownedOrg(owner, orgId))) return false;
      const result = await revoke('org_id = ? AND id = ?', [orgId, grantId], 'admin_revoked').run();
      return result.meta.changes > 0;
    },

    // Token endpoint and resource server side.

    /** The organization trusting `issuer` with `tenant` (empty for a single-tenant issuer). */
    async findTrustedIssuer(issuer: string, tenant: string): Promise<TrustedIssuer | null> {
      const row = await db
        .prepare(
          `SELECT i.*, o.owner AS org_owner, o.name AS org_name, o.audience AS org_audience,
                  o.disabled_at AS org_disabled_at, o.created_at AS org_created_at, o.updated_at AS org_updated_at
           FROM ema_issuers i JOIN ema_orgs o ON o.id = i.org_id
           WHERE i.issuer = ? AND i.tenant = ?`,
        )
        .bind(issuer, tenant)
        .first<
          IssuerRow & {
            org_owner: string;
            org_name: string;
            org_audience: string;
            org_disabled_at: number | null;
            org_created_at: number;
            org_updated_at: number;
          }
        >();
      if (!row) return null;
      return {
        owner: row.org_owner,
        issuer: toIssuer(row),
        org: {
          id: row.org_id,
          name: row.org_name,
          audience: row.org_audience,
          disabledAt: row.org_disabled_at,
          createdAt: row.org_created_at,
          updatedAt: row.org_updated_at,
        },
      };
    },

    /**
     * Every registered client with this client ID, across organizations (a client ID is unique only
     * within its organization), with its stored secret hash, for authenticating a token request
     * before anything else is looked up.
     */
    /**
     * The client a presented ID and secret hash name. Secrets are random values the gateway generated,
     * so the hash names at most one client; matching it in the query means another organization
     * registering the same client ID can never crowd the right client out of a candidate list.
     */
    async findClient(clientId: string, secretHash: string): Promise<ClientCandidate | null> {
      const row = await db
        .prepare(
          `SELECT c.org_id, c.secret_hash, c.updated_at, o.owner FROM ema_clients c JOIN ema_orgs o ON o.id = c.org_id
           WHERE c.client_id = ? AND c.secret_hash = ?`,
        )
        .bind(clientId, secretHash)
        .first<{ org_id: string; secret_hash: string; updated_at: number; owner: string }>();
      return row
        ? { orgId: row.org_id, owner: row.owner, secretHash: row.secret_hash, updatedAt: row.updated_at }
        : null;
    },

    /** Up to a bounded number of clients registered under a client ID, oldest first, to audit a refusal. */
    async findClients(clientId: string): Promise<ClientCandidate[]> {
      const { results } = await db
        .prepare(
          `SELECT c.org_id, c.secret_hash, c.updated_at, o.owner FROM ema_clients c JOIN ema_orgs o ON o.id = c.org_id
           WHERE c.client_id = ? ORDER BY c.created_at, c.id LIMIT ?`,
        )
        .bind(clientId, MAX_CLIENT_CANDIDATES)
        .all<{ org_id: string; secret_hash: string; updated_at: number; owner: string }>();
      return results.map((row) => ({
        orgId: row.org_id,
        owner: row.owner,
        secretHash: row.secret_hash,
        updatedAt: row.updated_at,
      }));
    },

    /** The active link of an enterprise subject under one issuer, with its role's policy. */
    async findLinkedIdentity(
      orgId: string,
      issuerId: string,
      enterpriseSubject: string,
    ): Promise<LinkedIdentity | 'not_linked' | 'no_policy'> {
      const row = await db
        .prepare(
          `SELECT l.*, p.id AS p_id, p.role AS p_role, p.scopes AS p_scopes, p.servers AS p_servers,
                  p.profile AS p_profile, p.created_at AS p_created_at, p.updated_at AS p_updated_at
           FROM ema_links l LEFT JOIN ema_policies p ON p.org_id = l.org_id AND p.role = l.role
           WHERE l.org_id = ? AND l.issuer_id = ? AND l.enterprise_subject = ?`,
        )
        .bind(orgId, issuerId, enterpriseSubject)
        .first<
          LinkRow & {
            p_id: string | null;
            p_role: string;
            p_scopes: string;
            p_servers: string;
            p_profile: string | null;
            p_created_at: number;
            p_updated_at: number;
          }
        >();
      if (row?.status !== 'active' || row.agentkit_subject === null) return 'not_linked';
      if (row.p_id === null) return 'no_policy';
      const link = toLink(row) as EmaLink & { agentkitSubject: string };
      return {
        link,
        policy: toPolicy({
          id: row.p_id,
          org_id: row.org_id,
          role: row.p_role,
          scopes: row.p_scopes,
          servers: row.p_servers,
          profile: row.p_profile,
          created_at: row.p_created_at,
          updated_at: row.p_updated_at,
        }),
      };
    },

    /**
     * Record a grant for an accepted ID-JAG, consuming its identifier: `replay` (issuer identifier,
     * tenant, jti) is recorded in `ema_jti_replay` in the same batch, so a replayed ID-JAG is refused
     * (`replayed`) even after its issuer or organization was removed and added again. Replay records
     * and grants whose retention ended are purged in the same batch, bounded. The grant row is written
     * only while every row it depends on is still unchanged since strictly before its `issued_at`
     * (`changed` otherwise), the same test `findLiveGrant` applies, so a change racing the issuance
     * is caught in the database itself, whatever the clocks of the instances involved.
     */
    async insertGrant(
      grant: Omit<EmaGrant, 'revokedAt' | 'revokedReason'> & {
        jti: string;
        tokenHash: string;
        replay: ReplayKey;
        /** Each row's `updated_at` as the token endpoint read it; the grant is stored only if all are unchanged. */
        observed: ObservedRows;
      },
    ): Promise<'ok' | 'replayed' | 'changed'> {
      const at = now();
      try {
        const results = await db.batch([
          db
            .prepare(
              `DELETE FROM ema_grants WHERE id IN (SELECT id FROM ema_grants WHERE org_id = ? AND expires_at < ? LIMIT 50)`,
            )
            .bind(grant.orgId, at - EMA_GRANT_RETENTION_MS),
          db
            .prepare(
              'DELETE FROM ema_jti_replay WHERE rowid IN (SELECT rowid FROM ema_jti_replay WHERE expires_at < ? LIMIT 50)',
            )
            .bind(at),
          db
            .prepare('INSERT INTO ema_jti_replay (issuer, tenant, jti, expires_at) VALUES (?, ?, ?, ?)')
            .bind(grant.replay.issuer, grant.replay.tenant, grant.replay.jti, grant.replay.expiresAt),
          // Each row must be exactly as it was read (so a change racing the issuance refuses it, whatever
          // the clocks of the instances that wrote it) and older than the issue time (which the resource
          // server checks on every request).
          db
            .prepare(
              `INSERT INTO ema_grants (id, org_id, link_id, issuer_id, agentkit_subject, client_id, scopes, jti, token_hash,
                 issued_at, expires_at, revoked_at, revoked_reason)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL
               WHERE EXISTS (
                 SELECT 1 FROM ema_links l
                 JOIN ema_issuers i ON i.id = ? AND i.org_id = l.org_id AND i.updated_at = ? AND i.updated_at < ?
                 JOIN ema_clients c ON c.org_id = l.org_id AND c.client_id = ? AND c.updated_at = ? AND c.updated_at < ?
                 JOIN ema_policies p ON p.org_id = l.org_id AND p.role = l.role AND p.updated_at = ? AND p.updated_at < ?
                 JOIN ema_orgs o ON o.id = l.org_id AND o.disabled_at IS NULL AND o.updated_at = ? AND o.updated_at < ?
                 WHERE l.id = ? AND l.org_id = ? AND l.status = 'active' AND l.agentkit_subject = ?
                   AND l.updated_at = ? AND l.updated_at < ?
               )`,
            )
            .bind(
              grant.id,
              grant.orgId,
              grant.linkId,
              grant.issuerId,
              grant.agentkitSubject,
              grant.clientId,
              JSON.stringify(grant.scopes),
              grant.jti,
              grant.tokenHash,
              grant.issuedAt,
              grant.expiresAt,
              grant.issuerId,
              grant.observed.issuer,
              grant.issuedAt,
              grant.clientId,
              grant.observed.client,
              grant.issuedAt,
              grant.observed.policy,
              grant.issuedAt,
              grant.observed.org,
              grant.issuedAt,
              grant.linkId,
              grant.orgId,
              grant.agentkitSubject,
              grant.observed.link,
              grant.issuedAt,
            ),
        ]);
        return batchChanges(results.at(-1)) === 0 ? 'changed' : 'ok';
      } catch (error) {
        if (unique(error)) return 'replayed';
        throw error;
      }
    },

    /**
     * The live grant behind an access token hash, in one query. Live means not revoked or expired,
     * its link still active and bound to the same AgentKit user, its issuer still trusted by the same
     * organization, its client still registered, its role's policy present, and its organization
     * enabled, each of those rows unchanged since strictly before the grant's `issued_at` (which the
     * token endpoint takes before its first read). So a change racing an issuance, disabling even when
     * re-enabled, and a client ID removed and registered again all end the grant.
     */
    async findLiveGrant(tokenHash: string): Promise<LiveGrant | null> {
      const at = now();
      const row = await db
        .prepare(
          `SELECT g.id, g.org_id, g.link_id, g.agentkit_subject, g.client_id, g.scopes, g.expires_at
           FROM ema_grants g
           ${LIVE_GRANT_JOINS}
           WHERE g.token_hash = ? AND g.revoked_at IS NULL AND g.expires_at > ?`,
        )
        .bind(tokenHash, at)
        .first<{
          id: string;
          org_id: string;
          link_id: string;
          agentkit_subject: string;
          client_id: string;
          scopes: string;
          expires_at: number;
        }>();
      if (!row) return null;
      return {
        grantId: row.id,
        orgId: row.org_id,
        linkId: row.link_id,
        agentkitSubject: row.agentkit_subject,
        clientId: row.client_id,
        scopes: stringList(row.scopes),
        expiresAt: row.expires_at,
      };
    },

    /**
     * Whether the grant `grantId` of `agentkitSubject` is still live, by the same test as
     * {@link findLiveGrant}. Work that outlives one verification (a workflow run's later steps)
     * asks it again, so a grant revoked, or a link, issuer, client, policy or organization changed,
     * after the token was verified stops that work too.
     */
    async grantLive(grantId: string, agentkitSubject: string): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT 1 AS live
           FROM ema_grants g
           ${LIVE_GRANT_JOINS}
           WHERE g.id = ? AND g.agentkit_subject = ? AND g.revoked_at IS NULL AND g.expires_at > ?`,
        )
        .bind(grantId, agentkitSubject, now())
        .first<{ live: number }>();
      return row !== null;
    },

    /**
     * The effective policy of an enterprise principal's grant, for narrowing what its requests reach:
     * its link's role's current policy narrowed to what the linked person consented to.
     */
    async grantPolicy(orgId: string, linkId: string): Promise<ConsentedPolicy | null> {
      const row = await db
        .prepare(
          `SELECT p.*, l.consented_scopes, l.consented_servers, l.consented_profile
           FROM ema_links l JOIN ema_policies p ON p.org_id = l.org_id AND p.role = l.role
           WHERE l.org_id = ? AND l.id = ? AND l.status = 'active'`,
        )
        .bind(orgId, linkId)
        .first<PolicyRow & Pick<LinkRow, 'consented_scopes' | 'consented_servers' | 'consented_profile'>>();
      return row ? consentedPolicy(toPolicy(row), consentOf(row)) : null;
    },
  };

  /** Delete the link `where` selects (scoped by its caller) and end its live grants. */
  async function removeLink(where: string, values: string[]): Promise<{ removed: boolean; revoked: number }> {
    const revoked = await revokeNow(`link_id IN (SELECT id FROM ema_links WHERE ${where})`, values, 'unlinked');
    const deleted = (
      await db
        .prepare(`DELETE FROM ema_links WHERE ${where}`)
        .bind(...values)
        .run()
    ).meta.changes;
    return { removed: deleted > 0, revoked };
  }
}

export type EmaStore = ReturnType<typeof createEmaStore>;

/** Link status values, for documentation. */
export const EMA_LINK_STATUSES: readonly EmaLinkStatus[] = ['pending', 'active'];
