# ADR 0016: Extension registry, protocol era bridge and compatibility matrix

Status: accepted (2026-12-04)

## Context

The gateway sits between independent hosts and independent upstream MCP servers, and the two sides
need not speak the same protocol era:

- **Two eras.** The 2026-07-28 revision is "modern": every request carries its revision, client
  identity and client capabilities in `_meta`, and capabilities come from `server/discover`.
  2025-11-25 and earlier are "legacy": an `initialize` handshake. A dual-era server may serve both
  on one endpoint. A legacy client cannot reach a modern-only server, and a server that supports only
  modern revisions should name them in any error it returns to `initialize` (`-32022`
  `UnsupportedProtocolVersion` with `data.supported`).
- **Extensions.** Extensions are negotiated in `capabilities.extensions`, keyed by a prefixed
  identifier. Before 2026-07-28 the field is not in the published schema but SDKs carry it through
  `initialize`. The supporting side must fall back to core behavior or reject the request when the
  other side lacks an extension, and must not rely on a client capability the client did not declare.
  Official extensions have their own stage (experimental, beta, stable); the authorization
  extensions (client credentials, enterprise-managed authorization) are negotiated in OAuth metadata,
  not in MCP capabilities.
- **Before this decision** Skills over MCP was attached directly in the per-request server, the
  capability document listed it by hand, the served revisions were a literal in the diagnostics
  tools, and the upstream client always opened with the legacy handshake. A modern-only upstream
  could not be connected, and an upstream's protocol-reserved result `_meta` (such as its
  `io.modelcontextprotocol/serverInfo`) reached the client as part of the gateway's answer.

The spec facts were re-read at modelcontextprotocol.io on 2026-12-04 (versioning and compatibility,
`_meta` naming, the extensions overview, Tasks, Events and Enterprise-Managed Authorization). The
pinned SDK (2.4.0) facts were observed in-process: its client supports a pinned modern era
(`versionNegotiation: { mode: { pin } }`), reports a failed pinned discovery as
`EraNegotiationFailed`, can turn off automatic fulfilment of `input_required`, and re-lists and
retries a 2026 call refused with `-32020` for a missing `Mcp-Param-*` header.

## Decision

1. **One registry per concern, in `packages/core/src/protocol/`.**
   - `eras.ts` declares each era with its revisions. The served revisions in the capability
     document, `server_info`, and the upstream era order derive from it.
   - `extensions.ts` declares every extension the gateway knows. Each entry records its stage, the
     settings revision it implements, where it is negotiated, per era and direction what the gateway
     does (`native` or `unsupported` towards clients; `pass-through`, `translated` or
     `not-forwarded` towards upstreams), and the fallback a host without it gets (compatibility
     tools, core behavior, or nothing). An entry served natively carries the adapter that wires it
     into the SDK server.
   - `bridge.ts` declares how each protocol element crosses from an upstream of one era to a client
     of another, each rule naming the tests that hold it.
2. **The registry is the only source of `capabilities.extensions`.**
   - `attachExtensions` attaches the adapters native for the request's era, then reads the server's
     advertised extensions and fails server construction if any is not declared native for that era.
     The check runs again once every module has registered. An adapter that overclaims, a module
     that advertises on its own, or an SDK upgrade that adds an extension cannot reach a client.
   - An entry may require a runtime feature, and it is served only where that feature is on. Tasks
     ([ADR 0014](0014-durable-jobs-and-mcp-tasks.md)) is native on 2026-07-28 while
     `MCP_TASKS_ENABLED` is on and the gateway module runs with its database. The gateway module
     supplies its job access to the adapter for each request. The extension is not defined before
     2026-07-28, so the 2025-11-25 era never advertises it. While it is on, that era's `tasks/get`,
     `tasks/update` and `tasks/cancel` answer `-32021` (missing client capability) with the
     extension named in `requiredCapabilities`, through the entry's `refuse` wiring. The refusal
     checks only the task handle, so `tasks/update` is refused the same way although the 2025 era
     does not carry its `inputResponses` through. The draft Files extension is another optional
     example: native on 2026-07-28 while the gateway serves artifacts with `MCP_FILE_TRANSFER_ENABLED`
     on ([ADR 0017](0017-artifact-gateway.md)).
   - Extensions the gateway does not implement (Apps, Events) are listed as not served. Client
     credentials is listed as accepted at the authorization layer and never appears in MCP
     capabilities. Enterprise-managed authorization was listed as not served here; it is now an
     optional authorization extension served while `EMA_ENABLED` is on, marked `verified: false`,
     and likewise never in MCP capabilities
     ([ADR 0018](0018-enterprise-managed-authorization.md)).
   - A new adapter is a registry entry and its tests; core identity and lifecycle code does not
     change.
