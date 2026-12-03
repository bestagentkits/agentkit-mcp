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

The gateway is an OAuth 2.0 **resource server only**. It never issues tokens and never forwards
an inbound token anywhere ([ADR 0001](adr/0001-portable-stateless-gateway.md)). The AgentKit
authorization server (`OAUTH_ISSUER`) owns sign-in, consent, scope grants and revocation.

## Token acceptance rules

A bearer token is accepted only when all of these hold
([`verifier.ts`](../packages/core/src/auth/verifier.ts),
[`hardening.test.ts`](../packages/core/test/hardening.test.ts)):

| Rule            | Value                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------ |
| Transport       | `Authorization: Bearer` header only (`bearer_methods_supported: ["header"]`)               |
| Signature       | ES256 against the issuer JWKS (`OAUTH_JWKS_URL`, default `<issuer>/.well-known/jwks.json`) |
| Type            | JOSE `typ` `at+jwt` (RFC 9068)                                                             |
| Issuer          | Exactly `OAUTH_ISSUER`                                                                     |
| Audience        | Exactly `MCP_RESOURCE_URL` (RFC 8707); no wildcard, no prefix match                        |
| Required claims | `sub`, `exp`; 5 s clock tolerance                                                          |
| Optional claims | `scope` (space separated), `client_id`, `grant_id`                                         |

Failures answer `401` with a `WWW-Authenticate` challenge naming the RFC 9728 metadata URL. An
unreachable JWKS answers `503` with `Retry-After`, so hosts retry instead of re-running sign-in.

### Audience and resource rules

- Each instance accepts only its own resource URL as audience. Staging refuses production tokens
  and the reverse; a self-hosted instance refuses both.
- Metadata is served at the path-aware RFC 9728 location and at the bare
  `/.well-known/oauth-protected-resource` ([`http-app.ts`](../packages/core/src/http-app.ts)
  `protectedResourceMetadataUrl`).
