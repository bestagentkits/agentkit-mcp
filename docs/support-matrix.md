# Host and client support matrix

Which MCP hosts and clients are known to work with the gateway, and on what evidence. A cell says
**Verified** only when a repeatable check in this repository exercises it; everything else is
**Unverified**, which means unknown, not broken. Add a host result only with a reproducible check
or a recorded run (host name and version, gateway commit, steps, outcome) in the
[Phase 0 evidence report](phase-0-evidence.md).

## Evidence sources

| ID    | Check                                                                                                                                                                                                                                                                                                | What it exercises                                                                                                                                                                                                                                                                                    |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SMOKE | [`scripts/smoke.mjs`](../scripts/smoke.mjs) (`pnpm smoke:staging`)                                                                                                                                                                                                                                   | Official TypeScript SDK client against a deployed endpoint over the network: health, protected resource metadata, `401` challenge, then legacy and auto negotiation with tool listing, compatibility tools, `resources/read` and a missing-skill error. Anonymous unless `AGENTKIT_MCP_TOKEN` is set |
| UNIT  | `pnpm test` (vitest), notably [`skills.test.ts`](../packages/core/test/skills.test.ts), [`hardening.test.ts`](../packages/core/test/hardening.test.ts), [`http-app.test.ts`](../packages/core/test/http-app.test.ts), [`gateway-tools.test.ts`](../packages/core/test/gateway/gateway-tools.test.ts) | In-process requests to the Hono app with a test issuer: both protocol eras, native `skills/list`, token acceptance, gateway meta-tools                                                                                                                                                               |
| CONF  | [`test/conformance`](../test/conformance/conformance-suite.ts) (`pnpm test`)                                                                                                                                                                                                                         | The same MCP checks against the Workers adapter and the Node adapter over real HTTP: both eras, routing headers, Origin, Accept, body size, gateway storage and `subscriptions/listen`                                                                                                               |
| LIVE  | [`fixture-smoke.live.test.ts`](../packages/core/test/live/fixture-smoke.live.test.ts)                                                                                                                                                                                                                | Gateway to the deployed fixture upstream over the real network (needs the fixture key; skipped otherwise)                                                                                                                                                                                            |

The SDK version is pinned in [`package.json`](../package.json) (client) and
[`packages/core/package.json`](../packages/core/package.json) (server).

## Matrix

Columns:

- **2026-07-28**: the stateless protocol era (SDK discover, no `initialize`).
- **Legacy**: 2025-era `initialize` lifecycle served statelessly.
- **Native skills**: `io.modelcontextprotocol/skills` (`skills/list`, `skills/get`, `resources/read` on `skill://`).
- **Compat tools**: `skills_search`, `skills_list_available`, `skills_read`.
- **OAuth**: the host discovers metadata from the `401` challenge, signs the user in, and calls with an accepted token.

| Host or client            | 2026-07-28             | Legacy                 | Native skills                                                                             | Compat tools     | OAuth                                                                                                      |
| ------------------------- | ---------------------- | ---------------------- | ----------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| MCP TypeScript SDK client | Verified (SMOKE, UNIT) | Verified (SMOKE, UNIT) | Partial: `resources/read` verified (SMOKE); `skills/list` verified in-process only (UNIT) | Verified (SMOKE) | Partial: challenge and metadata verified (SMOKE); token acceptance verified with a test issuer only (UNIT) |
| Claude Code               | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| Claude Desktop            | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| Cursor                    | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| VS Code                   | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| ChatGPT                   | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |

## Protocol features

What the gateway serves of the 2026-07-28 revision beyond the basic methods, and on what evidence.
The decisions are in [ADR 0013](adr/0013-protocol-hardening-listen-cache-telemetry.md).

