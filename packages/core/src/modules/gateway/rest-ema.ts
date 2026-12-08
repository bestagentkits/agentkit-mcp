import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { durableCommit } from '../../audit/audit.js';
import type { EmaConfig } from '../../config.js';
import {
  DEFAULT_EMA_ALGORITHMS,
  EMA_ALGORITHMS,
  EMA_LINK_CODE_TTL_MS,
  EMA_NAME,
  EMA_POLICY_SCOPES,
  type EmaClient,
  type EmaGrant,
  type EmaIssuer,
  type EmaLink,
  type EmaOrg,
  type EmaPolicy,
  MAX_EMA_CLIENTS_PER_ORG,
  MAX_EMA_ISSUERS_PER_ORG,
  MAX_EMA_LINKS_PER_ORG,
  MAX_EMA_ORGS_PER_ADMIN,
  MAX_EMA_POLICIES_PER_ORG,
  MAX_EMA_SERVERS_PER_POLICY,
} from '../../enterprise/ema-model.js';
import type { ConsentOffer, EmaWriteFailure } from '../../enterprise/ema-store.js';
import { hashSecret, mintSecret } from '../../enterprise/ema-tokens.js';
import type { EnterpriseRuntime } from './context.js';
import { PROFILE_NAME } from './profile-store.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, readBody } from './rest-helpers.js';

/**
 * The Enterprise-Managed Authorization management API, mounted only with `EMA_ENABLED` on, behind
 * the management API's gate (`mcp:manage`, separation of duties, the mutation rate limit):
 * - organization routes (`/ema/orgs/...`) for the configured `EMA_ADMIN_SUBJECTS`, each acting only
 *   on organizations that admin created: trusted issuers, registered clients, role policies, links
 *   and grants;
 * - account routes (`/ema/links...`) for any AgentKit user signed in as themselves: preview what a
 *   one-time code would link and consent to, confirm it (recording that consent), list the links bound
 *   to them with what each role offers now, consent again after the organization widened a role, and
 *   unlink.
 * Every change and every revocation it causes is audited. Secrets (client secrets, link codes) are
 * returned once, at creation, and stored only as hashes.
 */

/** Prefix of a client secret the gateway mints for an organization's registered client. */
export const EMA_CLIENT_SECRET_PREFIX = 'akemacs_';
/** Prefix of a one-time link confirmation code. */
export const EMA_LINK_CODE_PREFIX = 'akemalc_';
const LINK_CODE = new RegExp(`^${EMA_LINK_CODE_PREFIX}[A-Za-z0-9_-]{43}$`);

const Printable = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[\x21-\x7e]+$/);
const Id = z.string().min(1).max(64);

/** An absolute `https:` URL without credentials or fragment. */
const HttpsUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
    } catch {
      return false;
    }
  }, 'must be an https URL without credentials or fragment');

/** An `https:` origin, exactly as `URL.origin` writes it (no path, no trailing slash). */
const HttpsOrigin = z
  .string()
  .max(512)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.origin === value;
    } catch {
      return false;
    }
  }, 'must be an https origin such as https://mcp.example.com');

const RoleName = z.string().regex(EMA_NAME);
const PolicyScopes = z.array(z.enum(EMA_POLICY_SCOPES)).min(1).max(EMA_POLICY_SCOPES.length);
const PolicyServers = z.array(HttpsOrigin).max(MAX_EMA_SERVERS_PER_POLICY);
const ProfileRef = z.string().regex(PROFILE_NAME).nullable();

export const NewEmaOrgBody = z
  .object({
    name: z.string().regex(EMA_NAME),
    audience: z.string().max(2048).optional(),
  })
  .strict();

export const EmaOrgPatch = z.object({ disabled: z.boolean() }).strict();

export const NewEmaIssuerBody = z
  .object({
    issuer: HttpsUrl,
    tenant: Printable(128).optional(),
    jwksUrl: HttpsUrl,
    algorithms: z.array(z.enum(EMA_ALGORITHMS)).min(1).max(EMA_ALGORITHMS.length).optional(),
  })
  .strict();

export const RotateEmaIssuerBody = z.object({ jwksUrl: HttpsUrl.optional() }).strict();

export const NewEmaClientBody = z.object({ clientId: Printable(255) }).strict();

export const NewEmaPolicyBody = z
  .object({
    role: RoleName,
    scopes: PolicyScopes,
    servers: PolicyServers,
    profile: ProfileRef.default(null),
  })
  .strict();