3. **The capability document derives from the registry.** This is an additive change to the public
   `CapabilitiesDocument`. Every registry entry is listed. Existing fields keep their meaning:
   `enabled` is true only for an extension served natively in some revision on this instance. The
   new fields are `stage`, `negotiation`, `protocolVersions`, `degradesTo`, `upstream`, and
   `condition` for an optional extension.
   `upstream.protocolVersions` states the revisions the upstream client can negotiate: era by era
   in the order tried, newest first within an era, so the pinned modern revision and every legacy
   revision the SDK client accepts in an `initialize` answer. Tool
   names, capability names and existing field values are unchanged.
4. **Each upstream is spoken to in its own era, legacy first.**
   - With no stored era, the upstream client opens with the legacy handshake. Every upstream that
     answered before keeps its request count and the per-call request allowance.
   - If the handshake is refused in a way that plausibly means an era mismatch, the same operation
     retries once with the pinned modern era. That is `-32022` naming the pinned modern revision,
     or a JSON-RPC error that names no revision, in an HTTP 400, 404 or 200 answer.
   - A connection whose stored `negotiatedVersion` is modern opens in the modern era:
     `server/discover` plus the operation. If that discovery is refused the same way, or the SDK
     reports it as an era mismatch, the operation falls back once to legacy.
   - At most one fallback happens per operation, inside the same deadline. Authentication refusals
     (401, 403), server errors (5xx), a refusal without a JSON-RPC error body, transport failures and
     timeouts are never treated as era mismatches. When both eras are refused, the first refusal is
     reported.
   - The refusal body is read from a bounded copy: at most 16 KiB is copied, a chunk crossing the
     limit is cut and the copy cancelled, and only short revision tokens are kept. An upstream that
     opened no session and whose refusals name no revision the upstream client can negotiate fails
     with `protocol_error` naming what it offered and what the gateway can negotiate. A failure
     after a session opened, in either era, is classified as it is (timeout, authentication,
     outcome unknown), never as a version mismatch.
   - **A stale stored era never refuses a call that would otherwise fit the call allowance.**
     - When the refused request was the attempt's only request and the upstream answered it
       directly, without a redirect, a tool call, resource read, prompt or completion raises its
       request allowance by one. That request costs 3 fetches with its DNS lookups, so the worst
       case stays at 45 of the 50 external subrequests Workers Free allows one invocation.
     - A session opened in the legacy era after a refusal answers its own standalone stream GET
       locally with 405 instead of sending it. That call sees no `list_changed` notice from the
       upstream.
     - The operation stores the revision that worked on the connection at once, the way a refresh
       would, so only the first operation after the upstream changed pays the refused request.
     - A scheduled refresh gets no refund, because its fetch count is sized with no headroom.
       Without the standalone stream its fallback fits the allowance it already has.
   - **Dual-era upstreams stay on the legacy era.** The Workers request allowances and subrequest
     counts (one call, one scheduled refresh) were sized against the legacy handshake. Moving these
     upstreams to the modern era would change every request count those budgets document, and
     probing modern first would add a request to every legacy upstream. Revisit this when either
     happens: the 2025-11-25 era is deprecated by the specification or by the pinned SDK, or the
     budgets are re-derived for a modern-first order and measured with a deployed fixture. A dual-era
     upstream whose stored revision is modern, after a fallback or a refresh, is already spoken to in
     the modern era.