| Feature                                                     | Status                                                                           | Evidence         |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------- |
| `Mcp-Method` and `Mcp-Name` checked against the body        | Served on both eras; mismatch answers `400` with `-32020`                        | CONF, UNIT       |
| Request body cap                                            | 4 MiB on both eras (`413`)                                                       | CONF             |
| `x-mcp-header` / `Mcp-Param-*`                              | Not offered: annotations are left out of listed upstream schemas                 | UNIT             |
| `subscriptions/listen` with tools, prompts, resources lists | Served to callers holding `mcp:discover`, polled every 30 s, up to about 20 min  | CONF (ack), UNIT |
| Per-resource subscriptions (`resourceSubscriptions`)        | Not served; left out of the acknowledged subset                                  | UNIT             |
| `list_changed` on the 2025 era                              | Not served (`listChanged: false`): no session or stream                          | UNIT             |
| Cache hints (`ttlMs`, `cacheScope`)                         | Every cacheable result is `private` with `ttlMs: 0`                              | UNIT             |
| W3C trace context in `_meta` or headers                     | `traceparent` continued and propagated upstream; `tracestate`, `baggage` dropped | UNIT             |

No host has used any of these through a deployment yet.

## Non-interactive authentication

How a principal can obtain and present a token without a browser. **Verified** follows the same
evidence rule as the host matrix; a row that needs the authorization server's live token endpoint
stays **Unverified** until a recorded staging run exists.