export const EmaPolicyPatch = z
  .object({ scopes: PolicyScopes.optional(), servers: PolicyServers.optional(), profile: ProfileRef.optional() })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'nothing to update');

export const NewEmaLinkBody = z.object({ issuerId: Id, enterpriseSubject: Printable(255), role: RoleName }).strict();

export const EmaLinkPatch = z.object({ role: RoleName }).strict();

const LinkCode = z.string().max(64);

/**
 * What the person agrees to, echoed from the preview (or the link list's `offered`): consent is
 * recorded only when it is exactly the role's current policy, so nothing is agreed to unseen.
 */
export const EmaConsentBody = z
  .object({
    scopes: z.array(z.string().max(64)).max(EMA_POLICY_SCOPES.length),
    servers: z.array(z.string().max(512)).max(MAX_EMA_SERVERS_PER_POLICY),
    profile: z.string().max(64).nullable(),
  })
  .strict();

export const PreviewEmaLinkBody = z.object({ code: LinkCode }).strict();

export const ConfirmEmaLinkBody = z.object({ code: LinkCode, consent: EmaConsentBody }).strict();

export const ConsentEmaLinkBody = z.object({ consent: EmaConsentBody }).strict();

const unique = (items: readonly string[]) => [...new Set(items)];

export const orgView = (org: EmaOrg) => ({ ...org });
export const issuerView = (issuer: EmaIssuer) => ({ ...issuer });
export const clientView = (client: EmaClient) => ({ ...client });
export const policyView = (policy: EmaPolicy) => ({ ...policy });
export const linkView = (link: EmaLink) => ({ ...link });
export const grantView = (grant: EmaGrant) => ({ ...grant });
/** What a person consents to: the organization, the role and that role's current policy. */
export const consentView = (offer: ConsentOffer) => ({
  organization: offer.organization,
  role: offer.role,
  scopes: offer.scopes,
  servers: offer.servers,
  profile: offer.profile,
});

/** Whether the consent a person echoed is exactly the offer (order of the lists aside). */
function sameConsent(echoed: z.infer<typeof EmaConsentBody>, offer: ConsentOffer): boolean {
  const sameSet = (a: readonly string[], b: readonly string[]) =>
    new Set(a).size === new Set(b).size && a.every((item) => b.includes(item));
  return (
    sameSet(echoed.scopes, offer.scopes) && sameSet(echoed.servers, offer.servers) && echoed.profile === offer.profile
  );
}

const WRITE_FAILURES: Record<EmaWriteFailure, [404 | 409, string]> = {
  not_found: [404, 'No such organization, issuer or link'],
  limit_reached: [409, 'The organization already holds the most entries of this kind; remove one first'],
  name_taken: [409, 'An entry with this name already exists'],
  issuer_taken: [409, 'Another organization on this gateway already trusts this issuer and tenant'],
  unknown_role: [409, 'The organization has no policy for this role; create the policy first'],
};

function writeFailure(c: ApiContext, reason: EmaWriteFailure, names: Partial<Record<EmaWriteFailure, string>> = {}) {
  const [status, message] = WRITE_FAILURES[reason];
  return apiError(c, status, reason, names[reason] ?? message);
}

function enterpriseOf(c: ApiContext): EnterpriseRuntime | Response {
  return c.var.gateway.enterprise ?? apiError(c, 404, 'not_found', 'No such route');
}

/**
 * The enterprise runtime when the caller is a configured EMA admin signed in as themselves (never a
 * delegated, service or enterprise principal), else a 403 Response. A refused change is audited.
 */
async function adminOf(c: ApiContext, ema: EmaConfig, action: string): Promise<EnterpriseRuntime | Response> {
  const enterprise = enterpriseOf(c);
  if (enterprise instanceof Response) return enterprise;
  const { principal } = c.var;
  if (principal.kind === 'user' && ema.adminSubjects.includes(principal.subject)) return enterprise;
  if (c.req.method !== 'GET') {
    await c.var.gateway.audit.record(principal, {
      action,
      outcome: 'denied',
      detail: { reason: 'principal_not_allowed' },
    });
  }
  return apiError(
    c,
    403,
    'principal_not_allowed',
    'Only an enterprise admin named in EMA_ADMIN_SUBJECTS, signed in with their own AgentKit account, manages organizations',
  );
}

