# ADR 0011: Service principals and OAuth client credentials

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

CI jobs, agents and services need to call the gateway without a browser and under their own
identity, separate from any person's delegated authority. The AgentKit authorization server already
issues client credentials tokens (RFC 6749 section 4.4) to service clients that an account creates
for itself or for a team it owns. Such a token carries `sub` and `client_id` equal to the service
client ID, `principal_type: service`, `owner_type` and `owner_id` naming the owner, one audience,
the scopes the client holds for that audience and a 60-second lifetime. It carries no `grant_id`,
no `act` and no kit or entitlement claim. On this gateway's audience the issuer grants a service
client only the gateway's own scopes and `events:read`; account, contributor and Build with AK
scopes reach first-party APIs only through a person's delegated exchange, and financial and
security-changing scopes are never granted to a machine. Client authentication is
`client_secret_post`; `client_assertion` is refused.

Before this change the gateway already parsed those claims for the owner pin, but otherwise treated
a service token like a person's: same principal shape, same module access, same approval rights.

## Decision

1. **Three principal kinds from tokens.** `user` (a person through an OAuth client), `delegated`
   (a token with a well-formed RFC 8693 `act` chain, recorded nearest actor first, at most four
   levels) and `service` (client credentials). `system` marks the gateway's own scheduled and
   callback work in audit and never comes from a token. A token that fits none of them, such as
   an unknown `principal_type` or a malformed `act`, is refused.
2. **Consume the issuer's token contract exactly.** A service token must have the shape above
   and a lifetime of at most 60 seconds, verified offline like every other token (signature,
   issuer, exact audience, expiry). A token whose `sub` equals its `client_id` is a service
   principal even when unmarked, so an issuer that omits the marker never yields a person's
   rights.
3. **Own tenant, no inheritance.** A service principal's tenant key is its client ID. It never
   reads its owner's rows, and the owner named in its token is never adopted; it is recorded and
   only groups the owner's clients under one budget (point 8). The
   gateway grants it nothing from the owner: no kits, entitlements or admin rights.
4. **Effective rights are an intersection, denied by default.** Token scopes are narrowed to
   `skills:read`, `mcp:discover`, `mcp:invoke` and `mcp:manage` before any check, so a leaked or
   misissued scope is ignored. That drops `skills:install`, `skills:toggle` and `events:read`, which
   the issuer may grant on this audience, because they act on a person's kits or serve no module
   here for a machine. Modules opt in to service principals (`servicePrincipals`); a module
   that does not registers nothing for one and its routes answer `403 principal_not_allowed`. The
   `account`, `contributor` and `build_with_ak` modules stay closed because they act on a person's
   data.
5. **Approvals and reviews need a person.** Only a `user` principal decides approvals. A service
   principal can mint a manage-only and an invoke-only token for itself and so defeat separation of
   duties, so it is refused (`403 principal_not_allowed`) every gate that stands for a human review:
   adding an `allow` policy, approving a tool's reviewed fingerprint, approving a quarantined
   resource, template or prompt, and turning on a connection's `trustAnnotations` or
   `autoApproveContent`. It may still tighten (deny and approve rules, disabling tools and
   connections, turning those flags off). A call of a service principal that needs approval is
   refused with `approval_unavailable` instead of being queued for a decision nobody can make. What
   it can call without a person is what the policy engine allows by risk; for an upstream it
   connected itself, read risk rests on that upstream's own read-only annotations, which is accepted
   because the call runs with the credential the client supplied.
6. **Explicit actor in audit.** Audit events gain `principal_kind`, `actor_chain` and
   `service_owner` columns next to `subject` and `client_id`; never a token or secret.
7. **No introspection.** Revocation and secret rotation take effect when the issued token expires,
   at most 60 seconds for a service token.
8. **One budget per owner.** Every per-owner limit (rate limits, connection, policy and profile
   caps, pending upstream OAuth authorizations, the scheduled refresh's fair share) counts all the
   clients of one service owner together, so an owner cannot multiply its quotas by minting
   clients. The owner's personal tenant keeps its own budget.
9. **Idle service tenants end.** The gateway cannot observe a revocation, so it records each service
   tenant's owner and last-seen time. The scheduled refresh skips a tenant unseen for 24 hours, and
   the scheduled maintenance run deletes a tenant unseen for 30 days, with its sealed credentials,
   catalogs, policies and profiles, audited as a `system` action. It first revokes the tenant's
   upstream OAuth grants, best effort and a bounded number per run, so an upstream that supports
   revocation ends a gone client's refresh tokens instead of keeping them until they expire. Only a
   principal whose client ID is its subject is recorded, so a custom verifier that labels a person
   `service` can never get that person's tenant deleted. User tenants are never touched.

## Not supported, and not claimed

- Private-key JWT client authentication (RFC 7523): the authorization server does not accept it.
- DPoP or mTLS sender-constrained tokens, workload identity federation and agent identity drafts:
  tracked separately until their specifications settle and the authorization server supports them.
- Administration of service clients through this gateway's REST API or the `ak` CLI: service
  clients are created, rotated and revoked at the authorization server.
- Service tokens for self-hosted gateway audiences: the authorization server issues them only for
  the hosted gateway's resource.

## Consequences

- A CI job or service authenticates with its own client credentials, reads skills and runs
  read-risk upstream tools in its own tenant, and every action is attributable to its client ID.
- A service principal cannot run write or destructive upstream tools until a design lets a person
  approve or allow them for it; this is deliberate and listed as an open gap.
- Embedders whose own verifier reports no principal kind keep today's behavior: such principals
  are users. A verifier that reports `system` or an unknown kind is refused with `invalid_token`,
  so no verifier can mint the gateway's internal authority.
- An issuer that raises the service token lifetime above 60 seconds is refused here until this
  bound is revisited, which keeps the revocation bound honest.
