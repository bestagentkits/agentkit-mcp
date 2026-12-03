# Threat model

This model covers the gateway as the code in this repository implements it: the portable core in
[`packages/core`](../packages/core) and the Cloudflare Workers adapter in
[`apps/worker`](../apps/worker). The source and tests linked below own the behavior; this document
explains why the controls exist and where the gaps are. Anything marked **Open** is not mitigated
today. Revalidate a claim against its linked source before relying on it.

Related: [auth contract](auth-contract.md), [support matrix](support-matrix.md),
[ADRs](adr/).

## System summary

An MCP host calls the stateless Streamable HTTP endpoint (`/mcp`). The gateway verifies the
caller's AgentKit access token, serves skills, and, when the `gateway` module is enabled, lets the
caller discover and invoke tools on upstream MCP servers that the same user connected through the
management API (`/api/v1`). Upstream calls use the user's sealed upstream credential, never the
caller's token.

## Assets and data ownership

| Asset                                                      | Where it lives                                                                                                                                                                                                                         | Authority                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Inbound access tokens                                      | Request memory only; never stored or forwarded                                                                                                                                                                                         | AgentKit authorization server                             |
| Upstream credentials (`none`, `api_key`, `headers`)        | `upstream_credentials`, sealed with AES-256-GCM ([`credential-vault.ts`](../packages/core/src/upstream/credential-vault.ts))                                                                                                           | The connecting user                                       |
| Data encryption keyring                                    | Worker secret `DATA_ENCRYPTION_KEYS` ([`config.ts`](../packages/core/src/config.ts))                                                                                                                                                   | The instance operator                                     |
| Upstream tool catalog, fingerprints, approved fingerprints | `catalog_tools` ([`catalog-store.ts`](../packages/core/src/catalog/catalog-store.ts))                                                                                                                                                  | Upstream server (content), user (approval)                |
| Policies and approvals                                     | `policies`, `approvals` ([`evaluate.ts`](../packages/core/src/policy/evaluate.ts), [`approvals.ts`](../packages/core/src/policy/approvals.ts))                                                                                         | The user                                                  |
| Audit events                                               | `audit_events` or runtime logs ([`audit.ts`](../packages/core/src/audit/audit.ts)); metadata only, kept 90 days by default                                                                                                             | The instance operator                                     |
| Recorded call arguments (opt-in)                           | `audit_payloads`, only when the embedder sets `recordAuditPayloads`; redacted and capped at 8 KiB ([`audit.ts`](../packages/core/src/audit/audit.ts))                                                                                  | The calling user (content), instance operator (retention) |
| Rate limit counters                                        | `rate_limit_counters`: owner, bucket, window and count, no request content; the bucket of a refusal-audit dedupe row holds the OAuth client ID and HTTP method ([`rate-limit.ts`](../packages/core/src/modules/gateway/rate-limit.ts)) | The instance operator                                     |
| Bundled example skills                                     | Built into the image ([`builtin-skills.ts`](../packages/core/src/skills/builtin-skills.ts))                                                                                                                                            | This repository (Apache-2.0, public)                      |
| SkillX packages                                            | Fetched and verified per read ([`skillx/`](../packages/core/src/skillx/)); not wired into the Worker                                                                                                                                   | SkillX registry and its signing key                       |

Every stored row is keyed by the token subject (`owner`). The schema migrates itself from
[`store/sql.ts`](../packages/core/src/store/sql.ts).

## Actors

- **User**: an AgentKit account holder. Owns their connections, policies and approvals.
- **Agent client**: an MCP host acting for the user with an `mcp:discover` and/or `mcp:invoke`
  token. Treated as capable of being steered by untrusted content.
- **Management client**: a client the user operates with an `mcp:manage` token, ideally without
  `mcp:invoke`. Approves calls and changes controls.
- **Anonymous caller**: reaches only public capabilities when `AUTH_MODE=optional`.
- **Upstream MCP server**: third-party code. Its tool names, descriptions, schemas, annotations and
  results are untrusted.
- **Instance operator**: controls code, configuration, storage and keys of one deployment.
- **Network attacker**: can host arbitrary DNS names and servers, including ones that resolve to
  private addresses.

## Trust boundaries

