# Host and client support matrix

Which MCP hosts and clients are known to work with the gateway, and on what evidence. A cell says
**Verified** only when a repeatable check in this repository exercises it; everything else is
**Unverified**, which means unknown, not broken. The machine-readable form, with evidence per cell,
the mixed-era upstream results and the exact steps an owner runs for each unverified host, is
[`conformance/compatibility-matrix.json`](conformance/compatibility-matrix.json);
[`compatibility-matrix.test.ts`](../packages/core/test/compatibility-matrix.test.ts) holds it equal
to the protocol registry and holds this page to name every extension, rule, upstream and host in
it. Add a host result only with a reproducible check
or a recorded run (host name and version, gateway commit, steps, outcome) in the
[Phase 0 evidence report](phase-0-evidence.md).

## Evidence sources

| ID    | Check                                                                                                                                                                                                                                                                                                | What it exercises                                                                                                                                                                                                                                                                                                                                                  |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SMOKE | [`scripts/smoke.mjs`](../scripts/smoke.mjs) (`pnpm smoke:staging`)                                                                                                                                                                                                                                   | Official TypeScript SDK client against a deployed endpoint over the network: health, protected resource metadata, `401` challenge, then legacy and auto negotiation with tool listing, compatibility tools, `resources/read` and a missing-skill error. Without `AGENTKIT_MCP_TOKEN`, a deployment that requires sign-in is checked up to its `401` challenge only |
| UNIT  | `pnpm test` (vitest), notably [`skills.test.ts`](../packages/core/test/skills.test.ts), [`hardening.test.ts`](../packages/core/test/hardening.test.ts), [`http-app.test.ts`](../packages/core/test/http-app.test.ts), [`gateway-tools.test.ts`](../packages/core/test/gateway/gateway-tools.test.ts) | In-process requests to the Hono app with a test issuer: both protocol eras, native `skills/list`, token acceptance, gateway meta-tools                                                                                                                                                                                                                             |
| CONF  | [`test/conformance`](../test/conformance/conformance-suite.ts) (`pnpm test`)                                                                                                                                                                                                                         | The same MCP checks against the Workers adapter and the Node adapter over real HTTP: both eras, routing headers, Origin, Accept, body size, gateway storage and `subscriptions/listen`                                                                                                                                                                             |
| LIVE  | [`fixture-smoke.live.test.ts`](../packages/core/test/live/fixture-smoke.live.test.ts)                                                                                                                                                                                                                | Gateway to the deployed fixture upstream over the real network (needs the fixture key; skipped otherwise)                                                                                                                                                                                                                                                          |
| HOST  | A maintainer run in the shipping host against staging, recorded on the issue linked from the row                                                                                                                                                                                                     | The host product itself: connection, sign-in, era, views and approval hand-off as the person sees them                                                                                                                                                                                                                                                             |

The SDK version is pinned in [`package.json`](../package.json) (client) and
[`packages/core/package.json`](../packages/core/package.json) (server).

## Matrix

Columns:

- **2026-07-28**: the stateless protocol era (SDK discover, no `initialize`).
- **Legacy**: 2025-era `initialize` lifecycle served statelessly.
- **Native skills**: `io.modelcontextprotocol/skills` (`skills/list`, `skills/get`, `resources/read` on `skill://`).
- **Compat tools**: `skills_search`, `skills_list_available`, `skills_read`.
- **OAuth**: the host discovers metadata from the `401` challenge, signs the user in, and calls with an accepted token.

