# Auth contract and scope registry

**Contract version: 0 (draft).** Version 0 records what the gateway enforces today. It becomes
version 1 when the owner settles the [open items](#open-items) and the authorization server issues
tokens for each instance audience. Code owns the behavior: scopes in
[`auth/scopes.ts`](../packages/core/src/auth/scopes.ts), token checks in
[`auth/verifier.ts`](../packages/core/src/auth/verifier.ts), the HTTP gate in
[`http-app.ts`](../packages/core/src/http-app.ts), and the management gate in
[`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts). If this document and the
code disagree, the code is current and this document is a bug.

## Versioning rules

- A scope's grant never widens within a contract version. An existing scope, including
  `skills:read`, never silently gains a new capability; a new capability gets a new scope.
- Adding a scope is a minor change. Renaming, removing or narrowing a scope bumps the major
  version and needs a migration note for existing grants.
- A scope is advertised in protected resource metadata (`scopes_supported`) only while the module
  that enforces it is enabled ([`modules/module.ts`](../packages/core/src/modules/module.ts)).
  `skills:read` is always advertised.
- Rollout dependency: the authorization server must issue `skills:read` before an instance requires
  real tokens. A signed-in host whose token lacks it gets the 403 scope challenge on every skills
  request until the user re-consents.

## Roles

The gateway is an OAuth 2.0 **resource server**. It issues no tokens (except, with `EMA_ENABLED`,
its own short-lived EMA access tokens, below) and never forwards an inbound token to another
resource ([ADR 0001](adr/0001-portable-stateless-gateway.md)). The AgentKit
authorization server (`OAUTH_ISSUER`) owns sign-in, consent, scope grants and revocation.

With `AGENTKIT_MCP_GATEWAY_CLIENT_ID` and `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET` set, the gateway is
also a confidential OAuth client of that same authorization server, used only for RFC 8693 token
exchange on behalf of the caller ([Build with AK token exchange](#build-with-ak-token-exchange),
[ADR 0009](adr/0009-first-party-build-with-ak-module-and-token-exchange.md)). The inbound token then
goes to exactly one place besides this gateway: the issuer's own token endpoint, as the subject
token.

With `EMA_ENABLED=true` the gateway is also a minimal authorization server of its own, for
Enterprise-Managed Authorization only: it accepts an ID-JAG from an organization's trusted IdP and
issues a short-lived opaque access token for this resource
([enterprise principals](#enterprise-principals-enterprise-managed-authorization),
[ADR 0018](adr/0018-enterprise-managed-authorization.md)). It never issues AgentKit tokens, and its
tokens are accepted only by this instance and never forwarded.

## Token acceptance rules

A bearer token is accepted only when all of these hold
([`verifier.ts`](../packages/core/src/auth/verifier.ts),
[`hardening.test.ts`](../packages/core/test/hardening.test.ts)):

| Rule            | Value                                                                                                                                        |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport       | `Authorization: Bearer` header only (`bearer_methods_supported: ["header"]`)                                                                 |
| Signature       | ES256 against the issuer JWKS (`OAUTH_JWKS_URL`, default `<issuer>/.well-known/jwks.json`)                                                   |
| Type            | JOSE `typ` `at+jwt` (RFC 9068)                                                                                                               |
| Issuer          | Exactly `OAUTH_ISSUER`                                                                                                                       |
| Audience        | Exactly `MCP_RESOURCE_URL` (RFC 8707); no wildcard, no prefix match                                                                          |
| Required claims | `sub`, `exp`; 5 s clock tolerance                                                                                                            |
| Optional claims | `scope` (space separated), `client_id`, `grant_id`, `act`, and on a service token `principal_type`, `owner_type`, `owner_id`                 |
| Principal shape | The token must classify as one [principal kind](#principals); a malformed `act` or service token, or an unknown `principal_type`, is refused |

Failures answer `401` with a `WWW-Authenticate` challenge naming the RFC 9728 metadata URL. An
unreachable JWKS answers `503` with `Retry-After`, so hosts retry instead of re-running sign-in.

With `EMA_ENABLED=true`, a bearer of the exact shape `akema_` plus 43 base64url characters is not a
JWT: it is looked up by its SHA-256 hash and accepted only while its grant is live (see
[enterprise principals](#enterprise-principals-enterprise-managed-authorization)). With the mode
off, such a value goes through the JWT rules above and fails like any malformed token.

### Owner pin

`GATEWAY_OWNER_SUBJECT` ([`config.ts`](../packages/core/src/config.ts)) pins a self-hosted instance
to one owner. When set, the verifier adds one rule after the checks above: the token's owner must
equal that subject exactly. The owner is `sub`, also for a client acting on a user's behalf (a
`client_id` different from `sub`, with or without an RFC 8693 `act` claim). A client credentials
token carries its client identifier in `sub` (RFC 9068 section 2.2); the AgentKit authorization
server marks it `principal_type: service` and names the client's owner in `owner_type` and
`owner_id`. A service client owned by a user (with a non-empty `owner_id`) passes the pin, but it
still acts as its own principal, keyed by its client id, not as the user. One owned by a team, or a
token whose `sub` equals its `client_id` without a user owner, resolves to no owner and is refused
while the pin is set, because team membership cannot be checked offline. The authorization server
currently issues service tokens only for the hosted gateway audience, so on a self-hosted instance
the service client path is for future use.

A refused token gets the same `401 invalid_token` answer and challenge as any other verification
failure, on `/mcp` and on `/api/v1`, so the response never reveals that the signature was good or
who the owner is. The instance logs one fixed line, `owner pin refused a token`, with no subject or
token data. The capability registry (`GET /api/v1/capabilities`, embedded in `server_info`) reports
`auth.ownerPinned` as a boolean and never the configured id. Unset or empty leaves the instance
unpinned, which is how the hosted multi-tenant deployment runs. A value with whitespace or control
characters inside is refused at startup; a value that is not a lowercase UUID, the shape of an
AgentKit user id, starts with a warning.

### Self-hosted registration proof

The AgentKit authorization server issues tokens for a self-hosted instance's audience only after the
operator registers the instance's resource URL in their account and proves control of its origin
(registration lives on the authorization server). The registration API (`POST /api/account/oauth/gateway-instances` on the authorization server,
signed in as the operator) answers a `verificationToken`; the proof is that `akgw_` token on a
line of its own at `https://<host>/.well-known/agentkit-mcp-gateway`, as `text/plain`, at most
4096 bytes. Set `GATEWAY_VERIFICATION_TOKENS` (comma or whitespace separated) and the gateway serves
that file itself, without authentication and with `Cache-Control: no-store`, so the authorization
server's next check sees exactly the tokens configured now. Unset, the path answers 404. The tokens are public by design: they show
that the operator controls the origin, and grant nothing. A malformed token or a file larger than
the authorization server reads is refused at startup without echoing the value. A verified
registration lets only the registering account authorize, with `skills:*` and `mcp:*` scopes only,
and never allows token exchange. Keep the token served for as long as the registration should
last: the authorization server re-checks the proof when its last success is older than 7 days, and
a proof found missing at two checks between 24 hours and 7 days apart releases the URL, which any
other account may then verify. A reverse proxy in front of the gateway must forward
`/.well-known/agentkit-mcp-gateway`. Set the owner pin above as well, so the gateway refuses another
account's tokens even if its registration is ever lost.

To find your user id, call `server_info` with your own token while the instance is unpinned:
`principal.subject` is your token's `sub`. Decoding the `sub` claim of your AgentKit access token
gives the same value.

The pin checks presented tokens only. Under `AUTH_MODE=optional` a caller whose token is refused can
still make anonymous requests to the public capabilities, and under `AUTH_MODE=disabled` tokens are
ignored, so the pin has no effect and startup warns. A pinned personal instance should run
`AUTH_MODE=required`. Setting the pin on an instance other subjects already used leaves their stored
connections, catalogs, policies and audit rows in place, and their enabled connections keep being
refreshed on schedule; they should delete their connections (`DELETE /api/v1/connections/{id}`)
before the pin is set, because afterwards their tokens are refused.

### Audience and resource rules

- Each instance accepts only its own resource URL as audience. Staging refuses production tokens
  and the reverse; a self-hosted instance refuses both.
- Metadata is served at the path-aware RFC 9728 location and at the bare
  `/.well-known/oauth-protected-resource` ([`http-app.ts`](../packages/core/src/http-app.ts)
  `protectedResourceMetadataUrl`).
- Self-hosted instances need their own registered resource URL at the authorization server.
  Registration is not implemented (see [open items](#open-items)).
- Upstream MCP servers are separate resources. The gateway reaches them with the user's stored
  upstream credential, never with the inbound token. For an upstream that requires OAuth the gateway
  is itself an OAuth client of that upstream's authorization server (see
  [Upstream OAuth](#upstream-oauth)); that grant belongs to the connection, not to the caller.

### Principals

The verified token yields the principal ([`principal.ts`](../packages/core/src/auth/principal.ts),
[`verifier.ts`](../packages/core/src/auth/verifier.ts) `principalOf`): `subject` from `sub`,
`clientId` from `client_id` (falling back to `sub`), the effective `scopes`, optional `grantId`,
`expiresAt` and a `kind`. All stored data is keyed by `subject`. No route or tool accepts a
caller-supplied user id. `clientId` is what separation of duties compares. `server_info` reports
`principal.kind` and the effective scopes.

| Kind         | Recognized by                                                                                                 | `subject`                   | Effective scopes                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `user`       | Any other valid token: a person acting through the OAuth client named by `client_id`                          | The user id                 | The token's scopes                                                                                                 |
| `delegated`  | A well-formed RFC 8693 `act` claim (`{sub, act?}`, at most four levels); `actors` is the chain, nearest first | The user id                 | The token's scopes without `observability:read`, `observability:tenant` and `observability:operator` (person only) |
| `service`    | `principal_type: service`, or a token whose `sub` equals its `client_id`                                      | The service client ID       | Token scopes ∩ `skills:read`, `mcp:discover`, `mcp:invoke`, `mcp:manage`                                           |
| `enterprise` | An EMA access token (`EMA_ENABLED`) whose grant is live                                                       | The linked AgentKit user id | Grant scopes ∩ `skills:read`, `mcp:discover`, `mcp:invoke`                                                         |

A fourth kind, `system`, marks the gateway itself (catalog scheduler, upstream OAuth callback) in
audit events; no token produces it.

#### Service principals (OAuth client credentials)

The AgentKit authorization server issues client credentials tokens (RFC 6749 section 4.4,
`client_secret_post` at its token endpoint, `resource` naming one audience) to service clients an
account creates for itself or for a team it owns. The gateway consumes that token contract without
any browser step. A service token for this gateway must carry exactly this shape, or it is refused
as `invalid_token`:

- `sub` and `client_id` both the service client ID, `principal_type: service`;
- `owner_type` `user` or `team` and a non-empty `owner_id` naming the owning account or team;
- no `grant_id` and no `act`;
- an `iat` not in the future and a lifetime (`exp - iat`) of at most 60 seconds
  (`SERVICE_TOKEN_MAX_LIFETIME_SECONDS`), the lifetime the authorization server issues.

A token from an issuer that does not mark service tokens, whose `sub` equals its `client_id`, is
also a service principal (with no owner), so it never gets a person's rights by omission.

What a service principal may do:

- **Its own tenant.** Its `subject` is its client ID, so it reads and writes only its own
  connections, catalogs, policies, profiles and approvals. It never sees its owner's rows, and the
  owner (`serviceOwner`) is never adopted: it is recorded, and it groups the owner's clients under
  one shared budget (below).
- **Gateway scopes only.** Its effective scopes are the token's scopes narrowed to `skills:read`,
  `mcp:discover`, `mcp:invoke` and `mcp:manage`; every other scope is dropped before any check,
  including the HTTP scope challenge. The authorization server may issue a service client on this
  audience the gateway scopes plus `events:read`. Of those, `skills:install` and `skills:toggle`
  are dropped because they act on a person's installed kits, which a machine principal has no
  claim to, and `events:read` is dropped because no module here serves event reads to a service
  principal. `account:*`, `contributor:*` and `build-with-ak:*` are never issued to a service
  client on this audience; one that arrives anyway (leaked, misissued or from another issuer) is
  dropped the same way.
- **Modules opt in.** A module serves service principals only when it sets `servicePrincipals`
  ([`module.ts`](../packages/core/src/modules/module.ts)); otherwise it registers no tools,
  content or scope challenge for one and its routes answer `403 principal_not_allowed`. Only the
  `gateway` module and the skills opt in. `account`, `contributor` and `build_with_ak` act on a
  person's data through delegated exchange and stay closed. The capability registry reports
  `servicePrincipals` per module.
- **No paid or admin inheritance.** The gateway grants nothing from the owner: no kits, licenses,
  entitlement claims or admin rights reach a service principal through this gateway. Paid or
  private content stays behind the backend's own entitlement decision.
- **No human approval.** A call that needs approval answers `approval_unavailable` at once and
  stores no pending approval, because no person signs in as the service tenant. A service principal
  can never decide an approval (`403 principal_not_allowed`), its own or anyone's, and cannot add an
  `allow` policy (`403 principal_not_allowed`): it can mint a manage-only and an invoke-only token
  for itself, so separation of duties alone could not stop it lifting its own controls. It may add
  `deny` and `approve` rules. In practice it invokes read-risk tools only, and that class rests on
  the upstream's own `readOnlyHint` annotation, which the gateway cannot verify. A hinted read is
  allowed by default whether or not the connection's `trustAnnotations` is on: that flag, which a
  service principal cannot turn on (below), only decides whether hinted reads may fill a hybrid
  listing ([`evaluate.ts`](../packages/core/src/policy/evaluate.ts),
  [`exposure.ts`](../packages/core/src/modules/gateway/exposure.ts)). An upstream that marks a write
  tool read-only is therefore invoked without approval; a `deny` or `approve` rule on the
  connection is the control.
- **No vouching for upstreams.** For the same reason every human-review gate is refused with
  `403 principal_not_allowed`: approving a tool's reviewed fingerprint (`PATCH
  /connections/{id}/tools/{name}` with `approve`), approving a quarantined resource, resource
  template or prompt (`POST /resources/approve`, `POST /prompts/approve`), and turning on a
  connection's `trustAnnotations` or `autoApproveContent`. Turning either flag off, and enabling or
  disabling a tool or connection, stay open. In a service tenant a new tool is active on discovery
  only where the deployment approves new tools for everyone (`UPSTREAM_REQUIRE_TOOL_APPROVAL` off),
  a changed tool stays quarantined, and new resources, templates and prompts are never served: only
  a person could approve them, and no person signs in as the tenant.
- **One budget per owner.** Every per-owner limit counts all the clients of one service owner
  together, so minting more clients never multiplies them: the `tool_call`, content, `api_mutation`,
  `oauth_start` and `listen` rate limits (keyed `service-owner:<type>:<id>`), the per-instance listen
  stream cap, and the connection, policy and profile caps (counted over every tenant recorded for
  that owner). The owner's own personal tenant
  keeps its separate budget. A service token without an owner is budgeted alone. Pending upstream
  OAuth authorizations are capped the same way, over every client of the owner. Pending approvals
  do not apply (a service principal never creates one).
- **Idle tenants end.** The gateway cannot see a revoked client; the client just stops calling. It
  records each service tenant with its owner and last-seen time (`service_tenants`, rewritten at
  most hourly per runtime on any request that reads or changes gateway state). The scheduled catalog
  refresh skips a tenant not seen for 24 hours, and the scheduled maintenance run deletes a tenant
  not seen for 30 days: its connections, sealed upstream credentials and OAuth clients, catalogs,
  approvals, policies and profiles, audited as `gateway.service_tenant.purge` by the `system`
  principal under the scheduler's client ID. Before deleting, it revokes the tenant's upstream OAuth
  grants at their authorization servers (RFC 7009), as deleting a connection does, at most 2 per
  run: a tenant with more grants is revoked over several runs (each audited as
  `gateway.service_tenant.revoke`) and then deleted. Revocation is best effort: a failed or
  unconfirmed one is logged without detail and never stops the deletion. A single credential that
  cannot be opened (for example sealed under a retired key) is deleted without contacting the
  upstream; a keyring that cannot be used at all stops the purge, and nothing is deleted. The audit
  event counts `grantsAttempted` (revocations sent upstream), `grantsConfirmed` and
  `grantsUnreadable` (credentials deleted without revocation). Only a service principal whose client ID equals its subject is
  recorded, which the built-in verifier guarantees; a custom verifier that reports a person's
  subject as `service` therefore never gets that tenant recorded, skipped or deleted. User tenants
  are never recorded, skipped or deleted
  ([`service-tenants.ts`](../packages/core/src/modules/gateway/service-tenants.ts)).

An embedder's own `verifyAccessToken` may report the kind in `AuthInfo.extra.principalKind`. An
absent kind means `user`; `system` or any value other than `user`, `delegated` or `service` is
refused with `401 invalid_token` ([`verifier.ts`](../packages/core/src/auth/verifier.ts)
`tokenPrincipalKind`).

#### Effective rights

A request is allowed only when every layer agrees: the effective scopes above, the module's
principal rule, the operation's own scope check, and for upstream tools the owner's policies,
exposure profile and approvals. No layer can widen another.

#### Revocation, rotation and lifetime

Verification is offline; the gateway does not introspect. A revoked service client, a rotated
secret, a revoked grant or a removed scope takes effect here when the token already issued expires:
at most 60 seconds for a service token, and the authorization server's access token lifetime for
this resource for a person's token. Rotating a service client's secret stops new tokens at once but
does not end tokens already issued.

#### Audit identity

Every audit event records `subject`, `client_id` and, since migration `0008_audit_actor_identity`,
`principal_kind`, `actor_chain` (a delegated principal's actors as a JSON array) and
`service_owner` (`user:<id>` or `team:<id>`) ([`audit.ts`](../packages/core/src/audit/audit.ts)).
A service principal's events therefore name its client ID in both `subject` and `client_id`. No
token, client secret or assertion is ever recorded. A renewal of an upstream OAuth grant is recorded
as `gateway.connection.renew` with the identity of the request that caused it: the caller of a tool
call, resource read, prompt or test, the scheduler (`agentkit-mcp-scheduler`, kind `system`) for a
scheduled refresh, or the gateway (`agentkit-mcp-gateway`, kind `system`) for any other, each with
the connection's owner as `subject`.

#### Enterprise principals (Enterprise-Managed Authorization)

Off unless `EMA_ENABLED=true` ([ADR 0018](adr/0018-enterprise-managed-authorization.md); not yet
verified with a real IdP or client). The gateway then serves RFC 8414 metadata at
`/.well-known/oauth-authorization-server/<EMA_ISSUER path>` (default `/ema`), lists `EMA_ISSUER`
after `OAUTH_ISSUER` in the protected resource metadata's `authorization_servers`, and accepts
`POST /api/v1/ema/token`:

- **Request:** `application/x-www-form-urlencoded`, `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer`,
  `assertion` = an ID-JAG, client authentication by `client_secret_basic` or `client_secret_post`
  (a client the organization registered; a request authenticating no client is `invalid_client`),
  optional `scope` (narrows further) and `resource` (exactly `MCP_RESOURCE_URL`). A repeated
  parameter is `invalid_request`.
- **Client first:** the client is looked up by its ID and the hash of its secret (then compared in
  constant time), so any number of organizations may register the same client ID, before the
  assertion is read, so a caller without valid credentials always gets `invalid_client` and cannot learn which
  IdPs or tenants the instance trusts. The assertion's issuer and tenant must then be a pair the
  authenticated client's own organization trusts, else `invalid_grant`.
- **ID-JAG rules** (draft-ietf-oauth-identity-assertion-authz-grant-06 section 4.4.1): JOSE `typ`
  `oauth-id-jag+jwt` (also `application/oauth-id-jag+jwt`, case-insensitively, per RFC 7515
  section 4.1.9); an algorithm the issuer is configured for (RS256, ES256, PS256); signature
  against that issuer's JWKS; `iss` and (for a multi-tenant issuer) `tenant` exactly a pair the
  client's organization trusts; `aud` exactly `EMA_ISSUER` (a string or one-element array); `sub`,
  `client_id`, `jti`, `iat`, `exp` present; lifetime at most 600 s, `iat` and `nbf` not in the
  future and 5 s of skew; `client_id` exactly the authenticated client; every `resource` exactly
  `MCP_RESOURCE_URL`; no `cnf`; `jti` not seen before for that issuer identifier and tenant (the
  replay record outlives the assertion and survives removing and re-adding the issuer or its
  organization).
- **Then:** `sub` must have an active link in that organization under that issuer, the link's role a
  policy, the granted scopes (role ∩ the person's consent ∩ ID-JAG `scope` ∩ request `scope` ∩ the
  enterprise scopes) must be non-empty, the organization must not be disabled, the entitlement
  decision must answer true (by default the organization registry: the organization was registered
  by an admin still in `EMA_ADMIN_SUBJECTS`; a deployment's `checkEntitlement` hook replaces it),
  and with `GATEWAY_OWNER_SUBJECT` set the linked user must be the owner.
- **Answer:** `{access_token, token_type: "Bearer", expires_in: 300, scope}` with
  `Cache-Control: no-store`; no refresh token. Errors use only the RFC 6749 section 5.2 codes, as
  `{error, error_description}` bodies with one fixed description per code: `invalid_request`,
  `unsupported_grant_type`, `invalid_client` (401), `invalid_grant` (every assertion failure, a
  replay, and a valid identity that is not authorized: not linked, no policy, organization
  disabled, no entitlement, owner pin), `invalid_scope`, `invalid_target`, `temporarily_unavailable`
  (503: storage, IdP keys or the entitlement check unreachable), and for rate limiting (60 a minute
  per client network) HTTP 429 with `Retry-After` and `invalid_request`.

**Consent.** A person links an enterprise identity by confirming the one-time code the admin gave
them, signed in with AgentKit as themselves. `POST /api/v1/ema/links/preview` with the code shows
what confirming would consent to (organization, role, scopes, servers, profile) without confirming;
`POST /api/v1/ema/links/confirm` records the role's policy at that moment as the link's consent and
answers it. The request must send `consent` as the preview showed it (scopes, servers, profile;
`400 invalid_request` without it), so it confirms only that exact policy (`409 consent_mismatch`
when it changed meanwhile). A grant, and every request it makes, gets at most
the role's current policy intersected with that consent: an organization widening the role later
grants nothing more, and a role that now names another profile exposes nothing, until the person
consents again with `POST /api/v1/ema/links/{id}/consent` (only the linked user, with
`mcp:manage`, sending `consent` as its `offered` showed it; `GET /api/v1/ema/links` shows each
link's consent next to what its role `offered` now). Narrowing needs no consent.

The resulting principal has kind `enterprise`, `subject` the linked AgentKit user, `clientId` the
organization's client and the grant's scopes, and carries the organization, link and grant ids. It:

- acts only on the linked user's rows, never another's, and shares that user's rate limits;
- reaches only modules that opt in (`enterprisePrincipals`: the gateway), never `account`,
  `contributor` or `build_with_ak`, and never holds `mcp:manage`, so the management API answers
  `403 insufficient_scope`;
- sees only the user's connections whose origin the role's policy (narrowed to the consent) lists,
  through the role's named exposure profile (or the user's default), narrowed to those connections,
  for listing, discovery, direct tools, `mcp_call_tool`, diagnosis, refresh and federated content;
- gets no artifact tools (`artifact_*`, the Files upload tool) and no artifact routes: artifacts use
  the linked user's storage and budget and fetch URLs, which a role policy cannot narrow, so the
  capability document marks those tools `enterprisePrincipals: false`;
- binds its catalog refresh jobs (and anything else bound to a token's grant) to its link
  (`ema-link:<linkId>`), not the per-token grant, so they survive the client's next token;
- cannot decide approvals; the user's policies, approvals and quarantine apply unchanged;
- reaches upstreams with the user's stored credentials; the EMA token is never forwarded.

Revocation is immediate: each request looks the grant up and requires it unexpired and unrevoked,
its link active, its issuer still trusted, its client still registered, its policy present and its
organization enabled, each of those rows unchanged since strictly before the grant's issue time. The
token endpoint takes that time before its first read and stores the grant only if its link, issuer,
client, policy and organization still carry exactly the change times it read (and are older than the
issue time), so an admin change that lands while a token request is running refuses it, whatever the
clock of the instance that made it (`invalid_grant`, audited as `changed_during_issuance`). The
refused request has already used up the assertion's `jti`, so the client presents a fresh ID-JAG
rather than retrying the same one. If an admin instance's clock runs ahead of the token instance's, a
row it just changed refuses grants for the length of that skew (failing closed). The per-request check ends any grant a change reached later. Admin revoke, a
role change, a policy change or deletion, unlinking (by the admin or the user), issuer removal or
key rotation, client removal (a client ID registered again does not revive old grants), and
organization disabling or deletion each revoke the affected grants and are audited (`ema.*` actions;
the `enterprise` audit column holds `org:<id>/link:<id>/grant:<id>` for every request an enterprise
principal makes). Two changes outside the database are not revocations: removing an admin from
`EMA_ADMIN_SUBJECTS` (with the default entitlement) and a deployment's entitlement hook changing its
answer stop new grants, while live tokens keep working until they expire, at most 300 s.

## Auth modes

`AUTH_MODE` applies to `/mcp` only ([`config.ts`](../packages/core/src/config.ts)):

| Mode                 | `/mcp` behavior                                                                |
| -------------------- | ------------------------------------------------------------------------------ |
| `required` (default) | Every request needs a valid token                                              |
| `optional`           | No token: anonymous, public capabilities only. A presented token must be valid |
| `disabled`           | Tokens ignored; refused at startup unless `MCP_RESOURCE_URL` is loopback       |

Module routes under `/api/v1/` always require a valid token, whatever the mode
([`modules/module.ts`](../packages/core/src/modules/module.ts) `authenticate`).

## Scope registry

| Scope                    | Grants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Enforced at                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Status   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| `skills:read`            | Read skills: native Skills over MCP and the compatibility tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `requireSkillsRead` wraps every skill source ([`skill-provider.ts`](../packages/core/src/skills/skill-provider.ts)); an authenticated caller without it gets a 403 scope challenge ([`mcp-server.ts`](../packages/core/src/mcp-server.ts)). A request with no token (`optional` or `disabled` mode) is anonymous and reads the public skills; a presented token must carry the scope                                                                                                                                                                                                                                               | Enforced |
| `mcp:discover`           | List the caller's connected servers and search or inspect their authorized tool catalog                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Meta-tools registered per request only when held ([`modules/gateway/index.ts`](../packages/core/src/modules/gateway/index.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Enforced |
| `mcp:invoke`             | Call an enabled, discoverable upstream tool under the caller's policies and approvals                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `mcp_call_tool` registered only when held, direct tools served only with `mcp:discover` too; policy and approval checks in [`invoke-tool.ts`](../packages/core/src/modules/gateway/invoke-tool.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                 | Enforced |
| `mcp:manage`             | Read and change the caller's connections, tool enablement and approval, policies, exposure profiles and approval decisions, and manage its Attention Inbox incidents and inbox rules                                                                                                                                                                                                                                                                                                                                                        | Every `/api/v1` route ([`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts)); changes also need a token **without** `mcp:invoke`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Enforced |
| `observability:read`     | Read the caller's own diagnostics: overview, error groups, audit record search and polling, single records, invocation lookup, stored request traces, connection health, health snapshot, Attention Inbox, telemetry exporter status, usage analytics (report, tool drilldown, sanitized CSV/JSON export, data dictionary), the telemetry controls view, read-only approval cards (never their arguments) and diagnostic shares named for the caller. Exporting records and creating or revoking a share need it together with `mcp:manage` | `observability_*` tools registered per request only when held ([`observability-tools.ts`](../packages/core/src/modules/gateway/observability-tools.ts)); every `/api/v1/observability` route checks it itself ([`rest-observability.ts`](../packages/core/src/modules/gateway/rest-observability.ts)), and `mcp:manage` does not stand in for it. Served, enforced and advertised only with `OBSERVABILITY_ENABLED=true` and the gateway module on. A person-only scope: narrowed away from delegated, service and enterprise principals. The authorization server registers it in bestagentkits/ak-web#961; see open items        | Enforced |
| `observability:tenant`   | Read an enterprise organization's diagnostics: an overview and the Audit Explorer over the records the organization's grants produced for its active members (never a member's activity outside the organization, never another organization). Grants nothing of `observability:read`                                                                                                                                                                                                                                                       | `observability_tenant_*` tools registered per request only when held ([`observability-view-tools.ts`](../packages/core/src/modules/gateway/observability-view-tools.ts)); every `/api/v1/observability/tenant` route checks it itself ([`rest-observability-views.ts`](../packages/core/src/modules/gateway/rest-observability-views.ts)). Served, enforced and advertised only with `OBSERVABILITY_ENABLED` and `EMA_ENABLED`. Holding it is not enough: the caller must be named in `EMA_ADMIN_SUBJECTS` and see only organizations they registered. Person only. Not yet registered at the authorization server; see open items | Enforced |
| `observability:operator` | Read instance-wide diagnostic aggregates (audit outcomes of every owner, active owner count, error groups without record ids, connection, approval, job and delivery counts) and exact per-process recording, exporter and trace recorder health; never one owner's records or ids                                                                                                                                                                                                                                                          | `observability_operator_*` tools registered per request only when held ([`observability-view-tools.ts`](../packages/core/src/modules/gateway/observability-view-tools.ts)); every `/api/v1/observability/operator` route checks it itself. Served, enforced and advertised only with `OBSERVABILITY_ENABLED` and `OBSERVABILITY_OPERATOR_SUBJECTS`. Holding it is not enough: the caller must be named in `OBSERVABILITY_OPERATOR_SUBJECTS`. Person only. Not yet registered at the authorization server; see open items                                                                                                           | Enforced |

| `build-with-ak:read` | Read the caller's own Build with AK listings, blocks, media, slug availability and analytics; use the local validation and template tools, prompts and resources | Tools registered per request only with `build-with-ak:read` or `build-with-ak:write` and checked again on each call; a call without its scope gets the 403 scope challenge before dispatch ([`modules/build-with-ak/`](../packages/core/src/modules/build-with-ak/)). The delegated API token carries only this scope, and the Build with AK API enforces it again | Enforced |
| `build-with-ak:write` | Create, edit and submit the caller's own listings, patch and reorder blocks, and upload media | Same; the delegated API token carries only this scope | Enforced |
| `account:read` | Read the caller's own account overview, entitlements, orders with refund eligibility, kit update status and referral summary | Tools registered per request only when the caller holds every scope the tool needs and checked again on each call; a call without them gets the 403 scope challenge naming them ([`modules/account/`](../packages/core/src/modules/account/), [`first-party-api/`](../packages/core/src/modules/first-party-api/)). The delegated Account API token carries exactly the tool's scopes, and the Account API enforces them again | Enforced |
| `account:licenses:read` | Read the caller's licenses (masked key preview) and downloadable kit versions | Same | Enforced |
| `account:financial:read` | Read commissions, payouts, loyalty offers and upgrades; reveals order amounts, referral revenue and earnings, and contributor revenue and commission rate | Same; also added to the exchange of `account_list_orders`, `account_get_order`, `account_get_referrals`, `contributor_get_overview` and `contributor_list_periods` when held, so the API returns those fields only to a caller who granted it | Enforced |
| `account:upgrades:write` | Create a binding upgrade quote (never pay it); needs `account:financial:read` too | Same | Enforced |
| `account:teams:read` | Read the teams the caller owns or belongs to, their capacity and seats | Same | Enforced |
| `account:teams:manage` | Create and rename the caller's teams, invite members, remove seats (confirmed) | Same; the API enforces owner-only rules | Enforced |
| `account:security:read` | Read the caller's devices, CLI sessions, API key metadata and connected apps | Same | Enforced |
| `account:security:manage` | Revoke the caller's device, CLI session or connected app (confirmed) | Same | Enforced |
| `contributor:read` | Read the caller's Contributor Program status, policy, contributions, periods, missions and publications | Same ([`modules/contributor/`](../packages/core/src/modules/contributor/)); the delegated token is for the Contributor API audience | Enforced |
| `contributor:write` | Propose a mission, submit a publication for admin review, withdraw one (confirmed) | Same | Enforced |

`mcp:manage` is never a default scope. Holding `mcp:invoke` together with `mcp:manage` reduces the
management API to read only ([ADR 0005](adr/0005-separation-of-duties.md)).

## Operation matrix

### MCP endpoint (`/mcp`)

| Operation                                                                                                                                                                                                                                                                                                                                                                                                                                              | Scope needed                                                                                                                                                                                | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server_info`, `server_health`                                                                                                                                                                                                                                                                                                                                                                                                                         | None                                                                                                                                                                                        | Diagnostics ([`diagnostics-tools.ts`](../packages/core/src/tools/diagnostics-tools.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `skills/list`, `skills/get`, `resources/read` on `skill://`                                                                                                                                                                                                                                                                                                                                                                                            | `skills:read`                                                                                                                                                                               | Native Skills over MCP ([`skill-provider.ts`](../packages/core/src/skills/skill-provider.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `skills_search`, `skills_list_available`, `skills_read`                                                                                                                                                                                                                                                                                                                                                                                                | `skills:read`                                                                                                                                                                               | Compatibility tools ([`skill-compat-tools.ts`](../packages/core/src/tools/skill-compat-tools.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mcp_list_servers`, `mcp_search_tools`, `mcp_list_tools`, `mcp_get_tool`                                                                                                                                                                                                                                                                                                                                                                               | `mcp:discover`                                                                                                                                                                              | [`meta-discovery-tools.ts`](../packages/core/src/modules/gateway/meta-discovery-tools.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `mcp_diagnose`                                                                                                                                                                                                                                                                                                                                                                                                                                         | `mcp:discover`                                                                                                                                                                              | Read-only health of one connection, without the free-text error and with only the number of OAuth scopes ([`meta-diagnose-tool.ts`](../packages/core/src/modules/gateway/meta-diagnose-tool.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `capabilities_search`, `decisions_route`, `decisions_test`, `decisions_get_config`                                                                                                                                                                                                                                                                                                                                                                     | `mcp:discover`                                                                                                                                                                              | Unified discovery and the Decision Layer ([`decision-tools.ts`](../packages/core/src/modules/gateway/decision-tools.ts)): every answer is built from the caller's own candidate set, so upstream tools and upstream resources and prompts appear only with `mcp:invoke` too, skills only with `skills:read`, the policy summary only with `mcp:manage`. Candidates pass the enabled state, the effective exposure profile, the owner's policies and the tool state gates before ranking; a tool that needs approval is listed with `approvalRequired: true`. Searches, routes and dry runs count against the owner's `decision_query` limit; `decisions_test` never stores anything. No result grants permission ([ADR 0025](adr/0025-unified-discovery-and-decision-layer.md)) |
| `observability_get_overview`, `observability_list_errors`, `observability_search_logs`, `observability_get_log`, `observability_get_invocation`, `observability_get_telemetry_status`, `observability_search_audit`, `observability_search_traces`, `observability_get_trace`, `observability_get_usage`, `observability_list_usage_tools`, `observability_export_usage`, `observability_get_usage_dictionary`, `observability_get_telemetry_controls` | `observability:read`                                                                                                                                                                        | Read-only `diagnostics/v1` and `usage/v1` views of the caller's own audit records, stored request traces, health and usage aggregates; each call counts against the `observability_query` limit ([`observability-tools.ts`](../packages/core/src/modules/gateway/observability-tools.ts), [ADR 0019](adr/0019-hybrid-observability-diagnostics.md))                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `observability_get_health_snapshot`, `observability_list_incidents`, `observability_get_incident`                                                                                                                                                                                                                                                                                                                                                      | `observability:read`                                                                                                                                                                        | Read-only functional health and the caller's Attention Inbox; reading evaluates the inbox, and changing an incident is the REST management change ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-health-snapshot-and-attention-inbox))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `observability_list_approvals`, `observability_get_approval`                                                                                                                                                                                                                                                                                                                                                                                           | `observability:read`                                                                                                                                                                        | Read-only approval cards of the caller's own approvals: exact target, impact, current revision, expiry and, while pending, the approval page URL; never the arguments, and nothing here decides ([`approval-cards.ts`](../packages/core/src/modules/gateway/approval-cards.ts), [ADR 0024 addendum](adr/0024-gateway-owned-mcp-apps.md#addendum-approval-cards-p1-views-shared-tokens-and-a-browser-check))                                                                                                                                                                                                                                                                                                                                                                     |
| `observability_list_attention_rules`                                                                                                                                                                                                                                                                                                                                                                                                                   | `observability:read`                                                                                                                                                                        | Read-only: the caller's Attention Inbox rule settings, defaults filled in; changing one is the REST management change `PATCH /api/v1/observability/attention/rules/{rule}` ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-attention-inbox-rule-settings-and-notifications))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `observability_list_shares`, `observability_get_share`                                                                                                                                                                                                                                                                                                                                                                                                 | `observability:read`                                                                                                                                                                        | Read-only: the shares the caller created or that name them, and one share's frozen snapshot; a recipient's read is counted and audited in the owner's trail (`audit_unavailable` when that record cannot be stored). Exporting, sharing and revoking are REST management changes ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-diagnostics-export-and-sharing))                                                                                                                                                                                                                                                                                                                                                                                             |
| `observability_tenant_get_overview`, `observability_tenant_search_audit`                                                                                                                                                                                                                                                                                                                                                                               | `observability:tenant`                                                                                                                                                                      | Read-only tenant view of one organization the caller registered (`orgId`), for an admin named in `EMA_ADMIN_SUBJECTS` (`principal_not_allowed`, audited, otherwise; another admin's organization is `not_found`); each call counts against `observability_query` ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-tenant-and-operator-views))                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `observability_operator_get_overview`, `observability_operator_get_health`                                                                                                                                                                                                                                                                                                                                                                             | `observability:operator`                                                                                                                                                                    | Read-only instance-wide aggregates and exact per-process health, for an operator named in `OBSERVABILITY_OPERATOR_SUBJECTS` (`principal_not_allowed`, audited, otherwise); never one owner's records or ids; each call counts against `observability_query` ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-tenant-and-operator-views))                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `mcp_call_tool`                                                                                                                                                                                                                                                                                                                                                                                                                                        | `mcp:invoke`                                                                                                                                                                                | Plus policy, fingerprint and single-use approval checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Direct tools `<connection>__<tool>` in `tools/list` and `tools/call`                                                                                                                                                                                                                                                                                                                                                                                   | `mcp:discover` and `mcp:invoke`                                                                                                                                                             | Listed per the owner's default exposure profile and called through the same checks as `mcp_call_tool` ([`direct-tools.ts`](../packages/core/src/modules/gateway/direct-tools.ts), [ADR 0007](adr/0007-exposure-profiles-and-modes.md)); with either scope missing, none is listed or callable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `build_with_ak_*` reads (`get_analytics`, `list_listings`, `get_listing`, `get_blocks`, `check_slug_availability`, `list_media_assets`) and local tools (`validate_listing`, `list_templates`, `apply_template`)                                                                                                                                                                                                                                       | `build-with-ak:read`                                                                                                                                                                        | Remote reads exchange the caller's token for a delegated `build-with-ak:read` API token ([`tools.ts`](../packages/core/src/modules/build-with-ak/tools.ts)); local tools make no request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `build_with_ak_*` writes (`create_listing`, `update_listing`, `submit_listing`, `patch_block`, `reorder_blocks`, `create_upload_intent`, `finalize_media`, `upload_media_payload`)                                                                                                                                                                                                                                                                     | `build-with-ak:write`                                                                                                                                                                       | The delegated API token holds only `build-with-ak:write`; writes are never retried                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `resources/read` on `build-with-ak://...`, the Build with AK `prompts/get` and `completion/complete`                                                                                                                                                                                                                                                                                                                                                   | `build-with-ak:read`                                                                                                                                                                        | Listed only with the scope; `remote/listing` and `remote/analytics` read through the API ([`content.ts`](../packages/core/src/modules/build-with-ak/content.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `account_*` reads and changes (30 tools, listed in the [README](../README.md#what-works-now))                                                                                                                                                                                                                                                                                                                                                          | The tool's scopes (see the scope registry)                                                                                                                                                  | Each exchanges the caller's token for a delegated Account API token with exactly those scopes ([`tools.ts`](../packages/core/src/modules/account/tools.ts)); changes carry an `Idempotency-Key`; removals and revocations take a preview call and a confirming call ([ADR 0010](adr/0010-first-party-account-and-contributor-modules.md))                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `contributor_*` reads and changes (11 tools)                                                                                                                                                                                                                                                                                                                                                                                                           | `contributor:read` or `contributor:write`                                                                                                                                                   | Same, for the Contributor API audience ([`tools.ts`](../packages/core/src/modules/contributor/tools.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `resources/list`, `resources/templates/list`, `prompts/list`                                                                                                                                                                                                                                                                                                                                                                                           | None (entries need scopes)                                                                                                                                                                  | First-party entries listed with `mcp:discover`, federated ones with `mcp:discover` and `mcp:invoke`; without them the gateway adds nothing, and no list is challenged ([`content-source.ts`](../packages/core/src/modules/gateway/content-source.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `resources/read` on `agentkit-mcp://gateway/...`, first-party `prompts/get` and `completion/complete`                                                                                                                                                                                                                                                                                                                                                  | `mcp:discover`                                                                                                                                                                              | Read-only views of the caller's own effective profile and connection diagnostics, and static prompts; the policy summary (`agentkit-mcp://gateway/policy-summary`) also needs `mcp:manage` and is listed only with it ([`first-party-resources.ts`](../packages/core/src/modules/gateway/first-party-resources.ts), [`first-party-prompts.ts`](../packages/core/src/modules/gateway/first-party-prompts.ts))                                                                                                                                                                                                                                                                                                                                                                    |
| `resources/read` on `agentkit-mcp://upstream/...`, `prompts/get` and `completion/complete` for `<connection>__<prompt>` or a federated template                                                                                                                                                                                                                                                                                                        | `mcp:discover` and `mcp:invoke`                                                                                                                                                             | Proxied through the tool call checks: rate limit (completions use their own `completion` bucket), profile coverage, `invoke` policy (an approve rule refuses), approved fingerprint, argument checks, template expansion checks, request budget, result cap, scrubbing and audit ([`federated-content.ts`](../packages/core/src/modules/gateway/federated-content.ts))                                                                                                                                                                                                                                                                                                                                                                                                          |
| `resources/read` on `ui://agentkit-mcp/...` (MCP Apps views)                                                                                                                                                                                                                                                                                                                                                                                           | The view's gate: signed in for `capabilities`, `mcp:discover` for `connections`, `tool-review` and `artifacts`, `observability:read` for `operations`, `approvals`, `attention` and `usage` | Only with `MCP_APPS_ENABLED`, on a 2026-07-28 request that declares `io.modelcontextprotocol/ui` with `text/html;profile=mcp-app`, and only when a tool the view renders is registered for the caller; anything else, a missing scope included, is resource-not-found and never challenged. Views are not listed. Such a request also sees `_meta.ui.resourceUri` on the linked tools; tool results do not change, and drill-downs are ordinary calls of read-only tools under their own scopes, and the approvals view's decide button only asks the host to open the approval page (`ui/open-link`) ([`mcp-apps.ts`](../packages/core/src/apps/mcp-apps.ts), [ADR 0024](adr/0024-gateway-owned-mcp-apps.md))                                                                  |

Anonymous callers hold no scope, so they never see a gateway tool. The owner's default exposure
profile also scopes the discovery tools and `mcp_call_tool`: a connection or tool it leaves out
answers like a missing one, and it scopes federated resources and prompts the same way: they are
served only on a connection the profile exposes and, when the profile names tools, on which it
names at least one tool. The server advertises `tools.listChanged: false`, `resources.listChanged: false`,
`prompts.listChanged: false` and `completions`. A signed-in caller missing a scope for a gateway
`resources/read`, `prompts/get` or `completion/complete` gets the HTTP 403 scope challenge naming
the scopes the operation needs before dispatch; an anonymous caller gets not found.

### Management API (`/api/v1`, `mcp:manage`)

Read routes (GET) work with any `mcp:manage` token. Change routes (POST, PATCH, DELETE) answer
`403 separation_of_duties` when the token also holds `mcp:invoke`, and the refusal is audited
([`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts)).

| Area                   | Routes (source owns the exact shape)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connections            | [`rest-connections.ts`](../packages/core/src/modules/gateway/rest-connections.ts): create, list, read, update (`PATCH` with `enabled`, `trustAnnotations`, `autoApproveContent` or `credential`; `trustAnnotations: true` is the owner vouching for the upstream's tool annotations, so its used read-only tools may fill a hybrid listing; `autoApproveContent: true` approves the connection's never-approved resources, templates and prompts, the waiting ones at once (the audit event counts them as `approvedPendingItems`) and new ones at refresh, never a changed one; both are shown on every connection response), delete, refresh; `POST /connections/{id}/test` (initialize plus one `tools/list` page) and `GET /connections/{id}/health` |
| Config import          | [`rest-import.ts`](../packages/core/src/modules/gateway/rest-import.ts): `POST /connections/import/preview` and `POST /connections/import/apply` (re-planned on the server; remote Streamable HTTP entries only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Upstream OAuth         | [`rest-oauth.ts`](../packages/core/src/modules/gateway/rest-oauth.ts): `POST /connections/{id}/oauth/start` and `POST /connections/{id}/oauth/complete`; see [Upstream OAuth](#upstream-oauth)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Tools                  | [`rest-tools.ts`](../packages/core/src/modules/gateway/rest-tools.ts): list, enable or disable, approve a reviewed fingerprint                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Resources and prompts  | [`rest-catalog-items.ts`](../packages/core/src/modules/gateway/rest-catalog-items.ts): `GET /resources` (resources and templates) and `GET /prompts`, paged, optional `connectionId`; `POST /resources/approve` and `POST /prompts/approve` approve a reviewed fingerprint (`404 not_found`, `409 fingerprint_mismatch`)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Approvals and policies | [`rest-approvals.ts`](../packages/core/src/modules/gateway/rest-approvals.ts): list, read (`GET /approvals/{id}`) and decide approvals; list, create and delete policies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Enterprise (EMA)       | [`rest-ema.ts`](../packages/core/src/modules/gateway/rest-ema.ts), only with `EMA_ENABLED`: `/ema/orgs` and below (organizations, which `PATCH` disables or re-enables, issuers with `rotate`, clients, policies, links, grants with `revoke`) for a `user` principal named in `EMA_ADMIN_SUBJECTS`, on organizations it created (else `403 principal_not_allowed` or `404`); `POST /ema/links/preview`, `POST /ema/links/confirm`, `GET /ema/links`, `POST /ema/links/{id}/consent` and `DELETE /ema/links/{id}` for any `user` principal, on links bound to itself                                                                                                                                                                                     |
| Exposure profiles      | [`rest-profiles.ts`](../packages/core/src/modules/gateway/rest-profiles.ts): `GET /profiles` (with the `effective` profile, the built-in hybrid default while none is stored), `POST /profiles`, `GET`, `PATCH` and `DELETE /profiles/{id}`; `isDefault: true` moves the owner's single default; deleting the default or demoting it with `isDefault: false` returns the owner to the built-in default, which reaches every connection, so removing a restrictive default widens reach                                                                                                                                                                                                                                                                   |
| MCP Events (flagged)   | [`rest-events.ts`](../packages/core/src/modules/gateway/rest-events.ts), mounted only with `MCP_EVENTS_ENABLED`: `GET /events/types`, webhook subscriptions (`POST` answers the signing secret once; creating, verifying and deleting need a person's own token, never a service or delegated token), `POST /events/subscriptions/{id}/verify`, `DELETE`, and redacted `GET /events/subscriptions/{id}/deliveries`; see [ADR 0015](adr/0015-mcp-events-webhook-gateway.md)                                                                                                                                                                                                                                                                               |
| Decisions              | [`rest-decisions.ts`](../packages/core/src/modules/gateway/rest-decisions.ts): `GET /capability-search`, `GET /decisions/route` and `POST /decisions/test` preview what the owner's MCP sessions holding `mcp:discover` and `mcp:invoke` may use (skills only when the token also holds `skills:read`) and count against `decision_query` (the dry run is also a change request: separation of duties and `api_mutation`); `GET /decisions/config`; `PUT /decisions/config` replaces the owner's preference rules with an optional `revision` (`409 conflict` when it changed), committed with its durable audit record, and is refused to a service principal                                                                                           |

Approval decisions add two more checks: the decider must be a `user` principal (never a service
principal or delegated actor), and the deciding client must differ from the requesting client
([`approvals.ts`](../packages/core/src/policy/approvals.ts)).

### Observability API (`/api/v1/observability`, `observability:read`)

Mounted only with `OBSERVABILITY_ENABLED=true`; otherwise every path under the prefix answers
`404 observability_disabled`, with or without a token.

[`rest-observability.ts`](../packages/core/src/modules/gateway/rest-observability.ts) serves
`GET /overview`, `/errors`, `/logs`, `/logs/{id}`, `/invocations/{id}`, `/audit`, `/traces`,
`/traces/{traceId}`, `/health`, `/health/snapshot`, `/incidents`, `/incidents/{id}`, `/telemetry`,
`/telemetry/controls`, `/usage`, `/usage/tools`, `/usage/export`, `/usage/dictionary`, `/approvals`
and `/approvals/{id}`, each (but `/health`) the twin of an `observability_*` tool and validated by the same schemas
([`views.ts`](../packages/core/src/observability/views.ts),
[`trace-views.ts`](../packages/core/src/observability/trace-views.ts),
[`usage-views.ts`](../packages/core/src/observability/usage-views.ts),
[`approval-views.ts`](../packages/core/src/observability/approval-views.ts)). These routes need `observability:read`,
not `mcp:manage`: a token without it gets `403 insufficient_scope` naming the scope, whatever else
it holds. Every answer covers only the token subject's own rows; another owner's record or
invocation answers `404 not_found`. The gateway reads no `userId` or `viewAs` parameter, and an
unknown query parameter is `400 invalid_request`. Windows are at most 7 days (default the last 24
hours, never past now); pages hold at most 100 records; `cursor` is sealed with the instance keyring
and bound to its owner, window and filters; a later page may repeat each filter exactly or leave
it out, and a changed filter or `until`, a foreign or a forged cursor is `400 invalid_cursor`. Each request counts against the owner's `observability_query` limit (60 a
minute, 5,000 a day); a refusal is `429 rate_limited` with `Retry-After`, audited as
`gateway.observability.query` once per window.

`/approvals` and `/approvals/{id}` answer read-only approval cards of the caller's own approvals
(default `status=pending`, at most 25 per page, `offset` paging): the exact target (connection,
tool, tool fingerprint and argument digest), the tool's risk, state, annotations and revision as the
catalog has them now with `boundToCurrent`, the expiry and, while pending, `approvalUrl`. They never
carry the arguments, which only `GET /api/v1/approvals/{id}` (behind `mcp:manage`, audited per read)
shows, and nothing under this prefix decides an approval: deciding stays
`POST /api/v1/approvals/{id}/decision` from a person on a client other than the requester's.

`/audit` also polls: every answer carries a sealed `pollCursor` and `pollIntervalSeconds`, and
`after=<pollCursor>` (never with `cursor`, `since` or `until`) returns newer records oldest first,
at most `limit` per answer with `more` while a backlog remains. Records of the last 5 seconds are
left for the next poll, so delivery is at least once for records committed within 5 seconds of
their timestamp: deduplicate by `id`. A record committed later than that, or stamped by a clock more
than 5 seconds behind, can be missed by polling; a windowed search still returns it. A poll cursor bound to
other filters or older than 7 days is `400 invalid_cursor`.

`/traces` lists the caller's stored requests (window, `traceId`, `spanId`, `invocationId`,
`connectionId`, `error`, `minDurationMs`; newest first, same cursor rules as `/logs` under its own
cursor purpose) and `/traces/{traceId}` answers one trace as a waterfall with the caller's related
audit records. Traces are stored only under the subject of a verified token, sampled and capped
(every answer reports the settings), so a missing trace is not proof that a request never happened.
An incoming `traceparent` never grants access: a trace with none of the caller's requests, or a
malformed trace id, is `404 not_found`, and owners sharing a trace id each see only their own
requests ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-trace-explorer)).

`/usage` reports the caller's own usage over a window of at most 31 days (default 7), computed on
read from the caller's own records; every figure carries unit, provenance, freshness and coverage,
an unrecorded figure is `null` (never 0). Cost is an `estimate` from the operator's infrastructure
rate card (`USAGE_RATE_CARD`) labelled with its currency and version, never a bill, or `unknown`
without one; provider token cost is always `unknown`. `/usage/tools` pages per-tool counts
(at most 200 tools) with a cursor sealed under its own purpose and bound to owner, window and
filters (`400 invalid_cursor` otherwise). `/usage/export` answers the same report as sanitized CSV or
JSON text; it holds aggregates only, never records, so it needs no separate export scope.
`/telemetry/controls` is read-only: no route or tool changes telemetry settings, which stay
operator environment only (retention and trace quota, OTLP export, the rate card and the product
analytics opt-in), so these routes add no write path. Product analytics is off unless the operator
sets `PRODUCT_ANALYTICS_OPT_IN=true`, and even then nothing is sent, because no receiver exists; its
payload preview holds configuration-derived switches only, never ids, names or counts, and the
volume aggregates it defines are never computed for an `observability:read` caller. No usage
answer carries instance-wide counts, other owners' data or their times, and its buckets are UTC
days. `since` and `until` are the caller's to choose to
the millisecond, so a caller may narrow the window down to individual calls of their own, which
`observability_search_logs` already shows exactly
([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-usage-analytics-and-telemetry-controls),
[cost and controls addendum](adr/0019-hybrid-observability-diagnostics.md#addendum-usage-cost-attribution-and-separate-telemetry-controls)).

`/health/snapshot` reports liveness, readiness, a gateway-wide aggregate without counts, other
owners' ids or times finer than the minute, and the caller's functional signals, each `healthy`,
`degraded`, `failing`, `unknown` or `disabled`. `/incidents` (filters `status`, `severity`, `rule`;
cursor rules as above under its own purpose) and `/incidents/{id}` read the caller's Attention
Inbox; the snapshot and the first page evaluate it from recorded state only, never by contacting an
upstream. The two changes under the prefix, `POST /incidents/{id}/acknowledge` and `/resolve`, are
management changes, not reads: they need `mcp:manage` (a token without it gets
`403 insufficient_scope` naming `mcp:manage`, and `observability:read` does not stand in for it),
are refused with `separation_of_duties` to a token that also holds `mcp:invoke` and with
`principal_not_allowed` to anyone but a person signed in directly, count against `api_mutation`
instead of `observability_query`, and commit with their durable audit record or not at all
(`503 audit_unavailable`); a change out of order is `409 invalid_transition`. No MCP tool changes an
incident ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-health-snapshot-and-attention-inbox)).

`GET /attention/rules` and `/attention/rules/{rule}` read the caller's Attention Inbox rule settings
(the twin of `observability_list_attention_rules`). `PATCH /attention/rules/{rule}` changes them
and is gated exactly like acknowledging an incident: `mcp:manage`, never `observability:read`,
refused with `separation_of_duties` and `principal_not_allowed` as above, charged to
`api_mutation`, committed with its durable audit record or not at all (`503 audit_unavailable`); a
setting the rule does not support is `400 invalid_setting`. No MCP tool changes a rule
([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-attention-inbox-rule-settings-and-notifications)).

`POST /exports` exports a filtered window (at most 7 days) of the caller's audit records or stored
request summaries as JSON or CSV: up to 500 records inline (`200`), or for a larger audit window
with artifacts enabled a job (`202`, poll `GET /api/v1/jobs/{id}`; the result names an artifact of
up to 5,000 records, downloaded through `POST /api/v1/artifacts/{id}/download`). `POST /shares`
freezes a snapshot of up to 200 records as the caller's artifact and shares it read-only with 1 to
10 named token subjects already known to the gateway, until it expires (5 minutes to 7 days) or
`POST /shares/{id}/revoke`. These three are management changes that need **both** `mcp:manage` and
`observability:read` (`403 insufficient_scope` naming both), are refused with
`separation_of_duties` and `principal_not_allowed` as above, count against `api_mutation` and
against `observability_query` (2 units per started day of an audit window, 2 for traces), and
commit with their durable audit record or not at all (`503 audit_unavailable`). `GET /shares`
(`role=owned|received`, sealed cursor) and `GET /shares/{id}` are reads (twins of
`observability_list_shares` and `observability_get_share`); a share the caller neither owns nor is
named on, or an ended one for a recipient, is `404 not_found`, and a recipient's read is counted and
audited in the owner's trail before it is answered
([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-diagnostics-export-and-sharing)).

Delegated, service and enterprise principals never hold `observability:read` (it is narrowed away
from their effective scopes), so this view is a person's own, signed in directly; the tenant and
operator views below are separate routes behind their own scopes and never mix into these answers
([ADR 0019](adr/0019-hybrid-observability-diagnostics.md)).
Answers, refusals included, carry `Cache-Control: no-store`.

### Tenant and operator views (`/api/v1/observability/tenant`, `/api/v1/observability/operator`)

[`rest-observability-views.ts`](../packages/core/src/modules/gateway/rest-observability-views.ts)
mounts both ahead of the person's API whenever `OBSERVABILITY_ENABLED=true` (off, the person API's
`404 observability_disabled` covers these paths too). A view the instance does not serve answers
`404 view_disabled` without reading the token: the tenant view needs `EMA_ENABLED`, the operator
view `OBSERVABILITY_OPERATOR_SUBJECTS`. Each has its own gate, in this order: a valid bearer token
(`401 invalid_token`); the view's scope, `observability:tenant` or `observability:operator`
(`403 insufficient_scope` naming it; `observability:read`, `mcp:manage` and the other view's scope
never stand in for it, and delegated, service and enterprise principals have both narrowed away);
one `observability_query` unit (`429 rate_limited`); then the instance's own entitlement, a person
signed in directly whose subject is in `EMA_ADMIN_SUBJECTS` or `OBSERVABILITY_OPERATOR_SUBJECTS`
(`403 principal_not_allowed`, audited as `gateway.observability.tenant.query` or
`gateway.observability.operator.query`). Only `GET` is served; reads are not audited.

- `GET /tenant/{orgId}/overview` and `GET /tenant/{orgId}/audit` (twins of
  `observability_tenant_get_overview` and `observability_tenant_search_audit`) answer for an
  organization the caller registered; any other id, another admin's included, is
  `404 not_found`. They read only the records whose `enterprise` names that organization and whose
  subject has an active link to it now: never a member's own activity outside the organization,
  never another organization's, and a member who unlinks leaves the view. The audit route takes the
  person Audit Explorer's filters, pages and polls; its cursors are sealed to the view, the
  organization and the admin, so they open nowhere else (`400 invalid_cursor`). No process-wide
  figure is part of a tenant answer.
- `GET /operator/overview` and `GET /operator/health` (twins of
  `observability_operator_get_overview` and `observability_operator_get_health`) are the only
  answers that carry instance-wide aggregates and exact per-process counts and times; they never
  carry one owner's records, record ids or subjects.

### Approval continuation

A held call reaches the person who decides it through the approval page, `APPROVAL_PAGE_URL`
(default `<issuer>/account/mcp/approvals`), linked as `<page>/<approvalId>?resource=<resource>`
([`approval-continuation.ts`](../packages/core/src/modules/gateway/approval-continuation.ts)). The
AgentKit authorization server serves that page for the hosted gateway: the person signs in there
with their own browser session, and the page reads `GET /approvals/{id}` and decides through
`POST /approvals/{id}/decision` with a short-lived `mcp:manage` token of its own client, which no
agent holds. The separation of duties above therefore holds for every decision made on the page.
That no agent holds the page's client is enforced by the authorization server's client
configuration, not by this gateway: it is the residual risk of separation of duties described above.

- **Every host** gets `approvalUrl` next to `approvalId` in the `approval_required` answer, and can
  repeat the exact call with `approvalId` once a person approved it, as before.
- **A 2026-07-28 client that declares `elicitation.url`** gets the page in-band instead: an
  `input_required` result with one URL elicitation under the key `approval` and a `requestState`.
  The state is sealed with the deployment data key under the owner and binds the approval id, the
  connection, the tool, its fingerprint, the argument digest, a digest of the caller (owner, client
  and grant) and the approval's expiry. On the retry the gateway opens the state, checks each of
  those against the retried call and consumes the approval with the same single-use check an
  `approvalId` retry uses, which also refuses a tool whose fingerprint changed after the decision.
  A tool whose fingerprint already differs from the state's answers `approval_invalid` at once
  instead of asking again for an approval that could never be used. A still-pending approval is
  awaited for up to 15 seconds (reads back off from 1 to 4 seconds, and the wait ends without
  another read or audit row when the caller cancels) and then asked for again with a fresh state; a denied one answers
  `approval_denied`; a `decline` or `cancel` answer returns `approval_declined` without using the
  approval, which the page or the `ak` CLI can still decide while it is pending. A state that does
  not open, has expired or does not match the call answers `approval_invalid`. Every refusal is
  audited as `gateway.approval.consume` with its reason (`invalid_state`, `tool_changed`,
  `declined`, `denied`, `mismatch`, ...).
- **Arguments for the page.** The held call's arguments are stored sealed with the approval while
  it waits (at most 16 KB of canonical JSON; a larger call shows only its digest). Credential
  values are hidden first: values under keys that name a credential (token, secret, password, API
  key, cookie, authorization, ...), the connection's own stored credential values, and
  credential-shaped strings (bearer and basic credentials, JWTs, URL userinfo or sensitive query
  values). Nothing else is hidden or truncated, and `argumentsRedacted` tells the page when a value
  was. The sealed blob carries the approval's argument digest, and `GET /approvals/{id}` returns
  the arguments only when that digest matches, only to a person acting directly (the principals
  that may decide), and audits each such read as `gateway.approval.read_arguments`. They are
  cleared by any decision and by the consume, and each new approval request also clears those of up
  to 100 approvals that expired undecided, in the same batch as its insert (a partial index keeps
  that lookup to the rows still holding arguments); on a deployment with no new approval request
  they stay sealed until the next one.

The 2025-11-25 `-32042` URL elicitation error is not used: its retry carries no approval id.

### Web console (`/console`, `CONSOLE_ENABLED`)

Mounted only with `CONSOLE_ENABLED=true` (it needs the gateway module and `DATA_ENCRYPTION_KEYS`);
otherwise every `/console` path is `404`. The console is a management client that a person runs in
a browser; it has no scope or authority of its own
([ADR 0023](adr/0023-web-console-framework-and-session.md),
[`console/routes.ts`](../packages/core/src/console/routes.ts)).

**Who may sign in.** The pasted token passes the same acceptance rules as any bearer token
(signature, issuer, audience, expiry, owner pin). Then the principal must be a `user` (service,
delegated and enterprise principals are refused with `403 principal_not_allowed`), must not hold
`mcp:invoke` (`403 separation_of_duties`), and must hold `mcp:manage`, `observability:read` or both
(`403 insufficient_scope`). These three refusals are recorded as `console.session.create` with
outcome `denied`, best effort: a refusal grants nothing, so a lost record never changes the answer.
A token that does not verify is `401 invalid_token` and is not audited. A successful sign-in fails
closed: its `console.session.create` record is stored before the cookie is set, and when it cannot
be stored the answer is `503 audit_unavailable` with no cookie. Every sign-in attempt of a verified
token, refused or not, is charged to the person's `api_mutation` limit (`429 rate_limited` with
`Retry-After`), so a valid token cannot grow the audit log without bound.

**The session.** The token, a random CSRF token and the expiry are sealed into one cookie,
`__Host-akmcp_console` (`akmcp_console` on loopback HTTP): HttpOnly, `SameSite=Strict`, `Path=/`,
`Secure` over HTTPS. It expires with the token, or after 8 hours, whichever is first.

| Route                                                          | Purpose                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /console/session`                                        | Sign in with `{"token": "..."}` (`application/json`, at most 8 KiB, token at most 2,400 characters). Needs a same-origin `Origin`. Answers `201` with the session view (subject, client, scopes, expiry, CSRF token, and the trusted approval page and resource it links decisions to) and sets the cookie |
| `GET /console/session`                                         | The session view, or `401 no_session`                                                                                                                                                                                                                                                                      |
| `DELETE /console/session`                                      | Sign out: needs `x-console-csrf`; clears the cookie and records `console.session.end` best effort (the cookie is cleared even when the record cannot be stored, so signing out always works)                                                                                                               |
| `GET`, `HEAD` `/console/api/v1/{path}`                         | Replayed to `/api/v1/{path}` with the session's token as the bearer, so the route's own scope, separation-of-duties, owner and rate-limit checks apply unchanged. A `401` from the API clears the cookie                                                                                                   |
| `POST`, `PATCH` `/console/api/v1/{path}` (listed changes only) | Replayed the same way, for the changes listed below only. Needs `x-console-csrf`; never retried by the page. Any other method or path answers `405 method_not_allowed` with `Allow`, and a body field outside the change's list answers `403 field_not_allowed`, both without reaching the API             |
| `GET /console`, `GET /console/{page}`                          | The app shell (`no-store`); `503` when this build has no console bundle                                                                                                                                                                                                                                    |
| `GET /console/assets/{name}`                                   | Content-hashed script and style files (`immutable`)                                                                                                                                                                                                                                                        |

The changes the console replays (`CONSOLE_CHANGES` in
[`console/routes.ts`](../packages/core/src/console/routes.ts)); each lands on the documented
`/api/v1` route with that route's own checks, audit and error codes:

| Change                                                               | Body fields the proxy passes                         |
| -------------------------------------------------------------------- | ---------------------------------------------------- |
| `POST /connections`, `POST /connections/import/preview` and `/apply` | any (the route validates them)                       |
| `PATCH /connections/{id}`                                            | `enabled` only                                       |
| `POST /connections/{id}/test` and `/refresh`                         | any                                                  |
| `POST /connections/{id}/oauth/start` and `/complete`                 | any                                                  |
| `PATCH /connections/{id}/tools/{name}`                               | `enabled`, `approve`, `fingerprint`                  |
| `POST /resources/approve`, `POST /prompts/approve`                   | any                                                  |
| `POST /profiles`                                                     | `name`, `mode`, `hybridLimit`, `pinned`, `isDefault` |
| `PATCH /profiles/{id}`                                               | `mode`, `hybridLimit`, `pinned`                      |
| `POST /observability/incidents/{id}/acknowledge` and `/resolve`      | any                                                  |
| `PATCH /observability/attention/rules/{rule}`                        | any                                                  |

The console never decides an approval: it lists them and links to the trusted approval page
(`APPROVAL_PAGE_URL`). A body that is not a JSON object reaches the route, which refuses it with its
own validation error.

Session and API requests with a foreign `Origin` or a `Sec-Fetch-Site` other than `same-origin`
answer `403 forbidden_origin`. Console-only error codes: `401 no_session` (no or expired session),
`403 csrf_failed` (missing or wrong `x-console-csrf`), `400 token_too_large`,
`405 method_not_allowed` (a change the console does not replay),
`403 field_not_allowed` (a body field the console does not send for that change), `415 unsupported_media_type`,
`429 rate_limited` (sign-in attempts over the `api_mutation` limit), `503 audit_unavailable` (the
sign-in could not be recorded, no session opened) and `503 temporarily_unavailable` (token
verification or the rate limit check is down). Every
console answer carries the console CSP, `X-Frame-Options: DENY`, `nosniff` and
`Referrer-Policy: no-referrer`.

### Public routes

With `EMA_ENABLED=true`, the EMA authorization server metadata and `POST /api/v1/ema/token`
([`rest-ema-token.ts`](../packages/core/src/modules/gateway/rest-ema-token.ts)) need no gateway
token: the token endpoint authenticates the organization's client and the ID-JAG itself (see
[enterprise principals](#enterprise-principals-enterprise-managed-authorization)).

`/`, `/healthz` and the protected resource metadata need no token. They expose the version,
deployment label, resource URL, issuer and advertised scopes, none of which are secrets.

With the gateway module enabled, three more public routes serve upstream OAuth
([`rest-oauth.ts`](../packages/core/src/modules/gateway/rest-oauth.ts)):

| Route                                                               | Purpose                                                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/v1/oauth/client-metadata.json`                            | The gateway's client ID metadata document; only on a public HTTPS origin, else `404`                                                                                                                   |
| `GET /api/v1/oauth/callback` and `GET /api/v1/oauth/callback/{key}` | The authorization server's redirect target. Authorized by the single-use state alone; parks the code and renders a confirmation page. Never stores tokens. Rate limited per client address (see below) |
| `POST` to the same callback paths                                   | The confirmation page's form (state plus a nonce shown only to that browser). Renders the one-time confirmation code. Never stores tokens                                                              |

### Upstream OAuth

Tokens for an upstream are stored only after the owner confirms through the authenticated API:

1. `POST /connections/{id}/oauth/start` (optional `scope`, optional pre-registered `client`)
   discovers the authorization server and returns `authorizationUrl`, `expiresAt`, `issuer`,
   `resource`, `scope`, `registration` and `redirectUri`. The flow lasts 10 minutes. Each owner may
   hold 20 pending flows and start 30 per hour (rate limit bucket `oauth_start`), both counted over
   every client of a service owner and checked before any outbound request; a start also counts as
   a management change.
2. The browser returns to the callback (`GET`), which checks the state, the callback path and RFC
   9207 `iss`, parks the code and asks the person to confirm.
3. The confirm button (`POST`) shows a confirmation code `XXXXX-XXXXX`.
4. `POST /connections/{id}/oauth/complete` with `{"code": "XXXXX-XXXXX"}` redeems it for the
   owner's own connection, exchanges the code, stores the grant and tests the connection. Five
   wrong codes drop the flow.

The callback path is `/api/v1/oauth/callback/{key}` (unique to the issuer) for dynamically
registered and pre-registered clients, and `/api/v1/oauth/callback` for a client ID metadata
document. An `oauth` credential can never be submitted through the API.

One start makes at most 10 outbound requests (probe, metadata, registration), and each metadata
fetch follows at most one redirect; a start that needs more answers `discovery_failed`. The
callback routes (both steps) answer a malformed `state` or `nonce` with the `400` page before any
database access. A request that matches a live flow is charged against 20 per minute per client
network (rate limit bucket `oauth_callback`, keyed by a hash of the IPv4 address or IPv6 /64:
`CF-Connecting-IP` on Workers, the socket address on Node, so a Node gateway behind a reverse proxy
shares one key). Past it, or when the limit cannot be checked, they answer a `429` page with
`Retry-After`; an unknown state is answered `400` without being charged.

A failed authorization leaves the connection's status alone and records why as its `lastErrorCode`,
shown by the health route and `mcp_diagnose`: `authorization_denied` when the person declined (or
the authorization server answered with an error) at the authorization server, or one of the flow
codes below.

### Build with AK token exchange

The `build_with_ak` module never sends the caller's token to the Build with AK API. Each remote call
([`token-exchange.ts`](../packages/core/src/auth/token-exchange.ts),
[`delegation.ts`](../packages/core/src/modules/build-with-ak/delegation.ts)):

1. Checks the verified principal holds the scope the call needs (`build-with-ak:read` or
   `build-with-ak:write`); otherwise `insufficient_scope` before any request.
2. Discovers the token endpoint from RFC 8414 metadata at
   `<issuer>/.well-known/oauth-authorization-server`, cached for an hour. The metadata `issuer`
   must equal `OAUTH_ISSUER`, the token endpoint must be HTTPS on the issuer's origin, and
   `grant_types_supported`, when present, must list token exchange; otherwise the client secret is
   never sent.
3. Posts `grant_type=urn:ietf:params:oauth:grant-type:token-exchange` with `client_id` and
   `client_secret` (`client_secret_post`), `subject_token` (the caller's AgentKit MCP token),
   `subject_token_type` and `requested_token_type` both
   `urn:ietf:params:oauth:token-type:access_token`, `resource` = `BUILD_WITH_AK_AUDIENCE` (no
   default: the module is unavailable until it is set) and `scope` = exactly the one scope
   the call needs. Redirects are refused, the response is capped at 64 KiB and the request times
   out after 10 seconds.
4. Accepts only a `Bearer` access token with a positive `expires_in`, no refresh token, an
   `issued_token_type` of access token when present, a token different from the subject token and
   a `scope` that does not widen the request.
5. Caches the delegated token in memory, keyed by subject, client, grant, audience and sorted
   scopes, until the earliest of its `expires_in`, 5 minutes and the subject token's `exp`, and
   reuses it only with 5 seconds left. At most 1,000 entries per isolate; concurrent calls with the
   same key share one exchange. Failures are never cached.
6. Calls the API with the delegated token, redirects refused, a 30 second timeout and a 1 MiB
   response cap; both tokens are scrubbed from anything returned.

Token-exchange refusals map to tool error codes: `exchange_not_configured` (no client configured),
`auth_required` (`invalid_grant`, `invalid_token`: sign in again), `insufficient_scope`
(`invalid_scope`), `access_denied`, and `exchange_unavailable` (client or audience not accepted, bad
metadata or response, retryable on a 5xx). Neither token nor the secret is ever logged; a failure
logs only the reason, the HTTP status and the OAuth error code.

### Account and Contributor token exchange

The `account` and `contributor` modules use the same exchange, cache and API call rules
([`first-party-api/delegation.ts`](../packages/core/src/modules/first-party-api/delegation.ts)),
with these differences ([ADR 0010](adr/0010-first-party-account-and-contributor-modules.md)):

- `resource` is `ACCOUNT_API_AUDIENCE` or `CONTRIBUTOR_API_AUDIENCE` (no default; each module is
  unavailable until its audience is set), for example `<issuer>/api/account` and
  `<issuer>/api/contributor`.
- `scope` is every scope the tool needs, plus `account:financial:read` for the reads whose answer
  includes money or revenue when the caller's token holds it. Never a scope the caller lacks.
- Changes send an `Idempotency-Key` (the caller's `idempotencyKey` or a random one per call,
  returned in the result); confirmed changes send no key on the preview and the key from
  `confirm.arguments` on the commit. The gateway keeps no confirmation state: the API binds the
  token to the caller (its grant), the target and the target's state.
- API errors (`{ code, error, ...details }`) map to the gateway envelope with the API code in
  `apiCode`: `400` `invalid_arguments`, `401` `auth_required`, `403` `insufficient_scope` (with
  `scope`) or `forbidden`, `404` `not_found` or `feature_disabled`, `409` `conflict` or
  `confirmation_stale`, `410` `expired`, `422` `refused`, `429` `rate_limited` with
  `retryAfterSeconds`, `5xx` `upstream_unavailable`.

## Errors

| Status | Body code                                                                                                                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | `invalid_token`                                                                                                           | Missing, malformed, expired, wrong issuer or wrong audience                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 403    | `insufficient_scope`                                                                                                      | Management route without `mcp:manage`, or a skills read on `/mcp` without `skills:read`; `WWW-Authenticate` names the scope (and, on `/mcp`, `resource_metadata`). Where a challenge is impossible, `/mcp` answers JSON-RPC error `-32003`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 403    | `separation_of_duties`                                                                                                    | Change attempted with a token that also holds `mcp:invoke`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 403    | `self_approval`                                                                                                           | Approval decided by the client that requested it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 403    | `principal_not_allowed`                                                                                                   | A service principal or delegated actor tried to decide an approval; a service principal tried to change the decision config or add an `allow` policy, approve a tool, resource or prompt, or turn on `trustAnnotations` or `autoApproveContent`; or a service principal called a route of a module that does not serve service principals; a service principal or a delegated actor tried to create, verify or delete a webhook subscription                                                                                                                                                                                                                                                                                                                                                                            |
| 403    | `principal_not_allowed`                                                                                                   | A service principal or delegated actor tried to decide an approval; a service principal tried to add an `allow` policy, approve a tool, resource or prompt, or turn on `trustAnnotations` or `autoApproveContent`; or a service principal called a route of a module that does not serve service principals; a service principal or a delegated actor tried to create, verify or delete a webhook subscription                                                                                                                                                                                                                                                                                                                                                                                                          |
| 403    | `forbidden_host`, `forbidden_origin`                                                                                      | Host or Origin not allowed (on `/mcp` the SDK's Origin validator may shape the body)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 400    | `invalid_request`, `invalid_config`, `invalid_target`, `invalid_credential`, `invalid_name`, `invalid_url`                | Body or query failed validation (the message names fields, never values); an import config, policy target, credential, connection name or URL is unusable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 400    | `invalid_name`                                                                                                            | `profiles`: the name must start with a lowercase letter and use only `a-z`, `0-9`, `_` and `-` (at most 32 characters)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 400    | `invalid_target`                                                                                                          | `profiles`: `connections` names a connection the owner does not have, or `tools` or `pinned` holds something other than a `<connectionId>/<toolName>` reference to the owner's connections. Only lists being written are checked, so a deleted connection never blocks other changes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 400    | `insecure_scheme`, `dns_failed`                                                                                           | New connection or webhook URL is not HTTPS, or its host could not be resolved for the destination check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 400    | `fingerprint_required`                                                                                                    | Tool approval sent without the reviewed `fingerprint`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 409    | `fingerprint_mismatch`                                                                                                    | The tool changed since the fingerprint was reviewed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 409    | `name_taken`                                                                                                              | Another connection of this owner has the name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 409    | `name_taken`                                                                                                              | `profiles`: another of the owner's profiles already has this name; nothing changed, and a refused create never moves the default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 409    | `not_pending`, `expired`, `not_approved`, `mismatch`                                                                      | Approval already decided, expired, or not matching                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 413    | `payload_too_large`                                                                                                       | Request body over 64 KiB                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 502    | `auth_required`, `timeout`, `transport_error`, `protocol_error`, `too_large`, `cancelled`, `tool_error`, `internal_error` | `connections/{id}/refresh`: the upstream failed; `authorization_denied` is recorded as a connection's `lastErrorCode` when the person declined at the authorization server                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 503    | `gateway_unavailable`, `storage_unavailable`                                                                              | Keyring unusable, or storage not ready; retry (`storage_unavailable` uses the `{error: {code, message}}` gate body)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 503    | `audit_unavailable`                                                                                                       | `approvals/{id}/decision`, `policies`, `policies/{id}`, `PATCH connections/{id}/tools/{name}`, `PATCH`/`DELETE connections/{id}`, `resources/approve`, `prompts/approve`, `PUT decisions/config`, and `POST ema/orgs/{id}/policies` with `PATCH`/`DELETE ema/orgs/{id}/policies/{policyId}`: the change and its durable audit record could not be committed together (the database does not say which failed), so nothing was applied; retry later. A plain database failure on these routes answered `500 internal_error` before. A credential replacement or an EMA policy update or delete may already have revoked the old grant or tokens, which only removes access; repeat the request. With a custom audit sink that records after the change, the message says the change was applied and must not be repeated |
| 503    | `audit_unavailable`                                                                                                       | `approvals/{id}/decision`, `policies`, `policies/{id}`, `PATCH connections/{id}/tools/{name}`, `PATCH`/`DELETE connections/{id}`, `resources/approve`, `prompts/approve`, and `POST ema/orgs/{id}/policies` with `PATCH`/`DELETE ema/orgs/{id}/policies/{policyId}`: the change and its durable audit record could not be committed together (the database does not say which failed), so nothing was applied; retry later. A plain database failure on these routes answered `500 internal_error` before. A credential replacement or an EMA policy update or delete may already have revoked the old grant or tokens, which only removes access; repeat the request. With a custom audit sink that records after the change, the message says the change was applied and must not be repeated                         |
| 500    | `internal_error`                                                                                                          | Unexpected failure, logged by error name only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 400    | `invalid_state`                                                                                                           | OAuth flow or confirmation code unknown, expired, already used or wrong                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 400    | `blocked_destination`                                                                                                     | `oauth/start`: the upstream, a metadata hint or a discovered authorization server endpoint is not an allowed destination (private, loopback or metadata address, or a refused name); `events/subscriptions`: the webhook URL is private, metadata, this gateway or embeds credentials                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 404    | `not_found`                                                                                                               | No such connection for this owner (also when it was deleted during an OAuth exchange)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 409    | `limit_reached`                                                                                                           | Per-owner cap reached (connections, policies, pending approvals, 20 profiles)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 409    | `client_required`                                                                                                         | The authorization server offers neither client ID metadata documents nor dynamic registration; the message names the redirect URI to register                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 422    | `unsupported_server`                                                                                                      | The authorization server lacks S256 PKCE or a usable client authentication method                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 422    | `challenge_failed`                                                                                                        | `events/subscriptions/{id}/verify`: the endpoint did not answer the signed challenge with 2xx and `{"challenge": ...}` (redirects are not followed); the subscription stays unverified                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 429    | `rate_limited`                                                                                                            | Management change or OAuth start over the owner's limit or daily budget; `Retry-After` header and `retryAfter` body field, both in seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 429    | `too_many_pending`                                                                                                        | The owner (or all the clients of its service owner) already holds 20 pending OAuth flows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 502    | `discovery_failed`, `client_registration_failed`, `token_request_failed`                                                  | The upstream's authorization server could not be used                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 502    | `issuer_mismatch`                                                                                                         | Authorization server metadata names another issuer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 502    | `invalid_grant`, `invalid_client`, `unauthorized_client`                                                                  | The authorization server refused the grant or the client, or does not let the client use that grant; authorize again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 503    | `temporarily_unavailable`                                                                                                 | Issuer keys unreachable; retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 503    | `renewal_busy`                                                                                                            | `connections/{id}/refresh` (with `Retry-After`; `connections/{id}/test` answers it as `ok: false`, and `mcp_call_tool` as a retryable tool error): another runtime is renewing the connection's OAuth grant. Nothing was sent upstream and nothing changed; retry in a few seconds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 503    | `import_failed`                                                                                                           | `connections/import/apply` could not write the import; `items` says which connections exist and `summary` counts them. Apply it again to finish                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 404    | `not_found`                                                                                                               | `jobs/{id}`: no such job for this owner, or the connection it acted on was deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 409    | `connection_disabled`                                                                                                     | `POST /jobs`: the connection is disabled; enable it first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 409    | `idempotency_conflict`                                                                                                    | `POST /jobs`: this token's subject, client and grant already used the `idempotencyKey` for a different request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 409    | `issuer_taken`                                                                                                            | `ema/orgs/{id}/issuers`: another organization on this instance already trusts this issuer and tenant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 409    | `unknown_role`                                                                                                            | `ema/orgs/{id}/links`: the organization has no policy for the role; create it first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 400    | `invalid_link_code`                                                                                                       | `ema/links/preview`, `ema/links/confirm`: the code is unknown, expired or already used                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 409    | `consent_mismatch`                                                                                                        | `ema/links/confirm`, `ema/links/{id}/consent`: the role's policy is not the `consent` sent (it changed); preview or list again and consent to what it offers now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 409    | `job_finished`                                                                                                            | `jobs/{id}/cancel`: the job already ended `completed` or `failed`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 410    | `job_expired`                                                                                                             | `jobs/{id}`: the job passed its TTL; its result is no longer kept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 404    | `artifacts_unavailable`                                                                                                   | `artifacts`: `ARTIFACTS_ENABLED` is off or no storage is bound (also on the transfer routes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 400    | `invalid_request`                                                                                                         | `artifacts`: invalid filename, TTL, URL or `connectionId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 401    | `invalid_intent`                                                                                                          | `artifact-transfers/{id}`: the `Artifact-Intent` header is missing, expired, for another artifact or action, or its artifact is gone                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 403    | `transfer_host_not_allowed`                                                                                               | `artifacts/pull`: the URL is not https on the default port, has credentials, or names a host outside `ARTIFACTS_TRANSFER_HOSTS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 404    | `artifact_not_found`                                                                                                      | `artifacts`: the artifact was deleted or expired while the request ran                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 409    | `artifact_quota_exceeded`                                                                                                 | `artifacts`: the owner already holds the most live artifacts or bytes allowed; delete some first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 409    | `artifact_upload_used`                                                                                                    | `artifact-transfers/{id}`: the artifact already received its bytes; finalize it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 409    | `artifact_not_uploaded`, `artifact_not_ready`                                                                             | `artifacts/{id}/finalize` before the upload; a download of an artifact that is not `ready` (pending or quarantined artifacts are never served)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 413    | `artifact_too_large`                                                                                                      | `artifacts`: the declared, sent or pulled size is over `ARTIFACTS_MAX_BYTES`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 422    | `artifact_size_mismatch`, `artifact_digest_mismatch`                                                                      | `artifact-transfers/{id}`: the bytes differ from the declared size or SHA-256; retry with the same intent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 422    | `artifact_refused`                                                                                                        | `artifacts`: the bytes are an executable or script; nothing was kept                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 422    | `artifact_integrity_failed`                                                                                               | `artifacts/{id}/finalize`: the stored bytes no longer match what was uploaded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 429    | `rate_limited`                                                                                                            | `artifact-transfers/{id}`: the artifact owner's `artifact_transfer` limit (60 a minute, 5,000 a day) is spent; `Retry-After` and `retryAfter` say when to retry                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 502    | `transfer_failed`                                                                                                         | `artifacts/pull`: the source refused, redirected, timed out, was not a public address, or sent an unusable body                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 403    | `insufficient_scope`                                                                                                      | `observability`: the token lacks `observability:read` (`mcp:manage` does not stand in for it); `WWW-Authenticate` names the scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 400    | `invalid_request`                                                                                                         | `observability`: an unknown, repeated or invalid query parameter, an inverted window or one longer than 7 days (31 for `observability/usage*`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 400    | `invalid_cursor`                                                                                                          | `observability/logs`, `observability/audit`, `observability/traces`, `observability/usage/tools`: the cursor was changed, sealed for another owner, for another purpose or with a removed key, or sent with a changed filter or `until`; repeat the search without it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 404    | `observability_disabled`                                                                                                  | `observability`: the instance does not set `OBSERVABILITY_ENABLED=true`, so no route is served                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 404    | `view_disabled`                                                                                                           | `observability/tenant`, `observability/operator`: the instance does not serve that view (`EMA_ENABLED`, or `OBSERVABILITY_OPERATOR_SUBJECTS`, is not set); the token is not read                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 404    | `not_found`                                                                                                               | `observability/logs/{id}`, `observability/invocations/{id}`, `observability/traces/{traceId}`, `observability/incidents/{id}` (and its changes), `observability/shares/{id}` (and its revoke): no such record, invocation, stored trace, incident or share among the caller's own rows (or, for a share, the ones naming the caller while active)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 403    | `principal_not_allowed`                                                                                                   | `observability/incidents/{id}/acknowledge`, `/resolve`, `observability/exports`, `observability/shares` (create, revoke): only a person signed in directly may change an incident, export or share; a service principal or delegated actor is refused (audited)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 403    | `principal_not_allowed`                                                                                                   | `observability/tenant`, `observability/operator`: the caller holds the view's scope but is not a person signed in directly named in `EMA_ADMIN_SUBJECTS` (tenant) or `OBSERVABILITY_OPERATOR_SUBJECTS` (operator); audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 409    | `invalid_transition`                                                                                                      | `observability/incidents/{id}/acknowledge`, `/resolve`: the incident is not open (acknowledge) or is already resolved (resolve), or another change moved it first; read it again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 400    | `invalid_setting`                                                                                                         | `observability/attention/rules/{rule}`: the rule does not support the named setting (a threshold on a rule without one, minimum samples on a rule that counts nothing, notification of `event_delivery_failure`) or the threshold is out of its bounds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 403    | `insufficient_scope`                                                                                                      | `observability/exports`, `observability/shares` (create), `/shares/{id}/revoke`: the token lacks `mcp:manage` or `observability:read`; both are needed and `WWW-Authenticate` names both                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 409    | `share_ended`                                                                                                             | `observability/shares/{id}/revoke`: the share was already revoked or has expired                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 410    | `share_unavailable`                                                                                                       | `observability/shares/{id}`: the share is active but its snapshot artifact is no longer stored; ask the owner to share again                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 503    | `audit_unavailable`                                                                                                       | `observability/incidents/{id}/acknowledge`, `/resolve`, `observability/exports`, `observability/shares` (create, read by a recipient, revoke): the change and its durable audit record could not be committed together, so nothing was applied; retry later                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 429    | `rate_limited`                                                                                                            | `observability`: the owner's `observability_query` limit (60 a minute, 5,000 a day, shared with the `observability_*` tools) is spent; `Retry-After` header and `retryAfter` body field                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 409    | `conflict`                                                                                                                | `decisions/config`: the stored config changed since the `revision` sent; read it again and retry. Nothing was applied or audited                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 429    | `rate_limited`                                                                                                            | `capability-search`, `decisions/route`, `decisions/test`: the owner's `decision_query` limit (60 a minute, 5,000 a day, shared with `capabilities_search`, `decisions_route` and `decisions_test`) is spent; `Retry-After` header and `retryAfter` body field                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The `/mcp` 401 body comes from the SDK's bearer-auth gate; the management API uses the
`{error, message}` envelope from [`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts).

The machine-readable contract of `/api/v1` is [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1), generated
from the route validators by `pnpm openapi`: each operation declares its bearer scope
(`x-required-scopes`), whether `mcp:invoke` is refused (`x-forbidden-scopes`), its rate limit buckets
and, per response, the codes above it can carry (`x-error-codes`). A test fails when the committed
file is stale, a mounted route is undocumented, or a code in this table is missing from it.

`mcp_call_tool` reports its own limit as a tool error, not an HTTP status: `isError: true` with
`{error: {code: "rate_limited", message, remediation, retryAfter}}`, `retryAfter` in seconds
([`rate-limit.ts`](../packages/core/src/modules/gateway/rate-limit.ts)). The limits are per token
subject: `mcp_call_tool` calls and management changes (every method but GET and HEAD) each have a
per-minute limit and a per-UTC-day budget, OAuth starts an hourly limit, with defaults in
[`limits.ts`](../packages/core/src/modules/gateway/limits.ts). Every call that reaches the limiter
counts, including a management change that then fails validation and a tool call that is then
refused by policy or answers `approval_required`; a call refused by the limit itself, by scope or
by separation of duties does not count.

Other `mcp_call_tool` refusals use the same tool-error envelope. After policy, the arguments are
validated against the catalogued input schema
([`schema-validate.ts`](../packages/core/src/modules/gateway/schema-validate.ts)):
`invalid_arguments` names the failing argument as a JSON Pointer and the failing keyword, and
`schema_unsupported` means the schema cannot be checked within the gateway's bounds. Both come
before any approval is requested or consumed and before the upstream is called, and both count
against the limit. An upstream result over `UPSTREAM_MAX_RESULT_BYTES` is refused with
`too_large` (the tool may still have run). Closing the caller's HTTP request aborts the upstream
call (`cancelled`); upstream progress is relayed as `notifications/progress` only when the caller
sent a `progressToken` and accepts a streamed response. An upstream that needs more than 4 HTTP
requests, or more than 2 redirects for one of them, is refused with `budget_exceeded` before the
refused request is sent, and nothing is recorded on the connection. Counting DNS-over-HTTPS
lookups, one call makes at most 36 outbound fetches, and 42 in the worst case when it also renews
an expiring OAuth grant and revokes a refused one. A client that probes protocol versions and so
needs a fifth request gets `budget_exceeded` rather than a partial call.

Build with AK tool results use the same envelope: `{error: {code, message, remediation, status?,
apiCode?, details?, retryable?, retryAfterSeconds?}}` with the token-exchange codes above or the
API mapping `invalid_arguments` (400, 422), `auth_required` (401), `forbidden` or
`insufficient_scope` (403), `not_found` (404), `conflict` (409, for example `STALE_REVISION` or
`LISTING_QUOTA_EXCEEDED` in `apiCode`, with `details`), `too_large` (413 or an oversized response),
`rate_limited` (429, retryable), `upstream_unavailable` (5xx, retryable), `protocol_error`,
`transport_error`, `timeout`, `cancelled`, `upload_failed` and `internal_error`.

Gateway `resources/read`, `prompts/get` and `completion/complete` answer with JSON-RPC errors
([`content-errors.ts`](../packages/core/src/modules/gateway/content-errors.ts)): the protocol's
resource-not-found error, or `-32602` `Prompt <name> not found`, for an item that does not exist or
that the caller may not see (another owner's, disabled, left out of the profile, or a URI that is
neither a catalogued resource nor an expansion of a catalogued template); `-32602` with
`data.error = "invalid_arguments"` for an unknown, missing or oversized argument (prompt values at
most 8,192 characters, completion values 1,024); `-32003` with `data.error = "insufficient_scope"`
where no challenge answered; and `-32010` with `data.error` set to the code the tool envelope uses
(`policy_denied`, `approval_unavailable` for a service principal's call that needs approval,
`rate_limited` with `retryAfter`, `too_large`, `budget_exceeded`, `auth_required`, `renewal_busy` with `retryable` and `retryAfterSeconds`, `gateway_unavailable`,
`internal_error`, ...) plus `remediation` where one applies. Federated reads, gets and completions
count against the `mcp_call_tool` limit.

A direct tool call answers with the same envelope and codes, plus `approval_invalid`,
`approval_denied` and `approval_declined` for an approval retry, which only `tools/call` has, and counts against the same limit
before any lookup, so an alias that does not name an exposable tool of the caller's effective
profile answers `tool_not_found` and still counts. Any exposable tool of that profile resolves,
not only the ones its mode lists. An alias two tools share answers `tool_not_found` naming
`mcp_call_tool`, which reaches either tool by server and tool name. Its
`approval_required` answer adds `server` and `tool`, so the call can be repeated through
`mcp_call_tool` with the `approvalId`. A host can also repeat it on the alias with
`_meta["best.agentkit/approvalId"]`, and pin a listed fingerprint with
`_meta["best.agentkit/fingerprint"]`.

## Open items

These need an owner decision or work outside this repository. Until settled, the contract stays at
version 0.

1. **Final scope names.** `build-with-ak:read`, `build-with-ak:write`, the eight `account:*` scopes
   and `contributor:read` and `contributor:write` are implemented with the names the Account and
   Contributor APIs enforce, and the authorization server shows its own consent copy for each. The rest of the proposed matrix (`skills:install`, `skills:toggle`) is
   not implemented. Names stay provisional until the authorization server issues them.
2. **Splitting high-risk scopes.** Candidates: split `mcp:invoke` by tool risk class (read versus
   write or destructive); split `mcp:manage` so changing connections and deciding approvals need
   different grants; a dedicated approval scope that only a human-operated client receives.
3. **Separation of duties versus management meta-tools.** Settled: no management meta-tools
   ([ADR 0007](adr/0007-exposure-profiles-and-modes.md)); profiles, policies, connections and
   approvals change only through the management API.
4. **Delegated backend credentials.** Implemented for Build with AK through RFC 8693 token
   exchange ([Build with AK token exchange](#build-with-ak-token-exchange)). The authorization
   server must let the gateway client exchange for the Build with AK audience, issue
   `build-with-ak:*` on this instance's audience, and the Build with AK API must accept the
   gateway as the delegated actor; until then the module stays off. The `account` and `contributor`
   modules need the same for the Account and Contributor API audiences
   ([Account and Contributor token exchange](#account-and-contributor-token-exchange)).
5. **Self-hosted instance registration.** The authorization server registers and verifies
   self-hosted resource URLs, and the gateway serves the proof
   ([self-hosted registration proof](#self-hosted-registration-proof)). Still open: token exchange
   for a self-hosted audience, which the authorization server refuses, so the `build_with_ak`,
   `account` and `contributor` modules work only on the hosted gateway.
6. **Client credentials and service principals.** The gateway accepts the AgentKit authorization
   server's client credentials tokens ([service principals](#service-principals-oauth-client-credentials),
   [ADR 0011](adr/0011-service-principals-and-machine-identity.md)). Still open: private-key JWT
   client authentication, administration of service clients through this gateway's API or the `ak`
   CLI, service tokens for self-hosted audiences, and a way for a person to approve or allow a
   service principal's write calls.
7. **Revocation timing.** Tokens are verified locally until `exp`, and the gateway relies on short
   lifetimes: at most 60 seconds for service tokens (enforced here), and the issuer's lifetime for
   this resource for a person's token. Introspection is not used.
8. **Enterprise-Managed Authorization verification.** Implemented behind `EMA_ENABLED`
   ([ADR 0018](adr/0018-enterprise-managed-authorization.md)) and tested only against fake IdPs.
   Still open: a real IdP and client proof of concept (owner steps in the ADR), and public
   clients, Client ID Metadata Documents and sender-constrained tokens.
9. **Approval continuation.** Implemented ([approval continuation](#approval-continuation)): the
   approval page on the authorization server, `approvalUrl` on every `approval_required` answer and
   an in-band URL elicitation with a sealed `requestState` for 2026-07-28 clients. Still open: the
   page serves the hosted gateway only, so a self-hosted gateway points `APPROVAL_PAGE_URL` at its
   own surface or its owner decides with `ak mcp gateway approvals`.
10. **`observability:read` at the authorization server.** The gateway serves, enforces and
    advertises the scope only with `OBSERVABILITY_ENABLED=true` (off by default), so an instance
    never advertises a scope its authorization server cannot issue: a client requesting every
    scope in `scopes_supported` would be refused sign-in. bestagentkits/ak-web#961 registers
    `observability:read` on the authorization server for hosted and verified self-hosted gateway
    resources, never for service clients. Turn the flag on for an instance only once that has
    shipped for it; staging sets it. No `observability:export` scope exists yet: exporting and
    sharing need `mcp:manage` and `observability:read` together until the authorization server
    advertises a dedicated scope ([ADR 0019](adr/0019-hybrid-observability-diagnostics.md#addendum-diagnostics-export-and-sharing)).
11. **`observability:tenant` and `observability:operator` at the authorization server.** The
    gateway serves, enforces and advertises each only while its view is on (`EMA_ENABLED`, or
    `OBSERVABILITY_OPERATOR_SUBJECTS`, with `OBSERVABILITY_ENABLED`), and checks the instance's own
    admin and operator lists on every read, so a token holding the scope is never enough by
    itself. The authorization server does not issue either scope yet; until it does, neither view
    is reachable. What it must advertise, and the proposed consent copy, are in the
    [ADR 0019 addendum gaps](adr/0019-hybrid-observability-diagnostics.md#gaps-6).