5. **The bridge rebuilds rather than relays.**
   - Upstream tool definitions are rebuilt as before. Their `execution`, `icons` and `_meta` never
     reach a client, so an upstream's Apps or Tasks hints are not relayed.
   - Tool results drop the protocol-reserved `_meta` keys of the upstream hop: a prefix whose second
     label is `modelcontextprotocol` or `mcp`, plus `progressToken`, `traceparent`, `tracestate` and
     `baggage`. Other `_meta` keys pass through as before.
   - The client's own `_meta` and capabilities are never forwarded.
   - The gateway declares empty client capabilities upstream and turns off `input_required`
     fulfilment. Sampling, elicitation, roots and multi-round-trip input from an upstream fail the
     operation instead of reaching the client.
   - An upstream's `capabilities.extensions` are neither stored nor advertised. Upstream skills stay
     distinct from the gateway's own catalog ([ADR 0012](0012-skillx-packages-beside-built-in-skills.md)).
6. **A machine-readable compatibility matrix checked against the registry.**
   - `docs/conformance/compatibility-matrix.json` holds a generated `registry` section (eras,
     extensions, bridge rules with evidence) and hand-maintained rows for upstreams of each era and
     for hosts.
   - `compatibility-matrix.test.ts` fails when the registry section drifts from the source, a status
     is undefined, an evidence path does not exist, a cell claims `verified` without a recorded run,
     an unverified row has no steps for the owner, or `docs/support-matrix.md` omits an extension,
     rule, upstream or host the JSON names.
   - Real hosts (Claude Code, Claude Desktop, VS Code, ChatGPT, Codex CLI, Cursor) stay
     `not verified here`, with exact connect steps and a shared recording procedure. Vendor claims
     never change a cell.

## Rejected alternatives

- **Forward upstream extensions and capabilities.** This would advertise what the gateway does not
  govern, such as Apps resources, tasks or skills outside policy, approval and audit. It would also
  turn the gateway into a relay whose behavior depends on each upstream.
- **Always speak the modern era upstream (SDK `auto` mode).** `auto` probes modern first, which adds
  a request to every operation against a legacy upstream. That breaks the per-call allowance on
  Workers Free.
- **Raise the call allowance to five requests.** Five full requests, each following up to 2
  redirects, need 45 fetches, and the OAuth renewal and revocation add 6 more. That is past the 50
  external subrequests Workers Free allows. Refunding only a direct refusal keeps the bound.
- **List only served extensions in the capability document.** This hides the deliberate "not
  served" decisions from diagnostics and from the matrix test, which needs one list.
- **A hand-written matrix without a test.** The previous Markdown matrix could not catch drift
  between what the code advertises and what the documentation says.

## Consequences

- A modern-only upstream can now be connected and called from clients of both eras. With its era
  stored, a call costs two requests, or four when the tool needs `Mcp-Param-*` headers.
- A stale stored era costs the first operation after the change one refused request. A direct
  refusal is refunded, and the working era is stored at once. A tool needing `Mcp-Param-*` headers
  behind a stale legacy era takes five requests within the refunded allowance.
- A refused request that came through a redirect is not refunded. Such an operation fails closed
  with `budget_exceeded` if it needs every request of the allowance. Once its fallback session
  opened, it has still stored the working era, so the next call fits.
- A modern-only upstream whose refusal of `initialize` carries no JSON-RPC error body (a plain-text
  400, for example) is not recognized and fails as before.
- Clients no longer see an upstream's reserved `_meta`. A host that relied on an upstream's
  `serverInfo` in a gateway result loses it, by design.
- The 2025-era SDK path answers malformed extension metadata with `-32603` instead of `-32602`. That
  is SDK behavior, recorded in the matrix.
- With Tasks on, the capability document lists the extension as enabled for 2026-07-28 and states
  its condition. With Tasks off, it lists the extension as not served instead of leaving it out.
- Not done here: real-host evidence, a client-side diagnostic command in the CLI, and
  gateway-owned Apps or Events adapters. Each adapter would be a new registry entry with its own
  tests.