| Host or client            | 2026-07-28                                   | Legacy                          | Native skills                                                                             | Compat tools                                 | OAuth                                                                                                      |
| ------------------------- | -------------------------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| MCP TypeScript SDK client | Verified (SMOKE, UNIT)                       | Verified (SMOKE, UNIT)          | Partial: `resources/read` verified (SMOKE); `skills/list` verified in-process only (UNIT) | Verified (SMOKE)                             | Partial: challenge and metadata verified (SMOKE); token acceptance verified with a test issuer only (UNIT) |
| Claude Code               | Verified (HOST, Code tab of the desktop app) | Unverified                      | Unverified: the host reads skills through the compat tools                                | Verified (HOST, Code tab of the desktop app) | Partial: claude.ai connector tokens accepted; CLI sign-in not run (HOST)                                   |
| Claude Desktop            | Verified (HOST)                              | Partial: list calls only (HOST) | Unverified: no `skills/list` in the logged windows                                        | Verified (HOST)                              | Verified (HOST)                                                                                            |
| Cursor                    | Unverified                                   | Unverified                      | Unverified                                                                                | Unverified                                   | Unverified                                                                                                 |
| VS Code                   | Unverified                                   | Unverified                      | Unverified                                                                                | Unverified                                   | Unverified                                                                                                 |
| ChatGPT                   | Unverified                                   | Unverified                      | Unverified                                                                                | Unverified                                   | Unverified                                                                                                 |
| Codex CLI                 | Unverified                                   | Unverified                      | Unverified                                                                                | Unverified                                   | Unverified                                                                                                 |

## Extensions

The [extension registry](../packages/core/src/protocol/extensions.ts) is the one place that decides
what the gateway negotiates; the decisions are in
[ADR 0016](adr/0016-extension-registry-and-protocol-era-bridge.md). Only an extension served
natively in an era lands in that era's `capabilities.extensions` (the `initialize` result on
2025-11-25, `server/discover` on 2026-07-28), and server construction fails if anything else would.
No extension is declared to an upstream or forwarded from one unchanged; upstream MCP Apps views are
translated only through `best.agentkit/apps-federation`.

| Extension                                                  | 2026-07-28 | 2025-11-25 | A host without it, or every host when not served                                                                                                                                    | Upstream      |
| ---------------------------------------------------------- | ---------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `io.modelcontextprotocol/skills`                           | Native     | Native     | `skills_search`, `skills_list_available`, `skills_read`                                                                                                                             | Not forwarded |
| `io.modelcontextprotocol/tasks`                            | Optional   | Not served | Synchronous `tools/call`; `mcp_refresh_catalog` answers with the result                                                                                                             | Not forwarded |
| `io.modelcontextprotocol/files` (draft)                    | Optional   | Not served | `artifact_create_upload`, then a `PUT` of the bytes, then `artifact_finalize`                                                                                                       | Not forwarded |
| `io.modelcontextprotocol/ui`                               | Optional   | Not served | Text and structured tool results; the gateway's own views only, no upstream `ui://` reference is relayed                                                                            | Not forwarded |
| `best.agentkit/apps-federation` (AgentKit vendor)          | Optional   | Not served | Text and structured tool results, no upstream view link; served to qualified OAuth clients, or to any MCP Apps host with `*` ([ADR 0026](adr/0026-upstream-mcp-apps-federation.md)) | Translated    |
| `io.modelcontextprotocol/events`                           | Not served | Not served | `list_changed` over `subscriptions/listen` (2026 era); with `MCP_EVENTS_ENABLED`, webhooks ([ADR 0015](adr/0015-mcp-events-webhook-gateway.md))                                     | Not forwarded |
| `io.modelcontextprotocol/oauth-client-credentials`         | Accepted   | Accepted   | Interactive OAuth sign-in; negotiated in authorization metadata, not here                                                                                                           | Not forwarded |
| `io.modelcontextprotocol/enterprise-managed-authorization` | Optional   | Optional   | Interactive OAuth sign-in or client credentials; negotiated in authorization metadata, not here                                                                                     | Not forwarded |