/** Register the routes on the management API sub-app. */
export function registerEmaRoutes(api: Hono<ApiEnv>, ema: EmaConfig): void {
  const audit = (
    c: ApiContext,
    action: string,
    target: string,
    detail: Record<string, string | number | boolean | null> = {},
  ) => c.var.gateway.audit.record(c.var.principal, { action, outcome: 'success', target, detail });
  const owner = (c: ApiContext) => c.var.principal.subject;
  /** Commits a change with its audit row (fail closed); the store adds the facts it knows to `detail`. */
  const durably = (c: ApiContext, action: string, target: string) =>
    durableCommit(c.var.gateway.db, c.var.gateway.audit, c.var.principal, { action, outcome: 'success', target });

  // Organizations.
  api.get('/ema/orgs', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.org.list');
    if (enterprise instanceof Response) return enterprise;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const result = await enterprise.store.listOrgs(owner(c), page);
    return c.json({ items: result.items.map(orgView), nextOffset: result.nextOffset });
  });

  api.post('/ema/orgs', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.org.create');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, NewEmaOrgBody);
    if (body instanceof Response) return body;
    // The audience every ID-JAG for this organization must carry is this gateway's EMA issuer; a
    // value copied from another instance is refused instead of silently never matching.
    if (body.audience !== undefined && body.audience !== ema.issuer) {
      return apiError(c, 400, 'invalid_request', `audience must be this gateway's EMA issuer, ${ema.issuer}`);
    }
    const created = await enterprise.store.createOrg(owner(c), body.name, ema.issuer);
    if (!created.ok) {
      return writeFailure(c, created.reason, {
        name_taken: 'You already have an organization with this name',
        limit_reached: `You already have ${MAX_EMA_ORGS_PER_ADMIN} organizations, the most allowed; delete one first`,
      });
    }
    await audit(c, 'ema.org.create', `org:${created.value.id}`, { name: created.value.name });
    return c.json({ org: orgView(created.value) }, 201);
  });

  api.get('/ema/orgs/:orgId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.org.get');
    if (enterprise instanceof Response) return enterprise;
    const detail = await enterprise.store.getOrg(owner(c), c.req.param('orgId'));
    if (!detail) return apiError(c, 404, 'not_found', 'No such organization');
    return c.json({
      org: orgView(detail.org),
      issuers: detail.issuers.map(issuerView),
      clients: detail.clients.map(clientView),
      policies: detail.policies.map(policyView),
    });
  });

  api.patch('/ema/orgs/:orgId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.org.update');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, EmaOrgPatch);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const result = await enterprise.store.setOrgDisabled(owner(c), orgId, body.disabled);
    if (!result) return apiError(c, 404, 'not_found', 'No such organization');
    await audit(c, body.disabled ? 'ema.org.disable' : 'ema.org.enable', `org:${orgId}`, {
      revoked: result.revoked,
    });
    return c.json({ org: orgView(result.org), revoked: result.revoked });
  });

  api.delete('/ema/orgs/:orgId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.org.delete');
    if (enterprise instanceof Response) return enterprise;
    const orgId = c.req.param('orgId');
    const result = await enterprise.store.deleteOrg(owner(c), orgId);
    if (!result.deleted) return apiError(c, 404, 'not_found', 'No such organization');
    await audit(c, 'ema.org.delete', `org:${orgId}`, { revoked: result.revoked });
    return c.json({ deleted: true, revoked: result.revoked });
  });

  // Trusted issuers.
  api.post('/ema/orgs/:orgId/issuers', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.issuer.add');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, NewEmaIssuerBody);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const added = await enterprise.store.addIssuer(owner(c), orgId, {
      issuer: body.issuer,
      tenant: body.tenant ?? '',
      jwksUrl: body.jwksUrl,
      algorithms: unique(body.algorithms ?? DEFAULT_EMA_ALGORITHMS) as typeof DEFAULT_EMA_ALGORITHMS,
    });
    if (!added.ok) {
      return writeFailure(c, added.reason, {
        not_found: 'No such organization',
        limit_reached: `The organization already trusts ${MAX_EMA_ISSUERS_PER_ORG} issuers, the most allowed`,
      });
    }
    await audit(c, 'ema.issuer.add', `org:${orgId}`, { issuer: added.value.id });
    return c.json({ issuer: issuerView(added.value) }, 201);
  });

  api.delete('/ema/orgs/:orgId/issuers/:issuerId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.issuer.remove');
    if (enterprise instanceof Response) return enterprise;
    const orgId = c.req.param('orgId');
    const issuerId = c.req.param('issuerId');
    const issuer = await enterprise.store.getIssuer(owner(c), orgId, issuerId);
    const result = await enterprise.store.removeIssuer(owner(c), orgId, issuerId);
    if (!result.removed) return apiError(c, 404, 'not_found', 'No such issuer');
    if (issuer) enterprise.keys.invalidate(issuer.jwksUrl);
    await audit(c, 'ema.issuer.remove', `org:${orgId}`, { issuer: issuerId, revoked: result.revoked });
    return c.json({ removed: true, revoked: result.revoked });
  });

  api.post('/ema/orgs/:orgId/issuers/:issuerId/rotate', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.issuer.rotate');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, RotateEmaIssuerBody);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const issuerId = c.req.param('issuerId');
    const before = await enterprise.store.getIssuer(owner(c), orgId, issuerId);
    const result = await enterprise.store.rotateIssuer(owner(c), orgId, issuerId, body.jwksUrl);
    if (!before || !result) return apiError(c, 404, 'not_found', 'No such issuer');
    // The next ID-JAG fetches the key set again, whatever the cache held.
    enterprise.keys.invalidate(before.jwksUrl);
    enterprise.keys.invalidate(result.issuer.jwksUrl);
    await audit(c, 'ema.issuer.rotate', `org:${orgId}`, {
      issuer: issuerId,
      jwksChanged: before.jwksUrl !== result.issuer.jwksUrl,
      revoked: result.revoked,
    });
    return c.json({ issuer: issuerView(result.issuer), revoked: result.revoked });
  });

  // Registered clients.
  api.post('/ema/orgs/:orgId/clients', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.client.add');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, NewEmaClientBody);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const secret = mintSecret(EMA_CLIENT_SECRET_PREFIX);
    const added = await enterprise.store.addClient(owner(c), orgId, body.clientId, await hashSecret(secret));
    if (!added.ok) {
      return writeFailure(c, added.reason, {
        not_found: 'No such organization',
        name_taken: 'The organization already registered this client ID',
        limit_reached: `The organization already registered ${MAX_EMA_CLIENTS_PER_ORG} clients, the most allowed`,
      });
    }
    await audit(c, 'ema.client.add', `org:${orgId}`, { client: added.value.id, clientId: added.value.clientId });
    c.header('Cache-Control', 'no-store');
    return c.json({ client: clientView(added.value), clientSecret: secret }, 201);
  });

  api.delete('/ema/orgs/:orgId/clients/:clientId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.client.remove');
    if (enterprise instanceof Response) return enterprise;
    const orgId = c.req.param('orgId');
    const id = c.req.param('clientId');
    const result = await enterprise.store.removeClient(owner(c), orgId, id);
    if (!result.removed) return apiError(c, 404, 'not_found', 'No such client');
    await audit(c, 'ema.client.remove', `org:${orgId}`, { client: id, revoked: result.revoked });
    return c.json({ removed: true, revoked: result.revoked });
  });

  // Role policies.
  api.post('/ema/orgs/:orgId/policies', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.policy.create');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, NewEmaPolicyBody);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const created = await enterprise.store.createPolicy(
      owner(c),
      orgId,
      {
        role: body.role,
        scopes: unique(body.scopes),
        servers: unique(body.servers),
        profile: body.profile,
      },
      durably(c, 'ema.policy.create', `org:${orgId}`),
    );
    if (!created.ok) {
      return writeFailure(c, created.reason, {
        not_found: 'No such organization',
        name_taken: 'The organization already has a policy for this role',
        limit_reached: `The organization already has ${MAX_EMA_POLICIES_PER_ORG} policies, the most allowed`,
      });
    }
    return c.json({ policy: policyView(created.value) }, 201);
  });

  api.patch('/ema/orgs/:orgId/policies/:policyId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.policy.update');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, EmaPolicyPatch);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const policyId = c.req.param('policyId');
    const result = await enterprise.store.updatePolicy(
      owner(c),
      orgId,
      policyId,
      {
        ...(body.scopes ? { scopes: unique(body.scopes) } : {}),
        ...(body.servers ? { servers: unique(body.servers) } : {}),
        ...(body.profile !== undefined ? { profile: body.profile } : {}),
      },
      durably(c, 'ema.policy.update', `org:${orgId}`),
    );
    if (!result) return apiError(c, 404, 'not_found', 'No such policy');
    return c.json({ policy: policyView(result.policy), revoked: result.revoked });
  });

  api.delete('/ema/orgs/:orgId/policies/:policyId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.policy.delete');
    if (enterprise instanceof Response) return enterprise;
    const orgId = c.req.param('orgId');
    const policyId = c.req.param('policyId');
    const result = await enterprise.store.deletePolicy(
      owner(c),
      orgId,
      policyId,
      durably(c, 'ema.policy.delete', `org:${orgId}`),
    );
    if (!result.removed) return apiError(c, 404, 'not_found', 'No such policy');
    return c.json({ removed: true, revoked: result.revoked });
  });

  // Links, the organization side.
  api.get('/ema/orgs/:orgId/links', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.link.list');
    if (enterprise instanceof Response) return enterprise;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const result = await enterprise.store.listLinks(owner(c), c.req.param('orgId'), page);
    if (!result) return apiError(c, 404, 'not_found', 'No such organization');
    return c.json({ items: result.items.map(linkView), nextOffset: result.nextOffset });
  });

  api.post('/ema/orgs/:orgId/links', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.link.create');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, NewEmaLinkBody);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const code = mintSecret(EMA_LINK_CODE_PREFIX);
    const expiresAt = c.var.gateway.now() + EMA_LINK_CODE_TTL_MS;
    const created = await enterprise.store.createLink(owner(c), orgId, body, {
      hash: await hashSecret(code),
      expiresAt,
    });
    if (!created.ok) {
      return writeFailure(c, created.reason, {
        not_found: 'No such organization or issuer',
        name_taken: 'This enterprise subject of this issuer already has a link; delete it first',
        limit_reached: `The organization already has ${MAX_EMA_LINKS_PER_ORG} links, the most allowed`,
      });
    }
    await audit(c, 'ema.link.create', `org:${orgId}`, { link: created.value.id, role: created.value.role });
    c.header('Cache-Control', 'no-store');
    // The code goes to the person out of band; they confirm it signed in with their own AgentKit account.
    return c.json({ link: linkView(created.value), linkCode: code, linkCodeExpiresAt: expiresAt }, 201);
  });

  api.patch('/ema/orgs/:orgId/links/:linkId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.link.update');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, EmaLinkPatch);
    if (body instanceof Response) return body;
    const orgId = c.req.param('orgId');
    const linkId = c.req.param('linkId');
    const result = await enterprise.store.updateLinkRole(owner(c), orgId, linkId, body.role);
    if (!result.ok) return writeFailure(c, result.reason, { not_found: 'No such link' });
    await audit(c, 'ema.link.update', `org:${orgId}`, { link: linkId, role: body.role, revoked: result.value.revoked });
    return c.json({ link: linkView(result.value.link), revoked: result.value.revoked });
  });

  api.delete('/ema/orgs/:orgId/links/:linkId', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.link.delete');
    if (enterprise instanceof Response) return enterprise;
    const orgId = c.req.param('orgId');
    const linkId = c.req.param('linkId');
    const result = await enterprise.store.deleteLink(owner(c), orgId, linkId);
    if (!result.removed) return apiError(c, 404, 'not_found', 'No such link');
    await audit(c, 'ema.link.delete', `org:${orgId}`, { link: linkId, revoked: result.revoked });
    return c.json({ removed: true, revoked: result.revoked });
  });

  // Grants.
  api.get('/ema/orgs/:orgId/grants', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.grant.list');
    if (enterprise instanceof Response) return enterprise;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const result = await enterprise.store.listGrants(owner(c), c.req.param('orgId'), page);
    if (!result) return apiError(c, 404, 'not_found', 'No such organization');
    return c.json({ items: result.items.map(grantView), nextOffset: result.nextOffset });
  });

  api.post('/ema/orgs/:orgId/grants/:grantId/revoke', async (c) => {
    const enterprise = await adminOf(c, ema, 'ema.grant.revoke');
    if (enterprise instanceof Response) return enterprise;
    const orgId = c.req.param('orgId');
    const grantId = c.req.param('grantId');
    if (!(await enterprise.store.revokeGrant(owner(c), orgId, grantId))) {
      return apiError(c, 404, 'not_found', 'No such live grant');
    }
    await audit(c, 'ema.grant.revoke', `org:${orgId}`, { grant: grantId });
    return c.json({ revoked: true });
  });

  // Links, the account side: any AgentKit user, for links bound to themselves.
  const personOnly = async (c: ApiContext, action: string): Promise<EnterpriseRuntime | Response> => {
    const enterprise = enterpriseOf(c);
    if (enterprise instanceof Response) return enterprise;
    if (c.var.principal.kind === 'user') return enterprise;
    if (c.req.method !== 'GET') {
      await c.var.gateway.audit.record(c.var.principal, {
        action,
        outcome: 'denied',
        detail: { reason: 'principal_not_allowed' },
      });
    }
    return apiError(
      c,
      403,
      'principal_not_allowed',
      'Sign in with your own AgentKit account to manage enterprise links',
    );
  };

  const invalidCode = async (c: ApiContext) => {
    await c.var.gateway.audit.record(c.var.principal, {
      action: 'ema.link.confirm',
      outcome: 'denied',
      detail: { reason: 'invalid_link_code' },
    });
    return apiError(
      c,
      400,
      'invalid_link_code',
      'The link code is unknown, expired or already used; ask your organization for a new one',
    );
  };
  const consentMismatch = (c: ApiContext) =>
    apiError(
      c,
      409,
      'consent_mismatch',
      "The organization's policy for this role is not what you consented to; review it again and consent to what it offers now",
    );

  // Read-only, but a POST so the one-time code never appears in a URL or an access log.
  api.post('/ema/links/preview', async (c) => {
    const enterprise = await personOnly(c, 'ema.link.preview');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, PreviewEmaLinkBody);
    if (body instanceof Response) return body;
    const offer = LINK_CODE.test(body.code) ? await enterprise.store.previewLink(await hashSecret(body.code)) : null;
    if (!offer) {
      return apiError(
        c,
        400,
        'invalid_link_code',
        'The link code is unknown, expired or already used; ask your organization for a new one',
      );
    }
    c.header('Cache-Control', 'no-store');
    return c.json({ consent: consentView(offer) });
  });

  api.post('/ema/links/confirm', async (c) => {
    const enterprise = await personOnly(c, 'ema.link.confirm');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, ConfirmEmaLinkBody);
    if (body instanceof Response) return body;
    if (!LINK_CODE.test(body.code)) return invalidCode(c);
    const codeHash = await hashSecret(body.code);
    const offer = await enterprise.store.previewLink(codeHash);
    if (!offer) return invalidCode(c);
    if (!sameConsent(body.consent, offer)) return consentMismatch(c);
    const link = await enterprise.store.confirmLink(codeHash, owner(c), offer);
    if (!link) {
      // The code was redeemed meanwhile, or the policy changed after it was read.
      return (await enterprise.store.previewLink(codeHash)) ? consentMismatch(c) : invalidCode(c);
    }
    await audit(c, 'ema.link.confirm', `org:${link.orgId}`, { link: link.id, role: link.role });
    return c.json({ link: linkView(link), consent: consentView(offer) });
  });

  api.get('/ema/links', async (c) => {
    const enterprise = await personOnly(c, 'ema.link.mine');
    if (enterprise instanceof Response) return enterprise;
    const links = await enterprise.store.listLinksOf(owner(c));
    return c.json({
      items: links.map(({ link, offer }) => ({ ...linkView(link), offered: offer ? consentView(offer) : null })),
    });
  });

  // Consent again to what the link's role offers now, after the organization widened it.
  api.post('/ema/links/:linkId/consent', async (c) => {
    const enterprise = await personOnly(c, 'ema.link.consent');
    if (enterprise instanceof Response) return enterprise;
    const body = await readBody(c, ConsentEmaLinkBody);
    if (body instanceof Response) return body;
    const linkId = c.req.param('linkId');
    const offer = await enterprise.store.consentOffer(owner(c), linkId);
    if (!offer) return apiError(c, 404, 'not_found', 'No such active link, or its role has no policy');
    if (!sameConsent(body.consent, offer)) return consentMismatch(c);
    const link = await enterprise.store.consentOwn(owner(c), offer);
    if (!link) return consentMismatch(c);
    await audit(c, 'ema.link.consent', `org:${link.orgId}`, {
      link: link.id,
      role: link.role,
      scopes: offer.scopes.join(' '),
      servers: offer.servers.length,
    });
    return c.json({ link: linkView(link), consent: consentView(offer) });
  });

  api.delete('/ema/links/:linkId', async (c) => {
    const enterprise = await personOnly(c, 'ema.link.unlink');
    if (enterprise instanceof Response) return enterprise;
    const linkId = c.req.param('linkId');
    const result = await enterprise.store.unlinkOwn(owner(c), linkId);
    if (!result.removed) return apiError(c, 404, 'not_found', 'No such link');
    await audit(c, 'ema.link.unlink', `org:${result.orgId ?? ''}`, { link: linkId, revoked: result.revoked });
    return c.json({ removed: true, revoked: result.revoked });
  });
}
