# ADR 0016: Extension registry, protocol era bridge and compatibility matrix

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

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
2. **The registry is the only source of `capabilities.extensions`.** `attachExtensions` attaches the
   adapters native for the request's era, then reads the server's advertised extensions and fails
   server construction if any is not declared native for that era. An adapter that overclaims, or an
   SDK upgrade that adds an extension on its own, cannot reach a client. Extensions the gateway does
   not implement (Tasks, Apps, Events, enterprise-managed authorization) are listed as not served;
   client credentials is listed as accepted at the authorization layer and never appears in MCP
   capabilities. A new adapter is a registry entry and its tests; core identity and lifecycle code
   does not change.
3. **The capability document derives from the registry.** This is an additive change to the public
   `CapabilitiesDocument`. Every registry entry is listed. Existing fields keep their meaning:
   `enabled` is true only for an extension served natively in some revision. The new fields are
   `stage`, `negotiation`, `protocolVersions`, `degradesTo` and `upstream`.
   `upstream.protocolVersions` states the revisions spoken to upstreams in the order tried. Tool
   names, capability names and existing field values are unchanged.
4. **Each upstream is spoken to in its own era, legacy first.**
   - With no stored era, the upstream client opens with the legacy handshake. Every upstream that
     answered before keeps its request count and the per-call request allowance.
   - If the handshake is refused with `-32022` naming the pinned modern revision, the same operation
     retries once with the pinned modern era.
   - A connection whose stored `negotiatedVersion` (written by test and refresh) is modern opens in
     the modern era: `server/discover` plus the operation. If that discovery fails as an era
     mismatch, it falls back once to legacy.
   - At most one fallback happens per operation, inside the same deadline and request allowance.
     Authentication, transport and timeout failures are never treated as era mismatches.
   - The refusal body is read from a bounded copy (16 KiB), and only short revision tokens are kept.
     An upstream that shares no revision fails with `protocol_error` naming what it offered and
     what the gateway speaks.
   - Dual-era upstreams therefore stay on the legacy era; moving them to the cheaper modern era is a
     separate decision, because it changes request counts that the Workers budgets were sized
     against.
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
- **List only served extensions in the capability document.** This hides the deliberate "not
  served" decisions from diagnostics and from the matrix test, which needs one list.
- **A hand-written matrix without a test.** The previous Markdown matrix could not catch drift
  between what the code advertises and what the documentation says.

## Consequences

- A modern-only upstream can now be connected and called from clients of both eras. With its era
  stored, a call costs two requests, or four when the tool needs `Mcp-Param-*` headers.
- A stored modern era that has gone stale costs one failed discovery. A tool call then needs five
  requests and fails closed with `budget_exceeded` until the next refresh stores the legacy revision.
- A modern-only upstream that refuses `initialize` without naming its revisions is not recognized
  and fails as before.
- Clients no longer see an upstream's reserved `_meta`. A host that relied on an upstream's
  `serverInfo` in a gateway result loses it, by design.
- The 2025-era SDK path answers malformed extension metadata with `-32603` instead of `-32602`. That
  is SDK behavior, recorded in the matrix.
- Not done here: real-host evidence, a client-side diagnostic command in the CLI, and
  gateway-owned Apps, Tasks or Events adapters. Each adapter would be a new registry entry with its
  own tests.