Optional means served only when the instance turns the feature on: Tasks while `MCP_TASKS_ENABLED`
is on and the gateway module runs with its database, MCP Apps while `MCP_APPS_ENABLED` is on and the
gateway module runs, upstream MCP Apps federation while `MCP_APPS_FEDERATION_ENABLED` is on as well and
only to an OAuth client listed in `MCP_APPS_FEDERATION_CLIENTS`, or any MCP Apps host with `*` (unverified with a live host, so
`verified: false`), Enterprise-Managed Authorization while
`EMA_ENABLED` is on (the capability document states the condition). When it is off, the capability
document still lists it, as not served (`enabled: false`, `protocolVersions: []`). Enterprise-Managed
Authorization is an authorization extension: the gateway's EMA authorization server appears in the
protected resource metadata's `authorization_servers` with its RFC 8414 metadata, never in
`capabilities.extensions`, and the capability document marks it `verified: false` until a real IdP
proof of concept ([ADR 0018](adr/0018-enterprise-managed-authorization.md#verification-status)). The extension is not defined before 2026-07-28, so the 2025-11-25 era never
advertises it; while it is on, a 2025-11-25 `tasks/*` request is refused with `-32021` naming the
extension, as a client that does not declare it is on 2026-07-28. The draft File Transfer extension
is served while `ARTIFACTS_ENABLED` and `MCP_FILE_TRANSFER_ENABLED` are on and the gateway has an
artifact store ([ADR 0017](adr/0017-artifact-gateway.md)). It builds on the 2026-07-28 per-request
client capabilities, so the 2025-11-25 era never advertises it, and there `artifact_upload` answers
`-32021` to a call that needs an upload target; the compatibility tools serve every era. It serves
one file per call with `url` targets, stores empty files inline, and answers the draft's error
classes (tool results with `isError: true` for files it cannot accept and bytes that have not
arrived, `-32602` only for a bad `requestState`); several files per call and `form` targets are not
served.

### MCP Apps audit

Checked on 2026-12-06 against the
[MCP Apps specification](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)
(SEP-1865, stage Stable in the [extensions overview](https://modelcontextprotocol.io/extensions/overview))
and the pinned SDK (`@modelcontextprotocol/server` and `@modelcontextprotocol/client` 2.5.0, rechecked on 2026-12-11):

- **Specification.** A host declares `io.modelcontextprotocol/ui` with `mimeTypes`
  (`text/html;profile=mcp-app`); a server advertises it with an empty settings object. A tool links
  a view with `_meta.ui.resourceUri` (the older `_meta["ui/resourceUri"]` key is deprecated) and
  `_meta.ui.visibility` (default `["model", "app"]`); a view is a `ui://` resource whose
  `resources/read` content carries `_meta.ui` with `csp` (`connectDomains`, `resourceDomains`,
  `frameDomains`, `baseUriDomains`), `permissions`, `domain` and `prefersBorder`. Servers may omit
  views from `resources/list`, should check client capabilities before linking views, and must keep a
  meaningful `content` for hosts without the extension. The view talks to the host over
  `postMessage` JSON-RPC (`ui/initialize`, `ui/notifications/tool-result`, `tools/call`,
  `ui/open-link`, `ui/message`).
- **Pinned SDK.** Version 2.5.0, like 2.4.0 before it, has no MCP Apps helper the gateway uses. Everything rides on generic
  surfaces it does carry: `capabilities.extensions`, the per-request client capabilities in the
  2026-07-28 request `_meta`, tool `_meta` and `resources/read` content `_meta`.
  [`mcp-apps.test.ts`](../packages/core/test/apps/mcp-apps.test.ts) proves each of them through the
  SDK client.
- **Served.** With `MCP_APPS_ENABLED`, on the 2026-07-28 era only, there are nine read-only
  gateway-owned views under `ui://agentkit-mcp/`: capabilities, connections, tool review,
  operations, approvals, attention, usage, artifacts and subscription quota. Existing observability,
  artifact and subscription tools link theirs; capabilities, connections and tool review are linked
  by no tool and stay readable. Each view opens as one line with a "Show details" button, and tool
  results are unchanged ([ADR 0024](adr/0024-gateway-owned-mcp-apps.md)). The approvals view uses
  `ui/open-link`, and only to hand the person to the existing approval page.
- **Upstream views (federation).** With `MCP_APPS_FEDERATION_ENABLED` (off by default), on a
  connection its owner opted in (`appsFederation`, off by default), a
  model-visible direct tool whose upstream links a view is listed to an OAuth client in
  `MCP_APPS_FEDERATION_CLIENTS` whose request declares both `io.modelcontextprotocol/ui` and
  `best.agentkit/apps-federation` (or, with `*` in that list, to any host declaring the former, with
  every tool outside the viewed servers listed as model-only), with `_meta.ui.resourceUri` set to an opaque
  `ui://agentkit-mcp-upstream/` handle. Reads repeat every check, serve the upstream document
  unchanged within 512 KiB and metadata within 16 KiB, relay a validated CSP and drop `permissions`
  and `domain`; a call the view marks with `_meta["best.agentkit/view"]` must stay on its own
  connection and target a tool whose visibility includes `"app"` (a model-only tool's visibility is
  relayed even without a view), and its audit names the handle's digest ([ADR 0026](adr/0026-upstream-mcp-apps-federation.md),
  [threat model B18](threat-model.md#b18-upstream-mcp-apps-view-in-the-host-to-gateway)). Pins:
  specification 2026-01-26, host SDK `@modelcontextprotocol/ext-apps` 2.1.0. No host is qualified
  yet and upstream views are not verified in any live host, so the extension is `verified: false`.
  The code default of the allowlist is empty; the hosted gateway sets `*`.
- **Not served.**
  - The 2025-11-25 era: stateless serving keeps no `initialize` capabilities.
  - Other upstream tool `_meta` is dropped, a tool its upstream
    marks app-only (`_meta.ui.visibility` without `"model"`) is not catalogued, and upstream `ui://`
    resources and templates are not federated as ordinary resources.
  - App-only tools (`visibility: ["app"]`), `ui/message` and approval decisions from a view.
  - Views for jobs and MCP Events deliveries, which have no read tool to link.
- **Hosts.** Claude Desktop 18.35363.2 rendered all eight views against staging on 2026-12-08,
  handed the held call to the exact approval page with `ui/open-link`, and the call approved on that
  page ran once ([run](https://github.com/bestagentkits/agentkit-mcp/issues/65#issuecomment-7511353545)).
  Every other host stays Unverified until a run is recorded. Two browser checks run in headless Chromium, neither part of
  `pnpm test` (BROWSER):
  - [`apps-reference-host.mjs`](../scripts/apps-reference-host.mjs) (`pnpm apps:reference-host`)
    renders every view through the official `@modelcontextprotocol/ext-apps` 2.1.0 `AppBridge`,
    framed by a sandbox proxy as in the ext-apps `basic-host` example. It covers drill-downs and the
    approval card's `ui/open-link` hand-off, both opened and refused, and the decided call runs once
    ([ADR 0024](adr/0024-gateway-owned-mcp-apps.md#addendum-reference-host-check)).
  - [`apps-host-smoke.mjs`](../scripts/apps-host-smoke.mjs) renders every view in a
    `sandbox="allow-scripts"` iframe of a fake host page, at an opaque origin.

  Both checks pass with zero CSP violations.

A client that declares an extension the gateway does not serve is served as if it had not, and the
methods of such an extension answer `-32601`. Malformed extension metadata is refused: `400` with
`-32602` on the 2026 era, and a JSON-RPC error (the pinned SDK uses `-32603`) on the 2025 era.
Evidence: [`protocol-registry.test.ts`](../packages/core/test/protocol-registry.test.ts) (UNIT) and the
extension checks of the [conformance suite](../test/conformance/conformance-suite.ts) (CONF).

## Protocol era bridging

Where the gateway proxies connected MCP servers, each upstream operation is a separate client session
in the upstream's own era, and the answer is rebuilt for the client's era. The
[bridge rules](../packages/core/src/protocol/bridge.ts) list what crosses and how, each with its
tests:

| Rule                           | Treatment  | What happens                                                                                                             |
| ------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| `upstream-era-selection`       | Translated | Legacy first; pinned 2026-07-28 when stored or when the handshake gets a JSON-RPC refusal; one fallback, era then stored |
| `upstream-version-unsupported` | Refused    | Before a session opens: `protocol_error` naming the revisions offered and the ones the gateway can negotiate upstream    |
| `tool-definitions`             | Translated | Rebuilt: scrubbed text, no `x-mcp-header`, output schema, icons, `execution` or upstream `_meta`                         |
| `tool-results`                 | Translated | Projected per client era; reserved `_meta` of the upstream hop dropped, vendor `_meta` kept                              |
| `request-meta`                 | Dropped    | The client's `_meta` and capabilities are not forwarded; the gateway declares none upstream                              |
| `server-to-client-requests`    | Refused    | Sampling, elicitation, roots and 2026 `input_required` answers fail the operation                                        |
| `mcp-param-headers`            | Translated | Never listed to clients; mirrored to a 2026 upstream by the SDK client inside the call allowance                         |
| `progress`                     | Translated | Relayed to the client's own progress token: increasing, throttled, scrubbed                                              |
| `cancellation`                 | Translated | Aborts the upstream request; an unknown write outcome is reported, never repeated                                        |
| `list-changed`                 | Translated | Upstream notices mark the catalog stale; clients learn of changes over `subscriptions/listen` (2026 era only)            |
| `resource-uris`                | Translated | Wrapped in `agentkit-mcp://` URIs bound to the connection                                                                |
| `pagination`                   | Translated | Gateway cursors over the stored catalog; upstream cursors never reach the client                                         |
| `cache-hints`                  | Dropped    | Upstream hints dropped; every gateway answer is private with `ttlMs: 0`                                                  |
| `trace-context`                | Translated | `traceparent` continued; `tracestate` and `baggage` dropped                                                              |
| `upstream-extensions`          | Dropped    | An upstream's extensions are never stored, relayed or advertised                                                         |

### Upstreams of each era

In-process results, with clients of both eras through the gateway
([`gateway-mixed-era.test.ts`](../packages/core/test/gateway/gateway-mixed-era.test.ts)) and the
upstream client alone ([`upstream-era.test.ts`](../packages/core/test/upstream/upstream-era.test.ts)):

| Upstream             | Negotiated   | 2026-07-28 client   | 2025-11-25 client   | Known limitation                                                                                                                                               |
| -------------------- | ------------ | ------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `legacy-only`        | 2025-11-25   | Verified in process | Verified in process | A stale stored modern era costs one refused discovery, refunded when answered directly; the working era is stored at once                                      |
| `dual-era`           | 2025-11-25   | Verified in process | Verified in process | Spoken to in the legacy era unless its stored revision is 2026-07-28                                                                                           |
| `modern-only`        | 2026-07-28   | Verified in process | Verified in process | Recognized when it refuses `initialize` with a JSON-RPC error (HTTP 400, 404 or 200), named or not; a plain-text 400, 5xx or auth refusal is reported as it is |
| `no-shared-revision` | None         | Refused             | Refused             | None: the error names both version lists                                                                                                                       |
| `deployed-fixture`   | Not recorded | Unverified          | Unverified          | Needs the fixture key (LIVE)                                                                                                                                   |
| `third-party`        | Not recorded | Unverified          | Unverified          | Needs an owner-connected server                                                                                                                                |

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
tool reads its short summary from the same document and, with `full: true`, embeds it as `capabilities`. It is
built once per instance by [`capabilities.ts`](../packages/core/src/capabilities.ts) from
configuration and module state, and its shape is the `CapabilitiesDocument` schema in
[`openapi.yaml`](openapi.yaml). Module tools are not listed by hand: each running module is asked to
register its tools for a caller holding every scope it enforces, and a scope is listed for a tool when
the tool disappears without it.

| Field           | What it states                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server`        | Name, version, build commit when known, deployment environment                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `protocol`      | MCP revisions served (newest first), Streamable HTTP, the endpoint, and that the 2025 era is served statelessly                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `extensions`    | Every extension in the registry: whether it is served natively, its stage, where it is negotiated, the revisions that serve it, when an optional one is served (`io.modelcontextprotocol/tasks` while `MCP_TASKS_ENABLED` is on and the gateway runs; the draft `io.modelcontextprotocol/files` while `MCP_FILE_TRANSFER_ENABLED` is on and artifacts are served; `io.modelcontextprotocol/enterprise-managed-authorization` while `EMA_ENABLED` is on), what a host without it gets, the compatibility tools, how an upstream's support is treated, and `verified: false` for an extension not yet verified end to end with a real client and identity provider (Enterprise-Managed Authorization) |
| `modules`       | Each module, whether it runs here, why not, `servicePrincipals`: whether a service principal (OAuth client credentials) may use it, and `enterprisePrincipals`: whether an Enterprise-Managed Authorization principal may                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `tools`         | Every tool this instance can serve, the module that registers it and the scopes an authenticated caller needs for it; module tools only while their module runs; `enterprisePrincipals: false` on a tool an Enterprise-Managed Authorization principal does not get although its module serves one (the artifact tools)                                                                                                                                                                                                                                                                                                                                                                             |
| `content`       | Whether resources, prompts and completions are served (resources always, for the skills) and the running modules that serve them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `auth`          | `AUTH_MODE`, the resource, the authorization server, the protected resource metadata URL and the advertised scopes; with `EMA_ENABLED`, the EMA issuer among the authorization servers and `enterpriseManaged` (issuer, metadata URL, token endpoint, spec revision, ID-JAG draft, the entitlement source, `verified: false`), else `null`                                                                                                                                                                                                                                                                                                                                                          |
| `upstream`      | While the gateway runs: upstream OAuth, approval of new tools, resources and prompts, the revisions the gateway can negotiate with upstreams (era by era in the order tried, newest first within an era), the result size cap, `exposure` (the exposure modes, the default mode, the hybrid and direct tool limits, and the scopes direct tools need) and `content` (the gateway's own prompts, the scopes gateway and upstream content need, the list page size, the items stored per connection and kind, and the completion value cap); else `null`                                                                                                                                              |
| `artifacts`     | While the gateway runs: whether artifacts are served (`ARTIFACTS_ENABLED` and bound storage), the storage kind, the size, count and byte limits, retention, whether pulls are allowed and whether the draft file transfer extension is on                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `subscriptions` | Whether `subscriptions/listen` delivers `list_changed` (a running module offers a change feed), that per-resource subscriptions are not served, and the poll interval, stream lifetime and per-instance stream cap per owner                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `telemetry`     | Whether OpenTelemetry traces (`OTEL_EXPORTER_OTLP_ENDPOINT` set and `OTEL_TRACES_EXPORTER` not `none`), metrics (`OTEL_METRICS_EXPORTER=otlp`) and logs (`OTEL_LOGS_EXPORTER=otlp`) are exported, never the collector or its headers                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

It describes the deployment, not a host: a capability listed there is served by the gateway, and
whether a host uses it is what the matrix above records. Tests in
[`capabilities.test.ts`](../packages/core/test/capabilities.test.ts) hold the `tools` list equal to
what `tools/list` returns for a caller with every advertised scope, and `content` equal to the
capabilities the MCP server advertises.

## Known limits on the evidence

- **Staging requires sign-in.** Staging runs `AUTH_MODE=required`, so a request without a token
  gets the `401` challenge and a host starts OAuth against the staging authorization server, which
  now issues tokens for the staging audience (a PKCE loopback client signed in and called the
  gateway on 2026-12-08). Claude Desktop completed that sign-in on 2026-12-08 (the desktop app's Code tab reuses that
  connector); the OAuth column stays Unverified for every other host until its run is recorded here.
- **Gateway meta-tools are checked in one host only.** Claude Desktop, signed in with
  `mcp:discover` and `mcp:invoke`, listed and reviewed upstream tools and ran a held call through
  the approval page on staging ([run](https://github.com/bestagentkits/agentkit-mcp/issues/65#issuecomment-7511353545)). Every other host is covered only in-process (UNIT)
  and against the fixture upstream (LIVE).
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
- **Build with AK has one live read check.** The `build_with_ak` tools, prompts, resources,
  scope challenges, token exchange and per-call budgets are covered by UNIT against a fake
  authorization server and a fake Build with AK API
  ([`build-with-ak.test.ts`](../packages/core/test/build-with-ak/build-with-ak.test.ts),
  [`build-with-ak-budget.test.ts`](../packages/core/test/build-with-ak/build-with-ak-budget.test.ts),
  [`token-exchange.test.ts`](../packages/core/test/auth/token-exchange.test.ts)). On 2026-12-14 a
  signed-in SDK client called `build_with_ak_list_listings` with `limit: 1` on staging at
  `0c7fa0d` and received the listings array and numeric pagination fields. See the
  [Build with AK compatibility matrix](build-with-ak-compatibility.md) for the remaining
  two-account, write, prompt and resource checks.
- **Account and Contributor are verified in-process only.** The `account_*` and `contributor_*`
  tools, scope gating and challenges, token exchange per scope, tenant isolation, error mapping,
  two-call confirmation, idempotency keys and handoff links are covered by UNIT against a fake
  authorization server and a fake Account and Contributor API modelled on its OpenAPI contract
  (scopes, money gating, idempotency and confirmation per grant and operation; no business logic)
  ([`account-contributor.test.ts`](../packages/core/test/first-party-api/account-contributor.test.ts)).
  No deployment enables the modules yet, and no host has called them against the real APIs.
- **Background calls are verified in-process only.** A call held for ten minutes, collected by another
  connection after the first one closed, its progress, cancellation, interruption and deadline are covered
  by UNIT ([`gateway-background-calls.test.ts`](../packages/core/test/gateway/gateway-background-calls.test.ts)),
  and the Durable Object by UNIT with a fake object state
  ([`durable-calls.test.ts`](../apps/worker/test/durable-calls.test.ts)). No deployed object has run a long
  call yet.
- **MCP Tasks are verified in-process only.** Off by default and on in staging: with
  `MCP_TASKS_ENABLED=true` the gateway advertises `io.modelcontextprotocol/tasks` (2026-07-28) and serves
  `mcp_refresh_catalog`, and a tool call that takes long, as a task with `tasks/get`, `tasks/update` and `tasks/cancel`. Task
  creation, polling, cancellation, the `-32021` refusal of undeclaring clients, handle binding,
  expiry and restart recovery are covered by UNIT with raw 2026-era requests
  ([`mcp-tasks-gateway.test.ts`](../packages/core/test/tasks/mcp-tasks-gateway.test.ts)), since the
  pinned SDK client refuses `resultType: "task"`. No host has created or polled a task through a
  deployment; the tool and tasks need a signed-in caller holding `mcp:discover`. The 2025-11-25 experimental tasks, `notifications/tasks` and federated upstream tasks
  are not served ([ADR 0014](adr/0014-durable-jobs-and-mcp-tasks.md#not-supported)).
- **Enterprise-Managed Authorization is verified in-process only.** Off by default and on in no
  deployment: with `EMA_ENABLED=true` the gateway serves EMA authorization server metadata and
  `POST /api/v1/ema/token` for the `io.modelcontextprotocol/enterprise-managed-authorization`
  extension (2026-07-28, ID-JAG draft 06). ID-JAG validation (multi-tenant routing, the algorithm
  allowlist, future `iat` and `nbf`, the long and mixed-case `typ`), client authentication before any
  issuer lookup, issuer confusion, cross-organization and replay refusals (also across removing and
  re-adding an issuer), linking with preview, consent and re-consent, policy narrowing, revocation
  (including changes racing an issuance and client removal), organization disable, the refusal of
  artifacts, job binding across token refreshes, the default entitlement (the organization
  registry) and a hook replacing it, and coexistence with service principals are covered by UNIT
  against a fake IdP with keys generated in the tests
  ([`gateway-ema.test.ts`](../packages/core/test/gateway/gateway-ema.test.ts)). No real IdP or
  enterprise client has run the flow; both adapters use the default entitlement with nothing extra
  configured (UNIT, [`worker-ema.test.ts`](../apps/worker/test/worker-ema.test.ts),
  [`server.test.ts`](../apps/node/test/server.test.ts)), and the registry says `verified: false`
  ([ADR 0018](adr/0018-enterprise-managed-authorization.md#verification-status)).
- **Artifacts and the draft MCP File Transfer extension are verified in-process only.** Off by
  default and on in staging (an R2 bucket is bound; no transfer hosts are set, so pulls are
  refused). Uploads, finalize, downloads, quarantine, pulls with the SSRF guard, quotas, GC and
  cross-tenant refusals are covered by UNIT on both storage adapters, an in-memory R2 fake and a
  temporary directory
  ([`artifact-gateway.test.ts`](../packages/core/test/artifacts/artifact-gateway.test.ts),
  [`artifact-storage.test.ts`](../packages/core/test/artifacts/artifact-storage.test.ts)); the MCP
  tools and the draft extension (`upload_required`, `requestState`, `-32021`, download targets) by
  UNIT with the SDK client and raw 2026-era requests
  ([`artifact-mcp.test.ts`](../packages/core/test/artifacts/artifact-mcp.test.ts)). No signed-in
  upload and download has run against the staging bucket yet, and no transfer host or host
  implementing the draft has been exercised ([ADR 0017](adr/0017-artifact-gateway.md#unverified)).
- **Change notifications are verified in-process and over local HTTP only.** The listen
  acknowledgement is checked on both adapters (CONF). Notifications after a change, per-owner
  isolation, graceful completion and the stream cap are checked in-process (UNIT,
  [`gateway-listen.test.ts`](../packages/core/test/gateway/gateway-listen.test.ts)). No host has
  held a listen stream open against a deployment, and how long Workers keeps one open in production
  is unmeasured.
- **MCP Events are not native.** The `io.modelcontextprotocol/events` extension (SEP-3415) is not
  advertised: the extension registry lists it as not served in either era, so the capability
  document shows it with `enabled: false` and it never appears in `server/discover` or `initialize`,
  whatever `MCP_EVENTS_ENABLED` says. No host has subscribed to it through the gateway; see the
  [evidence](phase-0-evidence.md#mcp-events-extension). The gateway's own webhook delivery
  (`MCP_EVENTS_ENABLED`, off by default) follows the extension's webhook wire format and is verified
  in-process only (signatures against the Standard Webhooks test vector, verification, SSRF and
  redirect refusal, immediate delivery after the commit with one retry 3 seconds later and no second send by the
  cron, retry,
  dead letters, dedupe, access rechecks, tenant isolation and the `approval.required`,
  `mcp.tool.schema_changed` and `mcp.server.disconnected` producers in
  [`events-webhooks.test.ts`](../packages/core/test/events/events-webhooks.test.ts), and the
  whole scheduled run's Workers Free budget with events on in
  [`scheduled-refresh-budget.test.ts`](../packages/core/test/gateway/scheduled-refresh-budget.test.ts)). Staging
  enables it (`MCP_EVENTS_ENABLED`); no real receiver has been tested ([ADR 0015](adr/0015-mcp-events-webhook-gateway.md)).
- **Native skills on a real host.** No native-capable host has listed or activated a skill from the
  gateway. Delivering a skill file is not proof that the host activates it.
- **Node adapter without a host result.** The Node adapter (`apps/node`, Docker image) exists and
  the conformance suite runs against it in process over real HTTP, next to the Workers adapter. No
  host result has been recorded against a Node deployment yet.

- **Mixed-era upstreams are verified in-process only.** The legacy-only, dual-era and modern-only
  upstreams are synthetic, built on the pinned SDK. No third-party upstream of either era has been
  connected through a deployment.

## Adding a host result

The host rows of the [JSON matrix](conformance/compatibility-matrix.json) carry the connect steps
for each host and `hostProcedure` the checks to record.

1. Record the host name and exact version, the gateway endpoint and commit (`/healthz` reports it),
   the auth mode, and the steps.
2. For each column, record pass, fail or not supported, with the observed error code.
3. Put the run in the [Phase 0 evidence report](phase-0-evidence.md) (or its successor record) and
   change the cell here and in the JSON matrix (status `verified`, with the run in `runs`), citing
   that run. Do not mark a cell Verified from documentation or vendor claims.
