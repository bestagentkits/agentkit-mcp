# ADR 0018: Enterprise-Managed Authorization and organizational access

Status: proposed. Records a decision already implemented; the owner accepts or revises it.
Verification: built and tested only against fake identity providers in this repository. No real
enterprise IdP or MCP client has completed the flow against this gateway (see
[Verification status](#verification-status)).

## Context

An organization wants its people to reach this gateway from an MCP client it manages (for example
Claude for Enterprise) without each person approving an OAuth consent screen, and wants to decide
centrally who may reach what, and to cut that access off at once when someone changes role or
leaves. The MCP answer is the Enterprise-Managed Authorization extension:

- **Extension:** `io.modelcontextprotocol/enterprise-managed-authorization`, stable, protocol
  revision 2026-07-28 ([specification](https://github.com/modelcontextprotocol/ext-auth/blob/main/specification/stable/enterprise-managed-authorization/2026-07-28/enterprise-managed-authorization.mdx),
  [overview](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization)).
- **Grant:** the Identity Assertion JWT Authorization Grant (ID-JAG). The extension cites
  draft-ietf-oauth-identity-assertion-authz-grant-04; this implementation follows the latest
  revision, [draft -06](https://www.ietf.org/archive/id/draft-ietf-oauth-identity-assertion-authz-grant-06.html)
  (31 October 2026), whose processing rules (section 4.4.1) are a superset of -04's.
- **Flow:** the client signs the person in at the enterprise IdP, exchanges the ID token there
  (RFC 8693, `requested_token_type=urn:ietf:params:oauth:token-type:id-jag`, `audience` = the MCP
  authorization server's issuer, `resource` = the MCP resource) for an ID-JAG, then presents the
  ID-JAG to the MCP server's authorization server as an RFC 7523 JWT bearer grant
  (`grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`, `assertion`, client authentication)
  and gets an access token for the MCP resource. Discovery is the authorization server metadata's
  `authorization_grant_profiles_supported` containing `urn:ietf:params:oauth:grant-profile:id-jag`.

Everything else this gateway does is authorized by AgentKit tokens: RFC 9068 JWTs from the
AgentKit authorization server (`OAUTH_ISSUER`) that the gateway only verifies. The AgentKit
authorization server does not accept ID-JAGs, and an enterprise IdP cannot mint AgentKit tokens.

Ecosystem status on 4 December 2026, from the extension's implementation table, the official client
matrix and vendor announcements: Claude is the first generally available client (24 August 2026,
without dynamic client registration under EMA), VS Code 1.123 has a preview, and the client matrix
lists no other entry. IdPs that issue ID-JAGs include Okta (Cross App Access), PingFederate 13.1,
Descope, Athenz, Janssen 2.2.0 (draft -04, behind a flag) and ThunderID 1.0; Auth0, Scalekit and
WorkOS are in early access, and Keycloak 26.7.0 is experimental on draft -01.

## Two different trust relationships

The gateway already has a consent model, and EMA must not blur it:

- **Ordinary per-upstream consent** (unchanged): a person connects an upstream MCP server and, for
  an OAuth upstream, authorizes the gateway at that upstream's own authorization server
  ([ADR 0002](0002-upstream-auth-sealing.md)). That grant is between the person and that one
  upstream; the gateway stores it sealed and uses it only for that person's calls.
- **A supported enterprise trust relationship** (new): an organization's admin registers, on this
  gateway, which IdP issuer it trusts, which clients it runs, which roles exist and what each role
  may reach. That relationship authorizes _access to the gateway on behalf of a linked AgentKit
  user_. It never creates, widens or replaces a per-upstream consent: an enterprise principal can
  only use connections and credentials the linked user already set up, narrowed further by the
  role's policy, and the gateway never forwards the enterprise token anywhere.

So EMA is an additional way to obtain a gateway access token, not an additional source of upstream
authority.

## Decision

1. **Off by default; validated at startup.** `EMA_ENABLED=true` turns the mode on and needs the
   gateway module, a non-disabled `AUTH_MODE` and `EMA_ADMIN_SUBJECTS` (1 to 20 AgentKit user
   ids). `EMA_ISSUER` (default `<MCP_RESOURCE_URL origin>/ema`) must be on the resource's origin and
   differ from `OAUTH_ISSUER`. `EMA_ISSUER` or `EMA_ADMIN_SUBJECTS` without `EMA_ENABLED` fail at
   startup. With the mode off nothing changes: no route, metadata, capability, extension or token
   path exists, and a bearer shaped like an EMA token is verified as a JWT and fails. Community,
   single-user (`GATEWAY_OWNER_SUBJECT`) and AgentKit SSO behavior is identical in both modes for
   every AgentKit token.
2. **The gateway is a minimal EMA authorization server of its own.** It serves RFC 8414 metadata at
   `/.well-known/oauth-authorization-server/ema` (issuer, `token_endpoint`,
   `grant_types_supported: [jwt-bearer]`, `authorization_grant_profiles_supported: [id-jag]`,
   `client_secret_basic` and `client_secret_post`, no authorization endpoint, no list of trusted
   issuers, as draft section 9.7 requires) and the token endpoint `POST /api/v1/ema/token`. The
   protected resource metadata lists the EMA issuer _after_ the AgentKit issuer, so hosts that use
   the first authorization server keep signing in with AgentKit.
3. **Confidential clients only.** An organization registers each client ID it runs; the gateway
   mints a 256-bit secret, shows it once and stores its SHA-256 hash. Public clients, Client ID
   Metadata Documents, DPoP and mTLS are not supported, and an ID-JAG carrying `cnf` is refused
   rather than accepted unbound. A request that authenticates no client gets `invalid_client`.
   The client is authenticated (its secret compared in constant time with every client registered
   under that client ID) before the assertion is even parsed, so a caller without valid credentials
   always gets `invalid_client` and cannot learn which IdPs or tenants the instance trusts.
4. **Strict ID-JAG validation** ([`id-jag.ts`](../../packages/core/src/enterprise/id-jag.ts)):
   JOSE `typ` `oauth-id-jag+jwt` (also `application/oauth-id-jag+jwt`, case-insensitively, per
   RFC 7515 section 4.1.9); an algorithm from the issuer's configured list (RS256, ES256, PS256;
   default RS256 and ES256); signature against the issuer's JWKS; `iss` exactly the trusted issuer;
   `aud` exactly the organization's audience (a string or a one-element array); `sub`, `client_id`,
   `jti`, `iat` and `exp` present; not expired, `iat` and `nbf` not in the future, lifetime at most
   600 s, 5 s of clock skew; a multi-tenant issuer's `tenant` exactly the configured one;
   `client_id` exactly the authenticated client; every `resource` exactly `MCP_RESOURCE_URL`; and
   `jti` used once per issuer identifier and tenant. Replay records live in their own table
   (`ema_jti_replay`), keyed on the issuer string rather than an issuer row, kept until the
   assertion expires and never deleted with an issuer or organization, so removing and re-adding
   either does not make a used assertion new; expired records are pruned, a bounded batch, when the
   next assertion is accepted. Every assertion refusal answers one fixed `invalid_grant`
   description, so a caller never learns which check failed; the reason is audited. The token
   endpoint uses only RFC 6749 section 5.2 codes: a valid identity that is not authorized (not
   linked, no policy, disabled organization, no entitlement, owner pin) is `invalid_grant` too, and
   rate limiting is HTTP 429 with `Retry-After` and `invalid_request`.
5. **Issuer confusion and cross-organization grants are impossible by construction.** An issuer
   and tenant pair is trusted by at most one organization on the instance (`issuer_taken`), so an
   ID-JAG routes to exactly one organization before its signature is checked against that
   organization's keys only. That organization must be the authenticated client's own (else
   `invalid_grant`), the link must be under that same issuer, and the organization's audience is
   this instance's EMA issuer
   (a configuration copied from another instance is refused). Admins act only on organizations
   they created.
6. **JWKS are fetched safely.** Through the gateway's SSRF-safe fetch
   ([ADR 0003](0003-ssrf-safe-upstream-egress.md)) with redirects refused, a 5 s budget, at most
   64 KiB and 20 keys, and any private or symmetric key in the set refused. Key sets are cached per
   runtime for 10 minutes; an unknown key id triggers one refetch at most every 30 s, which picks up
   an IdP's routine rotation without letting forged key ids force a fetch per request. An
   unreachable key set answers `503 temporarily_unavailable`, never `invalid_grant`.
7. **Linking is explicit, confirmed by the person, and bounded by their consent.** An admin declares
   a pending link (issuer, enterprise `sub`, role) and receives a one-time code, valid 24 hours and
   stored hashed. The AgentKit user, signed in as themselves (a `user` principal; delegated, service
   and enterprise principals are refused), can preview what the code would consent to
   (`POST /api/v1/ema/links/preview`: organization name, role, scopes, servers and profile; a POST
   so the code never appears in a URL) and redeems it at `POST /api/v1/ema/links/confirm`, which
   records the role's policy at that moment on the link (`consented_scopes`, `consented_servers`,
   `consented_profile`) and answers it. The request must echo `consent` as the preview showed it,
   so it confirms only that exact policy (`409 consent_mismatch` when the organization changed it
   in between). Every grant and every request it makes gets the role's _current_ policy intersected
   with that consent, so an organization widening a role later never grants more than the person
   agreed to; a role that now names another profile exposes nothing, since a profile change cannot
   be told apart from a widening. The person accepts a widening with
   `POST /api/v1/ema/links/{id}/consent` (only the linked user, with `mcp:manage`, echoing the
   policy it accepts); `GET
   /api/v1/ema/links` shows each link's consent next to what its role offers now. Narrowing needs
   no consent. Email addresses are never used to link. The user lists their links and unlinks at
   any time.
8. **A new `enterprise` principal kind.** An EMA access token resolves to a principal whose subject
   is the linked AgentKit user, so it acts only on that user's rows and EMA never overrides
   ownership. Its scopes are the role's scopes, narrowed by the ID-JAG's `scope` and the token
   request's `scope`, and always to `skills:read`, `mcp:discover` and `mcp:invoke`: never
   `mcp:manage`, so an organization can use the gateway under the controls the user set but never
   change them. It reaches only modules that opt in with `enterprisePrincipals` (the gateway);
   account, contributor and Build with AK need a delegated AgentKit token exchange, which an EMA
   token cannot take part in. It cannot decide approvals, and it shares the linked user's rate
   limits. It gets no artifact tools and no artifact routes: artifacts run on the linked user's
   storage and budget and pull arbitrary allowed URLs, which no role policy can narrow, so the
   gateway leaves them out for this kind and the capability document marks each such tool
   `enterprisePrincipals: false`. Jobs (and anything else bound to a token's grant) are bound to the
   principal's link (`ema-link:<linkId>`) rather than the per-token grant, so a catalog refresh it
   started survives its next token; the grant behind each request is still audited.
   It is not a person acting directly for MCP Events either
   ([ADR 0015](0015-mcp-events-webhook-gateway.md)): an organization's client acting for the
   linked user under the organization's policy must not choose, prove or remove where that user's
   events are sent, any more than it decides the approvals those events announce. It never holds
   `mcp:manage`, so every webhook subscription route answers `403 insufficient_scope`, and
   `canDecideApprovals`, which the subscription routes also check, admits only `user`, so the kind
   gate refuses it as well should its scopes ever widen. Events its calls cause (an approval it
   waits for, a disconnect or schema change during its call) are the linked user's events and go
   only to subscriptions that user made.
9. **Policies narrow, per role.** A role's policy names its scopes, the HTTPS origins of upstream
   servers it may reach (matched against the origin of each of the user's connections) and
   optionally which of the user's exposure profiles to use, each narrowed to the linked person's
   consent (decision 7). For an enterprise principal the gateway
   context hides every other connection from listing, lookup by id or name, diagnosis and refresh,
   and the effective profile's connections are narrowed to the approved ones, so discovery, direct
   tools, `mcp_call_tool` and federated content reach nothing else
   ([`ema-scope.ts`](../../packages/core/src/enterprise/ema-scope.ts)). A named profile the user
   deleted exposes nothing. The user's policies, approvals, quarantine and limits apply unchanged,
   and the policy summary resource (which needs `mcp:manage`, so an enterprise principal cannot read
   it anyway) leaves out rules of connections the narrowed context does not list.
10. **Opaque, short, revocable tokens; no passthrough.** An access token is `akema_` plus 256
    random bits, valid 300 s, with no refresh token (the client presents a new ID-JAG). Only its
    SHA-256 hash is stored, next to the grant, and every request looks the grant up in one indexed
    query that also requires its link, issuer, client, policy and organization to exist and to have
    last changed strictly before the grant's issue time. The token endpoint takes that time before
    its first read, so a change that lands while a token request runs (after the change's own
    revocation statement) leaves a grant the lookup refuses.
    Upstreams are reached with the linked user's own stored credentials; the EMA token is never
    forwarded.
11. **Lifecycle, each step audited.** Revocation happens first, then the change that caused it, so
    a failure in between leaves access revoked: admin revoke of one grant, membership change (a
    link's role), policy change or deletion, link deletion and user unlink, issuer removal, issuer
    key rotation (with an optional new JWKS URL; the cache is dropped), client removal (the lookup
    also requires the client to still exist, so a client ID registered again does not revive old
    grants), organization disable (`PATCH /api/v1/ema/orgs/{id}` with `{"disabled": true}`) and
    organization deletion. A disabled organization's grants are also refused by the per-request
    lookup, which requires the organization enabled and unchanged since the grant was issued, so
    re-enabling never revives a grant; clients present a new ID-JAG. The token endpoint stores a
    grant only if those rows are unchanged since before it began deciding, so a change that races
    an issuance refuses the request (`changed_during_issuance`) rather than leaving a grant to be
    refused at its first use. Audit rows carry
    `org:<id>/link:<id>/grant:<id>` in a new `audit_events.enterprise` column; token endpoint
    refusals for a registered client ID are audited under its organization's admin once per reason
    and minute, and requests naming a client ID no organization registered are not audited at all,
    so unauthenticated callers cannot fill the audit table. Entitlement changes outside the
    database are not revocations: removing an admin from `EMA_ADMIN_SUBJECTS` (default entitlement)
    or a deployment hook changing its answer stops new grants, and live tokens work until they
    expire, at most 300 s; disabling the organization ends them at once. Grant rows are
    kept 24 hours past expiry for the admin's grant list; up to 50 of an organization's expired
    rows are purged in the batch that records its next grant, so EMA adds no step to the scheduled
    run and nothing to its shared per-invocation budget (`SCHEDULED_RUN_BUDGET`).
12. **The organization registry is the default entitlement.** The token endpoint issues a grant
    only when the entitlement decision answers true. By default, on both adapters and with nothing
    else to configure, that decision is the registry itself
    ([`organizationRegistryEntitlement`](../../packages/core/src/modules/gateway/context.ts)): the
    organization exists, is not disabled, and the admin who registered it is still in
    `EMA_ADMIN_SUBJECTS`, read fresh on every token request. Why this is enough: registering an
    organization, trusting its IdP, registering its clients and declaring links are restricted to
    the configured admins and audited, each link is confirmed by the AgentKit user it binds, and
    the extension specification leaves entitlement to the resource server's own policy rather than
    defining an entitlement source. An earlier draft refused every ID-JAG until a deployment wired
    a hook, which left the feature unusable on both adapters without adding protection the
    admin-gated registry does not already give. An embedder that supplies
    `GatewayModuleOptions.enterprise.checkEntitlement(agentkitSubject, { organizationId })`
    replaces the default (for example to require a paid AgentKit plan for the linked user); a hook
    that throws answers `503`. A disabled organization is refused either way, before its keys are
    fetched. The capability registry states the source as `auth.enterpriseManaged.entitlement`
    (`organization-registry` or `deployment-hook`). With `GATEWAY_OWNER_SUBJECT` set, a link bound
    to anyone else gets no grant and its tokens are refused.
13. **Coexistence with service principals** ([ADR 0011](0011-service-principals-and-machine-identity.md)).
    The two are disjoint: a service principal works in its own client tenant and holds no link; an
    enterprise principal works in its linked person's tenant and is never a service. The token
    verifier dispatches on the `akema_` prefix, so neither path can produce the other's principal.
14. **Advertised as unverified, through the extension registry.** The extension's entry in the
    extension registry ([ADR 0016](0016-extension-registry-and-protocol-era-bridge.md),
    [`extensions.ts`](../../packages/core/src/protocol/extensions.ts)) is the single description
    of it: a stable authorization extension, served in both protocol eras only while `EMA_ENABLED`
    is on, not forwarded upstream, and `verified: false`. The capability document derives its
    `extensions` entry from that registry (listed as not served with the mode off) and adds
    `auth.enterpriseManaged.verified: false`. As an authorization extension it is negotiated in OAuth
    metadata (the EMA issuer in the protected resource metadata's `authorization_servers` and the
    RFC 8414 metadata with the ID-JAG grant profile), never in MCP `capabilities.extensions`; the
    registry's attach check refuses a server that would declare it there. This replaces ADR 0016's
    listing of the extension as not served. Limits: 10 organizations per admin; 5 issuers, 20 clients,
    50 policies and 1000 links per organization; 50 servers per policy; 60 token requests per
    minute per client network (`ema_token` bucket).

## Verification status

A real proof of concept is not possible from this repository: it needs an enterprise IdP tenant
that issues ID-JAGs, an MCP client with EMA enabled for that tenant, and a deployed gateway with
the mode on. The tests in
[`gateway-ema.test.ts`](../../packages/core/test/gateway/gateway-ema.test.ts) drive the whole flow
against fake IdPs whose keys are generated per test: two organizations and users, expired and
replayed assertions (also after the issuer was removed and trusted again), revoked grants, issuer
and audience mismatch, multi-tenant routing and tenant mismatch, an algorithm outside the issuer's
list, future `iat` and `nbf`, the long and mixed-case `typ`, forged signatures, wrong client
secrets and client authentication before any issuer lookup, wrong scope, the registry entitlement
and a hook replacing it, organization disable and deletion, membership and policy changes, policy,
role, issuer and client changes racing an issuance, link preview, consent and re-consent, artifact
refusal, job binding across token refreshes, key rotation, cross-organization attempts and the mode
off; each adapter's
tests check that the default entitlement is in place with nothing extra configured. The
`verified: false` marking stays until a real IdP proof of concept. They prove this implementation matches the specification as read; they do not prove
interoperability.

### Owner steps to run a real proof of concept

1. **Choose the entitlement.** Nothing is needed for the default (the organization registry). To
   require more, such as a paid AgentKit plan, pass
   `createGatewayModule({ enterprise: { checkEntitlement } })` in the deployment that builds the
   gateway module.
2. **Enable on staging only.** Set `EMA_ENABLED=true` and `EMA_ADMIN_SUBJECTS=<your AgentKit user
   id>` on the staging Worker (leave `EMA_ISSUER` unset to use `https://<staging host>/ema`), deploy,
   and check `GET /.well-known/oauth-authorization-server/ema` and `GET /api/v1/capabilities`.
3. **Set up the IdP.** In an IdP that issues ID-JAGs (for example an Okta developer tenant with
   Cross App Access), register this gateway as the resource application whose authorization server
   issuer is the `EMA_ISSUER` value and whose resource is `MCP_RESOURCE_URL`, and register the MCP
   client as the requesting application. Note the IdP's issuer, JWKS URL, tenant (if multi-tenant)
   and signing algorithm.
4. **Set up the organization** with an AgentKit token holding `mcp:manage` (not `mcp:invoke`):
   `POST /api/v1/ema/orgs`, then `POST .../issuers` (issuer, JWKS URL, tenant, algorithms),
   `POST .../clients` (the client ID the IdP puts in `client_id`; keep the returned secret),
   `POST .../policies` (a role with `mcp:discover` and `mcp:invoke` and the origins of upstreams
   you have connected), and `POST .../links` (the IdP `sub` of your test person and the role).
5. **Confirm the link** as the AgentKit user who owns the connections: review it with
   `POST /api/v1/ema/links/preview`, then `POST /api/v1/ema/links/confirm` with the code.
6. **Configure the client** with the gateway's MCP URL, the client ID and secret, and EMA for the
   IdP tenant. Sign in at the IdP, call a tool, and confirm the audit shows `ema.token.issue` and a
   `gateway.tool.invoke` row with the `enterprise` column set.
7. **Exercise revocation**: change the link's role, delete the policy, rotate the issuer, disable
   and re-enable the organization, and unlink, checking each time that the client's next request is refused and a new ID-JAG reflects
   the change.
8. **Record the result** (IdP, client, versions, what worked and any deviation) in this ADR and
   drop `verified: false` from the extension's registry entry in
   [`extensions.ts`](../../packages/core/src/protocol/extensions.ts) and from
   `auth.enterpriseManaged` in [`capabilities.ts`](../../packages/core/src/capabilities.ts) only for
   the combinations proven, then regenerate the compatibility matrix.

## Not supported

- Public clients, Client ID Metadata Documents, dynamic client registration and sender-constrained
  tokens (DPoP, mTLS, `cnf`).
- Refresh tokens: the draft advises against them; the client presents a new ID-JAG.
- `authorization_details`, `act`, `aud_tenant`, `aud_sub` and email-based identity: ignored, and
  never used for linking.
- Enterprise access to the account, contributor and Build with AK modules, and to `mcp:manage`.
- An organization adding upstream servers for its people: the user connects upstreams, the
  organization only narrows.
- Artifacts (`artifact_*` tools, the Files upload tool, `/api/v1/artifacts`) for an enterprise
  principal.

## Accepted limits

- Any `EMA_ADMIN_SUBJECTS` admin can trust any https issuer without proving control of it, and the
  first registration of an issuer and tenant pair takes it on the instance (`issuer_taken`). The
  admin list is operator-configured; each link still needs its person's confirmation and consent,
  which is the per-user gate.
- Entitlement changes outside the database (an admin leaving `EMA_ADMIN_SUBJECTS`, a hook changing
  its answer) leave live tokens working for up to 300 s.

## Consequences

- One migration (`0014_enterprise_authorization`) with seven tables (organizations, issuers,
  clients, policies, links with their consent, grants, and ID-JAG replay records) and an audit
  column; the tables exist on every instance but stay empty with the mode off.
- A token endpoint reachable without a gateway token. It reads nothing before cheap syntax checks,
  writes nothing for an unknown client ID except the per-network rate limit counter, and answers
  every validation failure identically.
- Each enterprise request costs one extra indexed query for the grant lookup, compared with an
  offline JWT check, plus a policy lookup each time the gateway context is loaded for it.
- Change notifications (`subscriptions/listen`) for an enterprise principal still follow the
  linked user's whole catalog revision; they announce that something changed, never what, and the
  lists they prompt are narrowed.