- Self-hosted instances need their own registered resource URL at the authorization server.
  Registration is not implemented (see [open items](#open-items)).
- Upstream MCP servers are separate resources. The gateway reaches them with the user's stored
  upstream credential, never with the inbound token.

### Principal

The verified token yields the principal ([`verifier.ts`](../packages/core/src/auth/verifier.ts)
`principalOf`): `subject` from `sub`, `clientId` from `client_id` (falling back to `sub`),
`scopes`, optional `grantId`, and `expiresAt`. All stored data is keyed by `subject`. No route or
tool accepts a caller-supplied user id. `clientId` is what separation of duties compares.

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

| Scope          | Grants                                                                                                  | Enforced at                                                                                                                                                                                                                                                                                                                                                                          | Status   |
| -------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| `skills:read`  | Read skills: native Skills over MCP and the compatibility tools                                         | `requireSkillsRead` wraps every skill source ([`skill-provider.ts`](../packages/core/src/skills/skill-provider.ts)); an authenticated caller without it gets a 403 scope challenge ([`mcp-server.ts`](../packages/core/src/mcp-server.ts)). A request with no token (`optional` or `disabled` mode) is anonymous and reads the public skills; a presented token must carry the scope | Enforced |
| `mcp:discover` | List the caller's connected servers and search or inspect their authorized tool catalog                 | Meta-tools registered per request only when held ([`modules/gateway/index.ts`](../packages/core/src/modules/gateway/index.ts))                                                                                                                                                                                                                                                       | Enforced |
| `mcp:invoke`   | Call an enabled, discoverable upstream tool under the caller's policies and approvals                   | `mcp_call_tool` registered only when held; policy and approval checks in [`meta-call-tool.ts`](../packages/core/src/modules/gateway/meta-call-tool.ts)                                                                                                                                                                                                                               | Enforced |
| `mcp:manage`   | Read and change the caller's connections, tool enablement and approval, policies and approval decisions | Every `/api/v1` route ([`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts)); changes also need a token **without** `mcp:invoke`                                                                                                                                                                                                                                  | Enforced |

`mcp:manage` is never a default scope. Holding `mcp:invoke` together with `mcp:manage` reduces the
management API to read only ([ADR 0005](adr/0005-separation-of-duties.md)).

## Operation matrix

### MCP endpoint (`/mcp`)

| Operation                                                                | Scope needed   | Notes                                                                                             |
| ------------------------------------------------------------------------ | -------------- | ------------------------------------------------------------------------------------------------- |
| `server_info`, `server_health`                                           | None           | Diagnostics ([`diagnostics-tools.ts`](../packages/core/src/tools/diagnostics-tools.ts))           |
| `skills/list`, `skills/get`, `resources/read` on `skill://`              | `skills:read`  | Native Skills over MCP ([`skill-provider.ts`](../packages/core/src/skills/skill-provider.ts))     |
| `skills_search`, `skills_list_available`, `skills_read`                  | `skills:read`  | Compatibility tools ([`skill-compat-tools.ts`](../packages/core/src/tools/skill-compat-tools.ts)) |
| `mcp_list_servers`, `mcp_search_tools`, `mcp_list_tools`, `mcp_get_tool` | `mcp:discover` | [`meta-discovery-tools.ts`](../packages/core/src/modules/gateway/meta-discovery-tools.ts)         |
| `mcp_call_tool`                                                          | `mcp:invoke`   | Plus policy, fingerprint and single-use approval checks                                           |

Anonymous callers hold no scope, so they never see a gateway tool.

### Management API (`/api/v1`, `mcp:manage`)

Read routes (GET) work with any `mcp:manage` token. Change routes (POST, PATCH, DELETE) answer
`403 separation_of_duties` when the token also holds `mcp:invoke`, and the refusal is audited
([`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts)).

| Area                   | Routes (source owns the exact shape)                                                                                                       |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Connections            | [`rest-connections.ts`](../packages/core/src/modules/gateway/rest-connections.ts): create, list, read, update, delete, refresh             |
| Tools                  | [`rest-tools.ts`](../packages/core/src/modules/gateway/rest-tools.ts): list, enable or disable, approve a reviewed fingerprint             |
| Approvals and policies | [`rest-approvals.ts`](../packages/core/src/modules/gateway/rest-approvals.ts): list and decide approvals; list, create and delete policies |

Approval decisions add one more check: the deciding client must differ from the requesting client
([`approvals.ts`](../packages/core/src/policy/approvals.ts)).

### Public routes

`/`, `/healthz` and the protected resource metadata need no token. They expose the version,
deployment label, resource URL, issuer and advertised scopes, none of which are secrets.

## Errors

| Status | Body code                            | Meaning                                                                                                                                                                                                                                    |
| ------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 401    | `invalid_token`                      | Missing, malformed, expired, wrong issuer or wrong audience                                                                                                                                                                                |
| 403    | `insufficient_scope`                 | Management route without `mcp:manage`, or a skills read on `/mcp` without `skills:read`; `WWW-Authenticate` names the scope (and, on `/mcp`, `resource_metadata`). Where a challenge is impossible, `/mcp` answers JSON-RPC error `-32003` |
| 403    | `separation_of_duties`               | Change attempted with a token that also holds `mcp:invoke`                                                                                                                                                                                 |
| 403    | `self_approval`                      | Approval decided by the client that requested it                                                                                                                                                                                           |
| 403    | `forbidden_host`, `forbidden_origin` | Host or Origin not allowed (on `/mcp` the SDK's Origin validator may shape the body)                                                                                                                                                       |
| 429    | `rate_limited`                       | Management change over the owner's limit or daily budget; `Retry-After` header and `retryAfter` body field, both in seconds                                                                                                                |
| 503    | `temporarily_unavailable`            | Issuer keys unreachable; retry                                                                                                                                                                                                             |

The `/mcp` 401 body comes from the SDK's bearer-auth gate; the management API uses the
`{error, message}` envelope from [`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts).

`mcp_call_tool` reports its own limit as a tool error, not an HTTP status: `isError: true` with
`{error: {code: "rate_limited", message, remediation, retryAfter}}`, `retryAfter` in seconds
([`rate-limit.ts`](../packages/core/src/modules/gateway/rate-limit.ts)). The limits are per token
subject: `mcp_call_tool` calls and management changes (every method but GET and HEAD) each have a
per-minute limit and a per-UTC-day budget, with defaults in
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
sent a `progressToken` and accepts a streamed response.

## Open items

These need an owner decision or work outside this repository. Until settled, the contract stays at
version 0.

1. **Final scope names.** The proposed matrix (`skills:install`, `skills:toggle`,
   `build-with-ak:*`, `contributor:*`, `account:*` and finer `account:*` splits) is not
   implemented. Names stay provisional until the authorization server issues them.
2. **Splitting high-risk scopes.** Candidates: split `mcp:invoke` by tool risk class (read versus
   write or destructive); split `mcp:manage` so changing connections and deciding approvals need
   different grants; a dedicated approval scope that only a human-operated client receives.
3. **Separation of duties versus management meta-tools.** In-band management tools would put
   `mcp:manage` in agent hands; decide whether they may exist and under which scope.
4. **Delegated backend credentials.** First-party backend calls need a token exchange for a
   short-lived, recipient-bound credential. Not implemented.
5. **Self-hosted instance registration.** Verified resource registration and de-registration at
   the authorization server. Not implemented.
6. **Client credentials and service principals.** Which extension to accept, and how a principal
   records actor, subject and delegation chain. Not implemented.
7. **Revocation timing.** Tokens are verified locally until `exp`; decide whether to add
   introspection or rely on short lifetimes, and document the bound.
8. **Approval continuation.** Binding a human approval into the MCP request flow (instead of a
   separate management client) is not implemented.
