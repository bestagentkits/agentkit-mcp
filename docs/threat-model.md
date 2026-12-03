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

| Asset                                                        | Where it lives                                                                                                                                                                                                                                                                       | Authority                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| Inbound access tokens                                        | Request memory only; never stored or forwarded                                                                                                                                                                                                                                       | AgentKit authorization server                             |
| Upstream credentials (`none`, `api_key`, `headers`, `oauth`) | `upstream_credentials`, sealed with AES-256-GCM ([`credential-vault.ts`](../packages/core/src/upstream/credential-vault.ts)); an `oauth` credential holds the access token, refresh token and client of one grant ([`oauth-grant.ts`](../packages/core/src/upstream/oauth-grant.ts)) | The connecting user                                       |
| Pending upstream OAuth flows                                 | `oauth_flows`: hashes of the state, the browser nonce and the confirmation code, plus a sealed payload (PKCE verifier, client, endpoints, the parked authorization code); expire 10 minutes after start ([`oauth-flow-store.ts`](../packages/core/src/upstream/oauth-flow-store.ts)) | The connecting user                                       |
| Upstream OAuth clients                                       | `oauth_clients`: dynamically registered or pre-registered clients (with any secret), sealed per owner and issuer ([`oauth-client-store.ts`](../packages/core/src/upstream/oauth-client-store.ts))                                                                                    | The connecting user                                       |
| Data encryption keyring                                      | Worker secret `DATA_ENCRYPTION_KEYS` ([`config.ts`](../packages/core/src/config.ts))                                                                                                                                                                                                 | The instance operator                                     |
| Upstream tool catalog, fingerprints, approved fingerprints   | `catalog_tools` ([`catalog-store.ts`](../packages/core/src/catalog/catalog-store.ts))                                                                                                                                                                                                | Upstream server (content), user (approval)                |
| Policies and approvals                                       | `policies`, `approvals` ([`evaluate.ts`](../packages/core/src/policy/evaluate.ts), [`approvals.ts`](../packages/core/src/policy/approvals.ts))                                                                                                                                       | The user                                                  |
| Audit events                                                 | `audit_events` or runtime logs ([`audit.ts`](../packages/core/src/audit/audit.ts)); metadata only, kept 90 days by default                                                                                                                                                           | The instance operator                                     |
| Recorded call arguments (opt-in)                             | `audit_payloads`, only when the embedder sets `recordAuditPayloads`; redacted and capped at 8 KiB ([`audit.ts`](../packages/core/src/audit/audit.ts))                                                                                                                                | The calling user (content), instance operator (retention) |
| Rate limit counters                                          | `rate_limit_counters`: owner, bucket, window and count, no request content; the bucket of a refusal-audit dedupe row holds the OAuth client ID and HTTP method ([`rate-limit.ts`](../packages/core/src/modules/gateway/rate-limit.ts))                                               | The instance operator                                     |
| Bundled example skills                                       | Built into the image ([`builtin-skills.ts`](../packages/core/src/skills/builtin-skills.ts))                                                                                                                                                                                          | This repository (Apache-2.0, public)                      |
| SkillX packages                                              | Fetched and verified per read ([`skillx/`](../packages/core/src/skillx/)); not wired into the Worker                                                                                                                                                                                 | SkillX registry and its signing key                       |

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
- **Another gateway user**: on a multi-user instance, any AgentKit account can hold `mcp:manage`
  for its own rows. Treated as hostile towards other people, for example by sending them an
  authorization link for its own connection (see [Upstream OAuth](#upstream-oauth)).
- **Upstream authorization server**: named by the upstream's metadata, so as untrusted as the
  upstream itself. Its metadata, registration and token responses are validated and size-capped.
- **Instance operator**: controls code, configuration, storage and keys of one deployment.
- **Network attacker**: can host arbitrary DNS names and servers, including ones that resolve to
  private addresses.

## Trust boundaries

| ID  | Boundary                                  | Entry point                                                                                                                                                                                                                                                                      |
| --- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1  | MCP host to gateway                       | `/mcp` ([`http-app.ts`](../packages/core/src/http-app.ts))                                                                                                                                                                                                                       |
| B2  | Management client to gateway              | `/api/v1/*` ([`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts))                                                                                                                                                                                            |
| B3  | Gateway to authorization server           | JWKS fetch ([`verifier.ts`](../packages/core/src/auth/verifier.ts))                                                                                                                                                                                                              |
| B4  | Gateway to upstream MCP servers           | [`upstream-client.ts`](../packages/core/src/upstream/upstream-client.ts) through [`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts)                                                                                                                                       |
| B4a | Gateway to upstream authorization servers | Discovery, registration, token, refresh and revocation requests ([`oauth-discovery.ts`](../packages/core/src/upstream/oauth-discovery.ts), [`oauth-client.ts`](../packages/core/src/upstream/oauth-client.ts)) through [`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts) |
| B5  | Upstream content to the model             | Meta-tool outputs ([`views.ts`](../packages/core/src/modules/gateway/views.ts), [`meta-call-tool.ts`](../packages/core/src/modules/gateway/meta-call-tool.ts))                                                                                                                   |
| B6  | Gateway to storage and secrets            | D1 binding, Worker secrets                                                                                                                                                                                                                                                       |
| B7  | Gateway to SkillX                         | [`skillx/http-transport.ts`](../packages/core/src/skillx/http-transport.ts) (code present, not wired)                                                                                                                                                                            |
| B9  | Browser to the OAuth callback             | `GET`/`POST` `/api/v1/oauth/callback[/{key}]`, no gateway token ([`rest-oauth.ts`](../packages/core/src/modules/gateway/rest-oauth.ts))                                                                                                                                          |
| B8  | Operator to instance                      | Deployment configuration and storage                                                                                                                                                                                                                                             |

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

| Threat                                               | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E/I: SSRF to private, loopback or metadata addresses | See [SSRF](#ssrf)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Partial on Workers (no DNS pinning); mitigated on Node (connect-time pinning)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| I: credential leak through redirects                 | Requests carrying any non-protocol header never follow a cross-origin redirect ([`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Mitigated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| I: credential leak in error text or URLs             | Upstream error and progress text stripped of control, zero-width, bidi and tag characters first, then of credential values (also percent-encoded, base64 or base64url, and a Basic credential's decoded user and password), and truncated by code points ([`upstream-error.ts`](../packages/core/src/upstream/upstream-error.ts)); query credentials redacted ([`upstream-url.ts`](../packages/core/src/upstream/upstream-url.ts), [`redact-url.ts`](../packages/core/src/net/redact-url.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Partial: defense in depth for verbatim or encoded echoes; a hostile upstream can still split a credential visibly, and tool result content is not scrubbed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| S: inbound token passthrough                         | See [Token passthrough](#token-passthrough)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Mitigated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| D: slow or huge upstream                             | Deadline, page, tool-count and byte limits on listing ([`upstream-client.ts`](../packages/core/src/upstream/upstream-client.ts) `UPSTREAM_DEFAULTS`); every byte of one tool call (handshake, notifications, result) counted as it streams against `UPSTREAM_MAX_RESULT_BYTES` (default 2 MiB), a larger result refused with `too_large`; transport byte cap and timeout in [`safe-fetch.ts`](../packages/core/src/net/safe-fetch.ts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Mitigated; an oversized result is refused, never truncated, and has no continuation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| T: unvalidated arguments                             | `mcp_call_tool` validates arguments against the catalogued `inputSchema` after policy and before any approval or upstream call; a schema it cannot check within bounds refuses the call (`schema_unsupported`) ([`schema-validate.ts`](../packages/core/src/modules/gateway/schema-validate.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Mitigated; `format` and patterns valid only without the Unicode flag are not asserted (left to the upstream)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| D: hostile input schema exhausts CPU                 | Only local references; `$recursiveRef`, `$recursiveAnchor`, `$dynamicRef`, `$dynamicAnchor` and reference cycles that never consume the arguments refused; size, depth, node, enum, pattern-length (per pattern and in total), pattern-nesting, repetition-count (minimum, or narrow-range maximum, at most 1,000) and argument limits, so preparing a schema (indexing it and analysing each distinct pattern once, linear in its length) is bounded; nested repetitions that cannot be proved unambiguous refused on every subschema the validator can evaluate; a fixed work budget (`maxWorkUnits`) charging every subschema evaluation, argument read, key listing, string scan, estimated regex backtracking and error-copying depth, about 100 ms of validation on Node at worst; linear `uniqueItems` pre-check, and once any argument array has duplicates, at most 1,000,000 estimated pairwise comparisons; no format regex on caller input ([`schema-validate.ts`](../packages/core/src/modules/gateway/schema-validate.ts)) | Partial: each regex match is charged an upper bound on its backtracking before it runs (polynomial in the string length, exponential for ambiguous repeated groups, times the counted repetitions every attempt repeats); that bound comes from a static analysis of the pattern built never to underestimate the degree and checked against measured V8 growth ([`regex-cost.ts`](../packages/core/src/modules/gateway/regex-cost.ts)), not from the engine itself, and its constant factors are calibrated, not proved; list arguments under a union of N variants reach the budget at about 1/N of the value cap; the runtime CPU limit is the backstop, and Workers Free has no configurable `cpu_ms` |
| D: abandoned calls keep running upstream             | The upstream request inherits the caller's request signal, so closing or aborting the caller's HTTP request aborts it; the Worker enables `enable_request_signal` ([`meta-call-tool.ts`](../packages/core/src/modules/gateway/meta-call-tool.ts), [`wrangler.jsonc`](../apps/worker/wrangler.jsonc))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Partial: a `notifications/cancelled` sent as a separate request reaches another stateless instance and cannot cancel the call                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| T: duplicate side effects                            | No retries of tool calls ([`upstream-client.ts`](../packages/core/src/upstream/upstream-client.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Mitigated; unknown write outcomes not labelled (**Open**)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| S: upstream user identity                            | Per-user upstream OAuth with PKCE S256, RFC 8707 `resource`, refresh and RFC 7009 revocation; see [Upstream OAuth](#upstream-oauth)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Mitigated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

### B4a: gateway to upstream authorization servers

| Threat                                                    | Mitigation                                                                                                                                                                                                                                                                                                                              | Status                                          |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| E/I: SSRF through metadata endpoints                      | Every discovered endpoint (authorization, token, registration, revocation, metadata hints) must pass the destination policy and DNS check ([`oauth-discovery.ts`](../packages/core/src/upstream/oauth-discovery.ts))                                                                                                                    | Partial (same rebinding limit as [SSRF](#ssrf)) |
| I: code, token or secret resent to another endpoint       | Requests carrying a code, token or client secret never follow a redirect (`maxRedirects: 0`); metadata fetches carry no credential ([`oauth-service.ts`](../packages/core/src/upstream/oauth-service.ts))                                                                                                                               | Mitigated                                       |
| S: metadata for another issuer                            | Exact RFC 8414 issuer comparison, `resource` must cover the upstream URL, S256 must be advertised ([`oauth-discovery.ts`](../packages/core/src/upstream/oauth-discovery.ts))                                                                                                                                                            | Mitigated                                       |
| S: mix-up (code sent to the wrong token endpoint)         | RFC 9207 `iss` checked when advertised; registered clients use a callback path unique to their issuer and a response on another path is refused ([`oauth-service.ts`](../packages/core/src/upstream/oauth-service.ts))                                                                                                                  | Partial: see [Upstream OAuth](#upstream-oauth)  |
| D: slow or huge responses                                 | 15 s timeout and 256 KiB cap per request ([`oauth-http.ts`](../packages/core/src/upstream/oauth-http.ts))                                                                                                                                                                                                                               | Mitigated                                       |
| D: gateway used to flood a third party with registrations | Per-owner `oauth_start` limit (30 per hour) and the 20 pending-flow limit are checked before any outbound request; registered clients are reused per owner and issuer ([`rest-oauth.ts`](../packages/core/src/modules/gateway/rest-oauth.ts), [`oauth-client-store.ts`](../packages/core/src/upstream/oauth-client-store.ts))           | Mitigated                                       |
| I: token leak in errors, views or audit                   | Error messages are written by the gateway, never copied from a response body; views and `mcp_diagnose` show a secret-free grant summary; OAuth tokens and client secrets are in `credentialSecrets`, so upstream error text and recorded payloads are scrubbed of them ([`credential.ts`](../packages/core/src/upstream/credential.ts)) | Mitigated                                       |

### B5: upstream content to the model

| Threat                                                  | Mitigation                                                                                                                                                                                                                                                           | Status                                                                            |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| T: prompt injection via tool descriptions               | See [Prompt injection](#prompt-injection-from-upstream-content)                                                                                                                                                                                                      | Partial                                                                           |
| T: silent tool redefinition (rug pull)                  | Fingerprint over every model-visible field; drift quarantines the tool and invalidates approvals bound to the old fingerprint ([`fingerprint.ts`](../packages/core/src/catalog/fingerprint.ts), [`catalog-store.ts`](../packages/core/src/catalog/catalog-store.ts)) | Partial: detected on refresh; see [Drift detection bound](#drift-detection-bound) |
| T: prompt injection through diagnostics                 | `mcp_diagnose` returns the error code and a fixed, gateway-written hint, never the free-text `lastError`, which may quote an upstream error message ([`meta-diagnose-tool.ts`](../packages/core/src/modules/gateway/meta-diagnose-tool.ts))                          | Mitigated                                                                         |
| E: self-declared "read-only" tool runs without approval | Annotations can only raise risk; `readOnlyHint` alone gives `read` marked `hinted` ([`risk.ts`](../packages/core/src/policy/risk.ts))                                                                                                                                | Partial: hinted reads still run automatically by default                          |

### B6: gateway to storage and secrets

| Threat                                      | Mitigation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Status                                         |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| I: database read exposes credentials        | See [Credential sealing](#credential-sealing)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Mitigated                                      |
| T: ciphertext moved to another row or owner | AAD binds owner and connection id ([`credential-vault.ts`](../packages/core/src/upstream/credential-vault.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Mitigated                                      |
| I: keyring in logs or serialized config     | Keyring is a non-enumerable property; startup errors never echo it ([`config.ts`](../packages/core/src/config.ts), [`context.ts`](../packages/core/src/modules/gateway/context.ts))                                                                                                                                                                                                                                                                                                                                                                             | Mitigated                                      |
| T: approval race or replay                  | Each state change is one conditional `UPDATE ... RETURNING`; approvals are single use and expire ([`approvals.ts`](../packages/core/src/policy/approvals.ts))                                                                                                                                                                                                                                                                                                                                                                                                   | Mitigated                                      |
| D: storage outage takes skills down         | Module tools drop and module routes answer 503; skills keep serving ([`http-app.ts`](../packages/core/src/http-app.ts))                                                                                                                                                                                                                                                                                                                                                                                                                                         | Mitigated                                      |
| R: audit loss                               | Audit write failures are logged and never fail the request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Accepted                                       |
| I: audit retained forever                   | Retention option (90 days by default) and a bounded purge, `purgeExpiredGatewayData`, which also removes ended rate limit counters ([`modules/gateway/index.ts`](../packages/core/src/modules/gateway/index.ts)). The 15-minute scheduled maintenance (the Worker cron and the Node adapter's timer) runs it first in each run, bounded on the Worker to 2 audit rounds and 1 counter round (up to 96,000 events a day) and on Node to 15 and 5 (up to 720,000 events a day); a larger backlog continues on later runs. Runtime log sinks are outside the purge | Partial: bounded per run; log sinks not purged |
| I: recorded arguments hold secrets          | Off by default. When an embedder opts in, payloads lose sensitive keys, the connection's own stored credential values, bearer, basic and JWT-shaped tokens and URL secrets, and are capped at 8 KiB. Redaction is pattern-based, so a secret under an innocuous key in an unrecognized shape is still stored                                                                                                                                                                                                                                                    | Partial: opt-in only, redaction is best effort |
| D: limiter outage or bypass                 | The limiter fails closed: a database error answers 500 or `internal_error`, never an unmetered call ([`rate-limit.ts`](../packages/core/src/modules/gateway/rate-limit.ts))                                                                                                                                                                                                                                                                                                                                                                                     | Mitigated                                      |

### B9: browser to the OAuth callback

| Threat                                                                  | Mitigation                                                                                                                                                                                                                                      | Status                               |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| S: forged or replayed authorization response                            | 256-bit single-use state stored only as a hash; each step (park, confirm, redeem) is one conditional `UPDATE` or `DELETE`; the flow expires 10 minutes after start ([`oauth-flow-store.ts`](../packages/core/src/upstream/oauth-flow-store.ts)) | Mitigated                            |
| S: another person's upstream account attached to the owner's connection | The callback never exchanges the code; tokens land only after the owner redeems a confirmation code through the authenticated API. See [Upstream OAuth](#upstream-oauth)                                                                        | Partial: social engineering residual |
| T: script or markup injection in the pages                              | All page text is HTML-escaped; `default-src 'none'`, `frame-ancestors 'none'`, `form-action` only `'self'` on the confirm page ([`rest-oauth.ts`](../packages/core/src/modules/gateway/rest-oauth.ts))                                          | Mitigated                            |
| I: code or confirmation code leaked                                     | `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, `nosniff`; the authorization code is useless without the sealed PKCE verifier                                                                                                        | Mitigated                            |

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
owner and connection id (pending OAuth flows and OAuth clients use the same keyring with a
purpose-bound AAD); rows written under an old key are re-sealed with the current key on read
([`credential-vault.ts`](../packages/core/src/upstream/credential-vault.ts),
[`connection-store.ts`](../packages/core/src/upstream/connection-store.ts)). Credentials are write
only through the API. Shape limits live in [`credential.ts`](../packages/core/src/upstream/credential.ts).
See [ADR 0002](adr/0002-upstream-auth-sealing.md). **Open:** backup and restore with a
key-rotation runbook, and proof that a restore cannot revive a revoked credential.

### Upstream OAuth

The gateway is the OAuth client for upstream MCP servers that require authorization
([`oauth-service.ts`](../packages/core/src/upstream/oauth-service.ts),
[`rest-oauth.ts`](../packages/core/src/modules/gateway/rest-oauth.ts)). This does not change its
inbound role: the caller's gateway token is never sent upstream.

**Threat: an owner targeting someone else.** On a multi-user instance the attacker is another
gateway user. They start an authorization on their own connection and send the authorization URL to
a victim. If the victim approves, the victim's upstream tokens would land on the attacker's
connection and the attacker could invoke tools as the victim. A client ID metadata document is the
same URL for every gateway user, so the consent screen cannot tell the two apart, and a server that
remembers an earlier approval may skip the screen entirely. Binding the `state` to the owner does not
help, because the owner is the attacker.

Mitigations:

- the authorization request carries `prompt=consent`;
- the callback (`GET`) parks the code without exchanging it and shows a page that names the
  connection and the authorization server and tells a visitor who received the link from someone
  else to close it;
- the confirm button (`POST`) needs the state and a nonce rendered only to the browser that came
  back from the authorization server, so the owner cannot press it with the state alone;
- it shows a one-time confirmation code (50 bits, stored hashed) and says never to share it;
- only the owner can redeem the code, with `POST /api/v1/connections/{id}/oauth/complete` (an
  `mcp:manage` token without `mcp:invoke`); five wrong codes drop the flow.

**Residual risk:** a victim who approves, presses Continue past the warning and then hands the
confirmation code to the attacker still attaches their account. That takes two deliberate acts the
pages warn against. An authorization server that ignores `prompt=consent` may skip its own screen;
the gateway's own steps still apply.

**Mix-up.** RFC 9700 section 4.4.2 asks a client that talks to several authorization servers to use
`iss` or distinct redirect URIs. The gateway checks RFC 9207 `iss` whenever the server advertises it,
and gives dynamically registered and pre-registered clients a callback path unique to the issuer
(`/api/v1/oauth/callback/{key}`), refusing a response on any other path. **Residual risk:** a client
ID metadata document fixes its redirect URI, so those clients share `/api/v1/oauth/callback`. A
malicious upstream could then route a victim to an honest server that does not send `iss` and have
its code sent, with the PKCE verifier, to the attacker's token endpoint. In a mix-up the victim is
the owner, who confirms and redeems their own flow as usual, so the confirmation code step does not
help here. The only signal is that the confirmation page names the authorization server the flow
was started for, which differs from the server the owner just approved at.

**Refresh races.** Isolates share no memory, so two can refresh the same grant at once. A refresh
stores its result only over the row it read (compare and swap). When it loses, it keeps its rotated
grant if the stored one is just a copy of the grant it renewed from, for example a concurrent
refresh that saw `invalid_grant` and dropped the refresh token; a genuinely newer grant or another
credential type wins ([`connection-store.ts`](../packages/core/src/upstream/connection-store.ts)). A
refresh refused with `invalid_grant`, `invalid_client` or `unauthorized_client` drops the refresh
token, so it is not retried on every call. A client refused with `invalid_client` is forgotten, but
only while it is still the stored one, so an old grant cannot take a newer client with it;
`unauthorized_client` (the client may not use that grant type) keeps the client. A pre-registered
client is stored only after a code exchange with it succeeds, so a mistyped one is not reused.

**Revocation.** Grants are revoked (RFC 7009, best effort) when the connection is deleted, when its
credential is replaced, when a grant arrives for a connection deleted mid-exchange or
mid-refresh, and on
re-authorization with a different issuer or client. Re-authorizing with the same client keeps the
old grant unrevoked, because many servers end every token of a client and user on any revocation;
the old refresh token is replaced or lapses.

### Separation of duties

A token holding `mcp:invoke` cannot change any management state, and an approval must be decided
by a different OAuth client of the same user than the one that requested it
([ADR 0005](adr/0005-separation-of-duties.md)). **Residual risk:** a client id identifies an OAuth
client, not a human. A user who gives one agent tokens for two clients lets it approve itself.
Approval surfaces should be operated only by a person.

## Drift detection bound

A redefined upstream tool is quarantined only when its catalog is next read. `list_changed` is not
observed, so detection rests on the 15-minute scheduled maintenance, which the Worker cron and the
Node adapter's timer both run
([`scheduled-refresh.ts`](../packages/core/src/modules/gateway/scheduled-refresh.ts)), and manual
refreshes. A catalog is due once it is an hour old (with a few minutes' grace, so a catalog
refreshed one run an hour earlier is due) or marked stale by a failed refresh, and each run
refreshes at most `SCHEDULED_REFRESH_LIMIT` connections (default 2), so the instance refreshes
4 × limit catalogs an hour. **Residual risk:** with N enabled connections, a change is detected
within about max(1 h, N / (4 × limit) h) + 15 min: about 1 h 15 min up to 8 connections at the
default, and proportionally later beyond that. The bound applies to both adapters; an embedder
gets it only by calling `runScheduled` on a similar timer. Selection takes each owner's oldest due
connection in turn, so one owner's backlog cannot delay another owner by more than one slot per
run, and a failing upstream backs off up to a day, during which its catalog is not re-read unless
its owner replaces the credential, re-enables it or refreshes it manually, each of which clears
the backoff.

The default limit is sized for Workers Free, which allows 50 external subrequests per invocation
(every fetch, including DNS-over-HTTPS lookups) and, counted separately, 50 D1 queries per
invocation (D1 queries also count against the 1,000 internal-service subrequests, not the 50
external ones). What is bounded: in a scheduled run each connection may make at most 4 upstream
HTTP requests (handshake, stream GET, one `tools/list` page) and receive at most 1 MiB across them,
redirects are refused and an old-key credential is not re-sealed, so one connection costs at most
7 D1 queries and 12 fetches (each request plus its DNS-over-HTTPS A and AAAA lookups) whatever its
upstream serves. A run on a migrated database adds at most 10 D1 queries (2 schema checks, 4 audit
and 1 counter purge statements, orphan cleanup, selection, summary), so the default run makes at
most 24 D1 queries and 24 fetches. An `oauth` connection whose access token is expired or about
to expire is renewed before listing, outside the 4-request allowance (otherwise the cron could
never refresh a connection with short-lived tokens): one token request to the grant's stored token
endpoint, redirects refused (3 fetches with its DNS lookups), and one D1 write, or at most 7 D1
queries when a concurrent writer races the race-safe store. An OAuth connection therefore costs at
most 14 D1 queries and 15 fetches, and the default run at most 38 D1 queries and 30 fetches. A
renewal refused for good (`invalid_grant`, `invalid_client`, `unauthorized_client`) drops the
refresh token and moves the connection to `auth_required`; a 401 from the upstream is not renewed
and retried within the run (that would double the request allowance), so the connection moves to
`auth_required` and its next use renews it. Not bounded by these figures: the first run on a new or
upgrading database, which also applies one batch per pending migration. Tests assert both limits
with healthy, paginating, redirecting and OAuth upstreams that need renewal
([`scheduled-refresh-budget.test.ts`](../packages/core/test/gateway/scheduled-refresh-budget.test.ts)).
An upstream that needs more requests fails with `budget_exceeded`, shown to its owner as the
connection's `lastError`, and backs off; one that sends more than 1 MiB fails fast with
`too_large` before its catalog is parsed, likewise keeping its status and showing the reason as
its `lastError` (a manual refresh has no such cap). Connections are refreshed one at a time, so a run holds
at most one claim: if the platform kills the invocation (CPU or memory), only the connection in
flight is charged with the failure and later connections are never claimed. A request refused by
the budget fails the refresh as `budget_exceeded` only when the refresh failed on that request; a
refused background stream reconnect never masks the upstream's real error, so a revoked
credential still moves the connection to `auth_required`. Each failure is charged to its own
connection and owner, so a tenant cannot spend another tenant's share of a run. **Residual risk:**
an over-budget upstream's catalog is re-read only by a manual refresh, so the detection bound above
does not apply to it. A scheduled claim counts as a failure until it settles, so a run killed
mid-refresh still backs the connection off. A connection is started only while its 10-second
budget (25 seconds for an OAuth connection, allowing 15 seconds for the renewal, which its lease
also covers) fits before the run's 5-minute deadline, and the rest are deferred unclaimed.
The purge runs first and is bounded, so retention does not depend on the refresh fitting. Operators
on Workers Paid raise `SCHEDULED_REFRESH_LIMIT` (up to 100) to shorten the bound. Free cron runs also
have a 10 ms CPU limit, which has not been measured on workerd; the 1 MiB cap bounds the parsing
and fingerprinting one catalog can cost, and sequential refresh confines a kill to one connection.

## Open gaps

Each is unmitigated today and has work in flight or awaits an owner decision:

- cancelling a call in flight with `notifications/cancelled` (stateless serving routes it to another instance; closing the request works);
- rate limits on discovery tools, skills and management reads (tool calls and management changes are limited);
- reacting to upstream `notifications/tools/list_changed` (periodic refresh exists, with the [detection bound](#drift-detection-bound) above; the per-operation upstream session never observes the signal);
- sanitizing or labelling upstream text;
- token revocation before expiry;
- per-caller SkillX entitlement (signed leases);
- connect-time address pinning on Workers, which the runtime does not offer.