| ID  | Boundary                        | Entry point                                                                                                                                                    |
| --- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | MCP host to gateway             | `/mcp` ([`http-app.ts`](../packages/core/src/http-app.ts))                                                                                                     |
| B2  | Management client to gateway    | `/api/v1/*` ([`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts))                                                                          |
| B3  | Gateway to authorization server | JWKS fetch ([`verifier.ts`](../packages/core/src/auth/verifier.ts))                                                                                            |
| B4  | Gateway to upstream MCP servers | [`upstream-client.ts`](../packages/core/src/upstream/upstream-client.ts) through [`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts)                     |
| B5  | Upstream content to the model   | Meta-tool outputs ([`views.ts`](../packages/core/src/modules/gateway/views.ts), [`meta-call-tool.ts`](../packages/core/src/modules/gateway/meta-call-tool.ts)) |
| B6  | Gateway to storage and secrets  | D1 binding, Worker secrets                                                                                                                                     |
| B7  | Gateway to SkillX               | [`skillx/http-transport.ts`](../packages/core/src/skillx/http-transport.ts) (code present, not wired)                                                          |
| B8  | Operator to instance            | Deployment configuration and storage                                                                                                                           |

## STRIDE by boundary

Status: **Mitigated** (control in code with tests), **Partial**, or **Open**.

### B1: MCP host to gateway

| Threat                                        | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                         | Status                                           |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| S: forged or foreign token                    | ES256 only, `typ` `at+jwt`, exact issuer and audience, `sub` and `exp` required ([`verifier.ts`](../packages/core/src/auth/verifier.ts), [`hardening.test.ts`](../packages/core/test/hardening.test.ts))                                                                                                                                                                                                                                           | Mitigated                                        |
| S: DNS rebinding against a local instance     | Host allowlist and exact Origin match ([`http-app.ts`](../packages/core/src/http-app.ts) `isAllowedHost`, `isAllowedOrigin`)                                                                                                                                                                                                                                                                                                                       | Mitigated                                        |
| S: anonymous access on a public host          | `AUTH_MODE=disabled` refused unless the resource URL is loopback ([`config.ts`](../packages/core/src/config.ts))                                                                                                                                                                                                                                                                                                                                   | Mitigated                                        |
| E: reaching a capability without its scope    | Gateway meta-tools are registered per request only when the scope is held ([`modules/gateway/index.ts`](../packages/core/src/modules/gateway/index.ts))                                                                                                                                                                                                                                                                                            | Mitigated                                        |
| E: skills read without `skills:read`          | Every skill source is wrapped by `requireSkillsRead` ([`skill-provider.ts`](../packages/core/src/skills/skill-provider.ts)): a token without the scope gets a 403 `insufficient_scope` challenge on `skills/*`, `resources/read` of `skill://` and the compatibility tools, before any SkillX fetch. A request with no token (`optional` or `disabled` mode) stays anonymous and reads the public skills                                           | Mitigated (anonymous reads are public by design) |
| I: verbose errors                             | Generic 500 body; logs carry error names only ([`http-app.ts`](../packages/core/src/http-app.ts))                                                                                                                                                                                                                                                                                                                                                  | Mitigated                                        |
| D: request flooding, expensive calls          | Per-owner fixed-window limit and daily budget on `mcp_call_tool` (60 per minute, 5,000 per UTC day), counted in the database so it holds across isolates; refusals answer `rate_limited` with `retryAfter` and are audited once per window ([`rate-limit.ts`](../packages/core/src/modules/gateway/rate-limit.ts), [`limits.ts`](../packages/core/src/modules/gateway/limits.ts)). Discovery tools, skills and `/mcp` as a whole are not throttled | Partial: tool calls only                         |
| D: issuer key outage turns into sign-in loops | 503 with `Retry-After` instead of 401 ([`http-app.ts`](../packages/core/src/http-app.ts))                                                                                                                                                                                                                                                                                                                                                          | Mitigated                                        |

### B2: management client to gateway

| Threat                                                     | Mitigation                                                                                                                                                                                                                                                                                                                                                                                    | Status                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| S: management with an agent token                          | Bearer token always required whatever `AUTH_MODE`; `mcp:manage` required ([`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts))                                                                                                                                                                                                                                            | Mitigated                                      |
| E: agent lifts its own controls                            | Non-GET requests refused when the token also holds `mcp:invoke` ([`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts) `refuseIfInvoker`)                                                                                                                                                                                                                                 | Mitigated                                      |
| E: agent approves its own call                             | Decider must be a different OAuth client than the requester ([`approvals.ts`](../packages/core/src/policy/approvals.ts))                                                                                                                                                                                                                                                                      | Partial: see separation of duties              |
| E: cross-user access by id                                 | Every query is scoped to the token subject; identity is never caller-supplied ([`connection-store.ts`](../packages/core/src/upstream/connection-store.ts))                                                                                                                                                                                                                                    | Mitigated                                      |
| T: approving a tool definition other than the one reviewed | Tool approval requires the reviewed `fingerprint` ([`rest-tools.ts`](../packages/core/src/modules/gateway/rest-tools.ts))                                                                                                                                                                                                                                                                     | Mitigated                                      |
| R: unattributed changes                                    | Every change and refusal is audited with subject and client id; repeated identical refusals (a full rate limit window, separation of duties for one client) are recorded once per minute ([`audit.ts`](../packages/core/src/audit/audit.ts), [`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts))                                                                       | Mitigated                                      |
| I: credential echo                                         | Views show credential type and header names only; validation errors name fields, never values ([`views.ts`](../packages/core/src/modules/gateway/views.ts), [`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts))                                                                                                                                                        | Mitigated                                      |
| D: storage exhaustion                                      | Per-owner caps, a 64 KiB body cap, and a per-owner limit and daily budget on management changes (30 per minute, 1,000 per UTC day, `429 rate_limited` with `Retry-After`) ([`limits.ts`](../packages/core/src/modules/gateway/limits.ts), [`rest-helpers.ts`](../packages/core/src/modules/gateway/rest-helpers.ts), [`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts)) | Mitigated for changes; reads are not throttled |
| S: cross-site requests from a browser                      | Origin check on module routes ([`http-app.ts`](../packages/core/src/http-app.ts) `authenticateRoute`)                                                                                                                                                                                                                                                                                         | Mitigated                                      |

### B3: gateway to authorization server

| Threat                          | Mitigation                                                                                                         | Status                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| S: JWKS from an attacker        | Issuer and JWKS URL must be HTTPS and come only from configuration ([`config.ts`](../packages/core/src/config.ts)) | Mitigated                                                                             |
| E: revoked grant still accepted | Tokens are verified locally until `exp`; no introspection or revocation check                                      | **Open** (documented limit; short token lifetimes are the authorization server's job) |

### B4: gateway to upstream MCP servers

| Threat                                               | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Status                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E/I: SSRF to private, loopback or metadata addresses | See [SSRF](#ssrf)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Partial on Workers (no DNS pinning); mitigated on Node (connect-time pinning)                                                                                                                                                                                                         |
| I: credential leak through redirects                 | Requests carrying any non-protocol header never follow a cross-origin redirect ([`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Mitigated                                                                                                                                                                                                                                                                             |
| I: credential leak in error text or URLs             | Upstream error and progress text stripped of control, zero-width, bidi and tag characters first, then of credential values (also percent-encoded, base64 or base64url, and a Basic credential's decoded user and password), and truncated by code points ([`upstream-error.ts`](../packages/core/src/upstream/upstream-error.ts)); query credentials redacted ([`upstream-url.ts`](../packages/core/src/upstream/upstream-url.ts), [`redact-url.ts`](../packages/core/src/net/redact-url.ts))                                                                                                                                                                                                                                                       | Partial: defense in depth for verbatim or encoded echoes; a hostile upstream can still split a credential visibly, and tool result content is not scrubbed                                                                                                                            |
| S: inbound token passthrough                         | See [Token passthrough](#token-passthrough)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Mitigated                                                                                                                                                                                                                                                                             |
| D: slow or huge upstream                             | Deadline, page, tool-count and byte limits on listing ([`upstream-client.ts`](../packages/core/src/upstream/upstream-client.ts) `UPSTREAM_DEFAULTS`); every byte of one tool call (handshake, notifications, result) counted as it streams against `UPSTREAM_MAX_RESULT_BYTES` (default 2 MiB), a larger result refused with `too_large`; transport byte cap and timeout in [`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts)                                                                                                                                                                                                                                                                                                               | Mitigated; an oversized result is refused, never truncated, and has no continuation                                                                                                                                                                                                   |
| T: unvalidated arguments                             | `mcp_call_tool` validates arguments against the catalogued `inputSchema` after policy and before any approval or upstream call; a schema it cannot check within bounds refuses the call (`schema_unsupported`) ([`schema-validate.ts`](../packages/core/src/modules/gateway/schema-validate.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Mitigated; `format` and patterns valid only without the Unicode flag are not asserted (left to the upstream)                                                                                                                                                                          |
| D: hostile input schema exhausts CPU                 | Only local references; `$recursiveRef`, `$recursiveAnchor`, `$dynamicRef`, `$dynamicAnchor` and reference cycles that never consume the arguments refused; size, depth, node, enum, pattern-length and argument limits; nested unbounded quantifiers refused on every subschema the validator can evaluate; a fixed work budget (`maxWorkUnits`) charging every subschema evaluation, argument read, key listing, string scan and error-copying depth, about 100 ms of validation on Node at worst; linear `uniqueItems` pre-check, and once any argument array has duplicates, at most 1,000,000 estimated pairwise comparisons; no format regex on caller input ([`schema-validate.ts`](../packages/core/src/modules/gateway/schema-validate.ts)) | Partial: regex matching is charged linearly, but the ReDoS check is a heuristic, so a pattern that backtracks without nesting (such as `a*b`) on a long string is bounded only by the size caps; the runtime CPU limit is the backstop, and Workers Free has no configurable `cpu_ms` |
| D: abandoned calls keep running upstream             | The upstream request inherits the caller's request signal, so closing or aborting the caller's HTTP request aborts it; the Worker enables `enable_request_signal` ([`meta-call-tool.ts`](../packages/core/src/modules/gateway/meta-call-tool.ts), [`wrangler.jsonc`](../apps/worker/wrangler.jsonc))                                                                                                                                                                                                                                                                                                                                                                                                                                                | Partial: a `notifications/cancelled` sent as a separate request reaches another stateless instance and cannot cancel the call                                                                                                                                                         |
| T: duplicate side effects                            | No retries of tool calls ([`upstream-client.ts`](../packages/core/src/upstream/upstream-client.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Mitigated; unknown write outcomes not labelled (**Open**)                                                                                                                                                                                                                             |
| S: upstream user identity                            | Upstream OAuth (discovery, PKCE, refresh, revoke, per-user consent) is not implemented; only static credentials                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | **Open**                                                                                                                                                                                                                                                                              |

### B5: upstream content to the model

| Threat                                                  | Mitigation                                                                                                                                                                                                                                                           | Status                                                                   |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| T: prompt injection via tool descriptions               | See [Prompt injection](#prompt-injection-from-upstream-content)                                                                                                                                                                                                      | Partial                                                                  |
| T: silent tool redefinition (rug pull)                  | Fingerprint over every model-visible field; drift quarantines the tool and invalidates approvals bound to the old fingerprint ([`fingerprint.ts`](../packages/core/src/catalog/fingerprint.ts), [`catalog-store.ts`](../packages/core/src/catalog/catalog-store.ts)) | Mitigated; drift is seen only on refresh (no periodic refresh, **Open**) |
| E: self-declared "read-only" tool runs without approval | Annotations can only raise risk; `readOnlyHint` alone gives `read` marked `hinted` ([`risk.ts`](../packages/core/src/policy/risk.ts))                                                                                                                                | Partial: hinted reads still run automatically by default                 |

### B6: gateway to storage and secrets

| Threat                                      | Mitigation                                                                                                                                                                                                                                                                                                                                                                                    | Status                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| I: database read exposes credentials        | See [Credential sealing](#credential-sealing)                                                                                                                                                                                                                                                                                                                                                 | Mitigated                                      |
| T: ciphertext moved to another row or owner | AAD binds owner and connection id ([`credential-vault.ts`](../packages/core/src/upstream/credential-vault.ts))                                                                                                                                                                                                                                                                                | Mitigated                                      |
| I: keyring in logs or serialized config     | Keyring is a non-enumerable property; startup errors never echo it ([`config.ts`](../packages/core/src/config.ts), [`context.ts`](../packages/core/src/modules/gateway/context.ts))                                                                                                                                                                                                           | Mitigated                                      |
| T: approval race or replay                  | Each state change is one conditional `UPDATE ... RETURNING`; approvals are single use and expire ([`approvals.ts`](../packages/core/src/policy/approvals.ts))                                                                                                                                                                                                                                 | Mitigated                                      |
| D: storage outage takes skills down         | Module tools drop and module routes answer 503; skills keep serving ([`http-app.ts`](../packages/core/src/http-app.ts))                                                                                                                                                                                                                                                                       | Mitigated                                      |
| R: audit loss                               | Audit write failures are logged and never fail the request                                                                                                                                                                                                                                                                                                                                    | Accepted                                       |
| I: audit retained forever                   | Retention option (90 days by default) and a bounded purge, `purgeExpiredGatewayData`, which also removes ended rate limit counters ([`modules/gateway/index.ts`](../packages/core/src/modules/gateway/index.ts)). No caller is wired yet: until a Worker cron runs it, `audit_events`, `audit_payloads` and `rate_limit_counters` grow without bound. Runtime log sinks are outside the purge | Partial: purge exists, cron not wired          |
| I: recorded arguments hold secrets          | Off by default. When an embedder opts in, payloads lose sensitive keys, the connection's own stored credential values, bearer, basic and JWT-shaped tokens and URL secrets, and are capped at 8 KiB. Redaction is pattern-based, so a secret under an innocuous key in an unrecognized shape is still stored                                                                                  | Partial: opt-in only, redaction is best effort |
| D: limiter outage or bypass                 | The limiter fails closed: a database error answers 500 or `internal_error`, never an unmetered call ([`rate-limit.ts`](../packages/core/src/modules/gateway/rate-limit.ts))                                                                                                                                                                                                                   | Mitigated                                      |

### B7: gateway to SkillX

The SkillX client verifies the manifest's canonical bytes, tree digest and Ed25519 signature
against a trusted, unrevoked key, and checks each file's size and sha256 before serving it
([`verify.ts`](../packages/core/src/skillx/verify.ts), [`client.ts`](../packages/core/src/skillx/client.ts)).
It is not wired into the Worker adapter. **Open:** per-caller entitlement. One shared SkillX token
would expose entitled content to every caller of the instance, so paid content waits for signed
entitlement leases ([`skillx-skill-provider.ts`](../packages/core/src/skillx/skillx-skill-provider.ts)).

### B8: operator to instance

An operator can read everything their instance stores or serves, including decrypted upstream
credentials and content a user was entitled to. This is out of scope by design and disclosed in
[SECURITY.md](../SECURITY.md); the gateway is not DRM.

## Cross-cutting topics

### SSRF

Upstream URLs are attacker-chosen. [`destination-policy.ts`](../packages/core/src/net/destination-policy.ts)
allows only HTTPS, refuses embedded credentials, private, loopback, link-local and reserved
literals ([`ip.ts`](../packages/core/src/net/ip.ts)), single-label, `.local`, `.internal` and
`home.arpa` names, and every host this instance answers to (resource host and `ALLOWED_HOSTS`, so
the gateway cannot call itself; [`context.ts`](../packages/core/src/modules/gateway/context.ts)
`destinationPolicyFor`). A DNS-over-HTTPS lookup ([`dns.ts`](../packages/core/src/net/dns.ts))
refuses names that resolve to a non-public address and fails closed on lookup failure. Every
redirect hop is re-validated ([`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts)). The check
runs when a connection is created and on every request. Private networks are allowed only on a
loopback development instance (`UPSTREAM_ALLOW_PRIVATE_NETWORKS`).

**Workers vs Node egress.** Workers `fetch` cannot pin the checked address, so on Workers a
hostile authoritative server can still rebind between check and connect
([ADR 0001](adr/0001-portable-stateless-gateway.md),
[ADR 0003](adr/0003-ssrf-safe-upstream-egress.md)); that residual risk stays inside Cloudflare's
network. The Node adapter closes the gap: upstream requests use an undici `Agent` whose connect-time
`lookup` resolves the host and refuses the connection when any address is outside the same policy
(`isPermittedAddress` in [`destination-policy.ts`](../packages/core/src/net/destination-policy.ts),
[`pinned-egress.ts`](../apps/node/src/pinned-egress.ts)), so the socket only connects to an address
that was checked. Network-layer egress rules (deny RFC 1918, link-local and metadata ranges) remain
useful defense in depth for a self-hosted container. SkillX registry fetches on Node go through the
same connect-time check, always without the private-network opt-in; on Workers they share the
upstream residual risk. An IP-address host skips DNS, so the pinned fetch checks it against the
same policy before connecting. Only upstream and SkillX registry requests are pinned: the token
key-set (JWKS) fetch and the DNS-over-HTTPS resolver use the runtime's global `fetch`, because their
targets are fixed in code or set by the operator, not by a caller.

### Confused deputy

The gateway acts for many users with its own authority (stored credentials, network position).
Controls: identity comes only from the verified token subject; every row lookup is owner-scoped;
`mcp_call_tool` only calls tools the caller could discover (enabled, not quarantined, not denied
by a `discover` policy); approvals bind owner, requesting client, connection, tool, fingerprint
and argument digest ([`approvals.ts`](../packages/core/src/policy/approvals.ts)); the gateway
refuses upstreams that are its own hosts. **Open:** admin shared connections do not exist, so no
cross-user credential is reachable today; adding them needs a new decision.

### Token passthrough

Forbidden. The inbound token's audience is this instance only, and the upstream request is built
from the stored connection credential ([`upstream-ops.ts`](../packages/core/src/modules/gateway/upstream-ops.ts)
`targetFor`). Tokens for another audience, including the production audience on staging, are
refused ([ADR 0001](adr/0001-portable-stateless-gateway.md)). Delegated backend calls, when they
exist, must use a token exchange for a recipient-bound credential, not the inbound token.

### Prompt injection from upstream content

Tool names, descriptions, schemas and results come from upstream servers and reach the model.
Controls today: titles and descriptions capped at ingest and again on output
([`catalog-model.ts`](../packages/core/src/catalog/catalog-model.ts), [`views.ts`](../packages/core/src/modules/gateway/views.ts));
fingerprint drift quarantine; optional quarantine of every new tool until approved
(`UPSTREAM_REQUIRE_TOOL_APPROVAL`); non-read calls need a human approval of the exact call, so an
injected instruction cannot complete a write alone; results are size-capped
(`UPSTREAM_MAX_RESULT_BYTES`); relayed progress messages are stripped of control, zero-width,
bidi and Unicode tag characters; and argument-validation refusals name only the failing keyword
and argument path, never schema text such as `const`, `enum` or pattern values
([`schema-validate.ts`](../packages/core/src/modules/gateway/schema-validate.ts)). **Open:**
sanitizing or labelling upstream text and results, and provenance or trust fields. Hinted
read-only tools still run without approval, so an injected chain of read calls can exfiltrate what those tools return.

### Credential sealing

Upstream credentials are sealed with AES-256-GCM under a versioned keyring, with AAD bound to the
owner and connection id; rows written under an old key are re-sealed with the current key on read
([`credential-vault.ts`](../packages/core/src/upstream/credential-vault.ts),
[`connection-store.ts`](../packages/core/src/upstream/connection-store.ts)). Credentials are write
only through the API. Shape limits live in [`credential.ts`](../packages/core/src/upstream/credential.ts).
See [ADR 0002](adr/0002-upstream-auth-sealing.md). **Open:** backup and restore with a
key-rotation runbook, and proof that a restore cannot revive a revoked credential.

### Separation of duties

A token holding `mcp:invoke` cannot change any management state, and an approval must be decided
by a different OAuth client of the same user than the one that requested it
([ADR 0005](adr/0005-separation-of-duties.md)). **Residual risk:** a client id identifies an OAuth
client, not a human. A user who gives one agent tokens for two clients lets it approve itself.
Approval surfaces should be operated only by a person.

## Open gaps

Each is unmitigated today and has work in flight or awaits an owner decision:

- upstream OAuth and per-user consent;
- cancelling a call in flight with `notifications/cancelled` (stateless serving routes it to another instance; closing the request works);
- rate limits on discovery tools, skills and management reads (tool calls and management changes are limited);
- periodic catalog refresh and `list_changed` handling;
- sanitizing or labelling upstream text;
- a scheduled caller for the audit and rate limit purge on Workers (the Node adapter runs it every 15 minutes; until a Worker cron runs it, audit rows and counters grow without bound there);
- token revocation before expiry;
- per-caller SkillX entitlement (signed leases);
- connect-time address pinning on Workers, which the runtime does not offer.