| Mechanism                                                                    | Gateway support                                                                                                                                                                                                                                                                                                   | Evidence                                                     |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| OAuth client credentials, `client_secret_post` (RFC 6749 4.4)                | Accepted: the AgentKit service token shape, 60 s lifetime, own tenant, gateway scopes only ([auth contract](auth-contract.md#service-principals-oauth-client-credentials))                                                                                                                                        | Verified with a test issuer (UNIT); live issuance Unverified |
| Private-key JWT client authentication (RFC 7523)                             | Not supported: the authorization server refuses `client_assertion`                                                                                                                                                                                                                                                | Not claimed                                                  |
| Delegated actor chain (RFC 8693 `act` on this audience)                      | Accepted and recorded as `delegated`; the authorization server does not issue such tokens for this audience today                                                                                                                                                                                                 | Verified with a test issuer (UNIT)                           |
| Enterprise-Managed Authorization (ID-JAG via RFC 7523 jwt-bearer)            | Only with `EMA_ENABLED`: an organization's confidential client exchanges an ID-JAG from its trusted IdP at `POST /api/v1/ema/token` for a 300 s token acting as the linked user, narrowed by the organization's policy ([auth contract](auth-contract.md#enterprise-principals-enterprise-managed-authorization)) | Verified with a fake IdP (UNIT); no real IdP Unverified      |
| DPoP, mTLS-bound tokens, workload identity federation, agent identity drafts | Not supported and not claimed; tracked separately as their specifications settle                                                                                                                                                                                                                                  | Not claimed                                                  |
| Fallback                                                                     | A person's token from a host's interactive sign-in, or a personal session the person controls                                                                                                                                                                                                                     | See the host matrix                                          |

## Capability registry

What one deployment serves is published at `GET /api/v1/capabilities`: public (no token, CORS `*`,
cached for 5 minutes) and read-only, on every instance whatever `MODULES` says. The `server_info`
tool embeds the same document as its `capabilities` field and reads its summary fields from it. It is
built once per instance by [`capabilities.ts`](../packages/core/src/capabilities.ts) from
configuration and module state, and its shape is the `CapabilitiesDocument` schema in
[`openapi.yaml`](openapi.yaml). Module tools are not listed by hand: each running module is asked to
register its tools for a caller holding every scope it enforces, and a scope is listed for a tool when
the tool disappears without it.

| Field           | What it states                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server`        | Name, version, build commit when known, deployment environment                                                                                                                                                                                                                                                                                                                                                                     |
| `protocol`      | MCP revisions served (newest first), Streamable HTTP, the endpoint, and that the 2025 era is served statelessly                                                                                                                                                                                                                                                                                                                    |
| `extensions`    | `io.modelcontextprotocol/skills` and the compatibility tools that cover hosts without it; `io.modelcontextprotocol/tasks` while `MCP_TASKS_ENABLED` is on and the gateway runs; `io.modelcontextprotocol/enterprise-managed-authorization` with `verified: false` while `EMA_ENABLED` is on                                                                                                                                        |
| `modules`       | Each module, whether it runs here, why not, `servicePrincipals`: whether a service principal (OAuth client credentials) may use it, and `enterprisePrincipals`: whether an Enterprise-Managed Authorization principal may                                                                                                                                                                                                          |
| `tools`         | Every tool this instance can serve, the module that registers it and the scopes an authenticated caller needs for it; module tools only while their module runs                                                                                                                                                                                                                                                                    |
| `content`       | Whether resources, prompts and completions are served (resources always, for the skills) and the running modules that serve them                                                                                                                                                                                                                                                                                                   |
| `auth`          | `AUTH_MODE`, the resource, the authorization server, the protected resource metadata URL and the advertised scopes; with `EMA_ENABLED`, the EMA issuer among the authorization servers and `enterpriseManaged` (issuer, metadata URL, token endpoint, spec revision, ID-JAG draft, the entitlement source, `verified: false`), else `null`                                                                                         |
| `upstream`      | While the gateway runs: upstream OAuth, approval of new tools, resources and prompts, the result size cap, `exposure` (the exposure modes, the default mode, the hybrid and direct tool limits, and the scopes direct tools need) and `content` (the gateway's own prompts, the scopes gateway and upstream content need, the list page size, the items stored per connection and kind, and the completion value cap); else `null` |
| `subscriptions` | Whether `subscriptions/listen` delivers `list_changed` (a running module offers a change feed), that per-resource subscriptions are not served, and the poll interval, stream lifetime and per-instance stream cap per owner                                                                                                                                                                                                       |
| `telemetry`     | Whether OpenTelemetry traces are exported (`OTEL_EXPORTER_OTLP_ENDPOINT` set) and whether metrics are (`OTEL_METRICS_EXPORTER=otlp`), never the collector or its headers                                                                                                                                                                                                                                                           |

It describes the deployment, not a host: a capability listed there is served by the gateway, and
whether a host uses it is what the matrix above records. Tests in
[`capabilities.test.ts`](../packages/core/test/capabilities.test.ts) hold the `tools` list equal to
what `tools/list` returns for a caller with every advertised scope, and `content` equal to the
capabilities the MCP server advertises.

## Known limits on the evidence

- **No real sign-in yet.** Staging runs `AUTH_MODE=optional` because the staging authorization
  server cannot yet issue tokens for the staging audience ([ADR 0001](adr/0001-portable-stateless-gateway.md)).
  No host has completed OAuth against any deployment, so the OAuth column cannot become Verified
  for any host until that lands.
- **Gateway meta-tools are untested on staging with a host.** They need `mcp:discover` or
  `mcp:invoke`, which anonymous callers never hold. The meta-tools and approval flow are covered
  in-process (UNIT) and against the fixture upstream (LIVE) only.
- **Tool-call behavior is verified in-process only.** Argument validation, the result size cap,
  cancellation and progress relay are covered by UNIT
  ([`schema-validate.test.ts`](../packages/core/test/gateway/schema-validate.test.ts),
  [`gateway-call-safety.test.ts`](../packages/core/test/gateway/gateway-call-safety.test.ts),
  [`upstream-client.test.ts`](../packages/core/test/upstream/upstream-client.test.ts)). No host has
  shown progress notifications or cancelled a call through a deployment, and cancellation of a
  plain JSON response on Workers depends on the `enable_request_signal` compatibility flag, which
  no deployed check exercises yet.
- **Gateway resources, prompts and completions are verified in-process only.** First-party and
  federated `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`,
  `prompts/get` and `completion/complete`, their scope challenges and their Workers Free budgets are
  covered by UNIT with the TypeScript SDK client and a synthetic upstream
  ([`gateway-content.test.ts`](../packages/core/test/gateway/gateway-content.test.ts),
  [`content-budget.test.ts`](../packages/core/test/gateway/content-budget.test.ts)). No host has
  listed, read or attached a gateway resource or prompt through a deployment, and how a host shows
  `agentkit-mcp://` URIs or expands a wrapped template is unverified.
- **Build with AK is verified in-process only.** The `build_with_ak` tools, prompts, resources,
  scope challenges, token exchange and per-call budgets are covered by UNIT against a fake
  authorization server and a fake Build with AK API
  ([`build-with-ak.test.ts`](../packages/core/test/build-with-ak/build-with-ak.test.ts),
  [`build-with-ak-budget.test.ts`](../packages/core/test/build-with-ak/build-with-ak-budget.test.ts),
  [`token-exchange.test.ts`](../packages/core/test/auth/token-exchange.test.ts)). No deployment
  enables the module yet: the authorization server must first let the gateway client exchange
  tokens for the Build with AK audience, so no host has called a Build with AK tool through the
  gateway.
- **Account and Contributor are verified in-process only.** The `account_*` and `contributor_*`
  tools, scope gating and challenges, token exchange per scope, tenant isolation, error mapping,
  two-call confirmation, idempotency keys and handoff links are covered by UNIT against a fake
  authorization server and a fake Account and Contributor API modelled on its OpenAPI contract
  (scopes, money gating, idempotency and confirmation per grant and operation; no business logic)
  ([`account-contributor.test.ts`](../packages/core/test/first-party-api/account-contributor.test.ts)).
  No deployment enables the modules yet, and no host has called them against the real APIs.
- **MCP Tasks are verified in-process only.** Off by default and on in staging: with
  `MCP_TASKS_ENABLED=true` the gateway advertises `io.modelcontextprotocol/tasks` (2026-07-28) and serves
  `mcp_refresh_catalog` as a task with `tasks/get`, `tasks/update` and `tasks/cancel`. Task
  creation, polling, cancellation, the `-32021` refusal of undeclaring clients, handle binding,
  expiry and restart recovery are covered by UNIT with raw 2026-era requests
  ([`mcp-tasks-gateway.test.ts`](../packages/core/test/tasks/mcp-tasks-gateway.test.ts)), since the
  pinned SDK client refuses `resultType: "task"`. No host has created or polled a task through a
  deployment; on staging, anonymous callers hold no `mcp:discover`, so the tool and tasks need a
  signed-in caller. The 2025-11-25 experimental tasks, `notifications/tasks` and federated upstream tasks
  are not served ([ADR 0014](adr/0014-durable-jobs-and-mcp-tasks.md#not-supported)).
- **Enterprise-Managed Authorization is verified in-process only.** Off by default and on in no
  deployment: with `EMA_ENABLED=true` the gateway serves EMA authorization server metadata and
  `POST /api/v1/ema/token` for the `io.modelcontextprotocol/enterprise-managed-authorization`
  extension (2026-07-28, ID-JAG draft 06). ID-JAG validation, issuer confusion, cross-organization
  and replay refusals, linking, policy narrowing, revocation, organization disable, the default
  entitlement (the organization registry) and a hook replacing it, and coexistence with
  service principals are covered by UNIT against a fake IdP with keys generated in the tests
  ([`gateway-ema.test.ts`](../packages/core/test/gateway/gateway-ema.test.ts)). No real IdP or
  enterprise client has run the flow; both adapters use the default entitlement with nothing extra
  configured (UNIT, [`worker-ema.test.ts`](../apps/worker/test/worker-ema.test.ts),
  [`server.test.ts`](../apps/node/test/server.test.ts)), and the registry says `verified: false`
  ([ADR 0018](adr/0018-enterprise-managed-authorization.md#verification-status)).
- **Change notifications are verified in-process and over local HTTP only.** The listen
  acknowledgement is checked on both adapters (CONF). Notifications after a change, per-owner
  isolation, graceful completion and the stream cap are checked in-process (UNIT,
  [`gateway-listen.test.ts`](../packages/core/test/gateway/gateway-listen.test.ts)). No host has
  held a listen stream open against a deployment, and how long Workers keeps one open in production
  is unmeasured.
- **Native skills on a real host.** No native-capable host has listed or activated a skill from the
  gateway. Delivering a skill file is not proof that the host activates it.
- **Node adapter without a host result.** The Node adapter (`apps/node`, Docker image) exists and
  the conformance suite runs against it in process over real HTTP, next to the Workers adapter. No
  host result has been recorded against a Node deployment yet.

## Adding a host result

1. Record the host name and exact version, the gateway endpoint and commit (`/healthz` reports it),
   the auth mode, and the steps.
2. For each column, record pass, fail or not supported, with the observed error code.
3. Put the run in the [Phase 0 evidence report](phase-0-evidence.md) (or its successor record) and
   change the cell here, citing that run. Do not mark a cell Verified from documentation or vendor
   claims.
