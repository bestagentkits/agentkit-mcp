# ADR 0013: Protocol hardening, change notifications, caching and telemetry

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

The MCP revision this gateway serves, 2026-07-28, adds several things on top of the stateless
transport ([ADR 0001](0001-portable-stateless-gateway.md)):

- **Routing headers.** `Mcp-Method` and `Mcp-Name` (SEP-2243) mirror the body for proxies. A server
  that processes the body must reject a header that disagrees with it (`-32020 HeaderMismatch`).
  `x-mcp-header` tool annotations ask clients to mirror arguments into `Mcp-Param-*` headers.
- **Change notifications.** `subscriptions/listen` replaces the standalone `GET` stream and
  `resources/subscribe` as the way to receive `list_changed`. The server acknowledges only the subset
  of the filter it honours.
- **Caching.** Discovery, the lists and `resources/read` must say how long and how widely a client
  may cache them (`ttlMs`, `cacheScope`, SEP-2549). A private cache must not be shared across
  authorization contexts.
- **Trace context.** Trace context may travel in `_meta` (`traceparent`, `tracestate`, `baggage`,
  SEP-414).

The pinned SDK (2.4.0) validates the routing headers only on the 2026 era. Its listen router uses
one process-wide event bus that knows nothing about principals. Its cache defaults (`ttlMs` 0,
`private`) are implicit. The gateway serves every user from one deployment, under a Workers Free
budget of 50 storage queries and 50 outbound fetches per invocation. The spec and SDK facts are
recorded in the [evidence report](../phase-0-evidence.md#protocol-hardening-evidence-2026-12-04).

## Decision

1. **Headers are checked against the body and never trusted.** The SDK validates 2026-era requests.
   On the 2025 era, the gateway applies the same check itself before dispatch, after
   authentication, on a single read of the body capped at the SDK's 4 MiB limit. This covers the
   method, the name with its Base64 sentinel, and a batch, which cannot match one header. Errors
   name the header only, never a body value. Authorization comes from the bearer token alone.
2. **`x-mcp-header` is not offered.** Upstream sessions use the 2025 handshake (the SDK client
   default, four requests inside the per-call budget), so the gateway cannot mirror headers to an
   upstream. Listed schemas omit the annotation rather than invite headers the gateway would not
   forward. A property that merely has that name is kept.
3. **`list_changed` over `subscriptions/listen`, from per-owner change counters.**
   - SQLite triggers bump an owner's `tools`, `prompts` or `resources` counter
     (`catalog_revisions`, migration `0011_catalog_revisions`) on every write that can change that
     owner's lists: catalog rows, content rows, policies, profiles, and a connection's name,
     enablement or approval settings.
   - Each listen request gets its own SDK handler, whose bus polls only the caller's counters, so a
     notification never crosses owners.
   - A stream reads a baseline, then one counter row every 30 seconds. It completes gracefully
     (`resultType: "complete"`) after at most 40 polls, at token expiry or on a storage error, and
     the client re-listens.
   - The whole listen invocation stays within 50 storage queries, including a cold instance's
     schema migration in the same invocation: the poll cap is what remains after the migration
     statements (each statement of a batch counted), the admission query and the baseline read. A
     request whose migration left no room for those two is refused with `retryAfter: 1`, and the
     client re-listens on the now warm instance.
   - Opening a stream is charged to the owner's `listen` rate limit in the database (30 an hour by
     default, one query), so an owner's streams stay bounded across runtime instances, to about 10
     open at once. On top of that an owner holds at most 4 streams per runtime instance; that cap is
     per instance, not global. Both count every service client of one service owner together, as
     its other limits do ([ADR 0011](0011-service-principals-and-machine-identity.md)).
   - A stream ends no later than its token's expiry. Every 10 polls (about 5 minutes) it re-verifies
     the token (signature against the current issuer keys, expiry, owner pin) and that it still gets
     a change feed, at no storage cost. Verification is offline, so a grant or client revoked at
     the authorization server keeps receiving data-free change signals until that re-check fails or
     the token expires.
   - A service principal's counters are its own client tenant's, never its service owner's or a
     person's, and a module that does not serve service principals contributes no feed to one.
   - Only callers holding `mcp:discover` get a feed. `listChanged` is advertised only on the 2026
     era and only to them. Anonymous and skills-only callers, and every 2025-era session, keep
     `false`.
   - Per-resource subscriptions are never advertised, so the SDK leaves them out of the honoured
     subset.
   - The counters carry no data, so a spurious notification costs one re-list.
4. **No response cache, and every cacheable result is private with no lifetime.**
   - The gateway keeps no server-side response cache: every request is re-authorized against
     current grants, policies, profiles and catalog state. A revocation or a catalog change
     therefore takes effect on the next request.
   - Explicit cache hints of `ttlMs: 0` and `cacheScope: private` cover all six cacheable methods,
     instead of relying on the SDK defaults.
   - Federated reads rebuild their result from its contents, so an upstream's own cache claim never
     passes through.
   - Approvals stay bound to the tool fingerprint ([ADR 0004](0004-meta-tool-exposure-and-governed-invocation.md)),
     so a catalog digest change already invalidates them.
5. **Trace context at the edges, baggage nowhere.**
   - A valid version-00 `traceparent` (request `_meta` first, else the HTTP header) parents the
     root span. Its sampled flag never decides export: the existing rule does (authenticated,
     error, or sampled).
   - Upstream requests carry a `traceparent` naming the upstream span. They never carry the
     caller's `tracestate` or `baggage`, which are neither recorded nor forwarded, so caller-chosen
     data never reaches the collector or a third-party upstream.
   - The trace id travels too: a continued caller trace id reaches every upstream the request
     touches, so those upstreams can link that caller's calls within one trace. That linkability is
     the caller's choice (it sent the trace id); different callers never share one.
   - New spans cover the token check, each invoke policy decision and each listen poll, all
     labelled with fixed codes. No span or metric carries a subject, client id, service owner or
     client secret, whatever the principal kind.
6. **Metrics are opt-in and derived from the same spans.** `OTEL_METRICS_EXPORTER=otlp` (default
   `none`) posts delta histograms `mcp.server.operation.duration` and
   `mcp.client.operation.duration` to `/v1/metrics` with each exported trace. They are labelled by
   method, protocol version, upstream operation, outcome and error type only, never by tool names,
   which are unbounded per owner. A runtime without a long-lived process (Workers) cannot aggregate
   in memory, so each data point counts one operation, and the resource carries a random
   per-instance `service.instance.id` so concurrent instances' delta points are not taken for one
   writer's overlapping intervals. Within one instance, concurrent operations still send points
   whose intervals overlap, which a collector that requires strictly sequential deltas per series
   may reject. Metrics cover only operations whose trace is exported (every
   authenticated request and error, a sample of anonymous traffic), so they lean towards
   authenticated traffic. Deployments that need unbiased or collector-side aggregation can leave
   metrics off and derive them from the spans; the recommended setup for production collectors is
   the OpenTelemetry Collector's `spanmetrics` connector, which aggregates in the collector and
   has neither limitation.
7. **Unknown write outcomes are surfaced, never retried.**
   - A `tools/call` that fails after its request left the gateway is answered with
     `outcome: "unknown"`. This covers a transport failure, a timeout, a cancellation, an
     oversized or malformed answer, and a later request the call's allowance refuses after the
     upstream answered the call (a resumed response stream). A call the allowance refuses while
     the upstream is still redirecting it never reached a handler, so its outcome is known: nothing
     ran, and the error says the refused request was not sent.
   - Such an answer is `retryable` only for a `read` tool. For any other tool, the caller is told
     to check the effect first.
   - The gateway still repeats no tool call itself. Single-use approvals mean a repeated write needs
     a new human decision.
   - Failures stay isolated per connection: one unreachable upstream leaves the others serving.

## Consequences

- Hosts on the 2026 era learn of catalog and governance changes within about 30 seconds, with no
  session state. A listen stream costs at most 42 storage queries over 20 minutes on a warm
  instance, and polls less on a cold one.
- Triggers add row writes to catalog refreshes that change rows. An unchanged upsert fires nothing.
  The counters table holds one small row per owner.
- On Node, an open listen stream holds shutdown until the grace period closes its socket. The client
  sees a disconnect and re-listens.
- Clients that cache by the hints never reuse a gateway answer. Repeat traffic costs a request each
  time, which the per-request query budgets already account for.
- The OTLP exporter grows a metrics encoder but still has no SDK dependency. Turning metrics on
  doubles the export requests of an exported trace.
- Not done: per-resource `notifications/resources/updated`, mirroring `Mcp-Param-*` headers to
  2026-era upstreams, and pushing `list_changed` to 2025-era hosts. Each would need either session
  state or an upstream era the per-call budget does not allow today.

## Addendum: step spans, retry links and local outcomes

Added with the Trace Explorer ([ADR 0019 addendum](0019-hybrid-observability-diagnostics.md#addendum-trace-explorer)).
The tracer is extended, not replaced; the OTLP export rule (which traces are exported), the
`traceparent` rules in 5 and the metric labels in 6 are unchanged. What an exported trace contains
does change, additively: a collector now also receives the step and attempt spans below, their
`gateway.*` attributes and span links.

- **Step spans.** Internal spans now cover the catalog lookup, each approval step (`approval wait`,
  which counts as waiting time, `approval consume`, `approval request`), an OAuth refresh-token
  renewal (`oauth renew`) and a delegated token exchange (`token exchange`, labelled
  `gateway.cache.result` `hit`, `shared` or `miss`). Each carries a fixed `gateway.step.outcome`
  code; a thrown step records the error class only, never its message
  ([`instrument.ts`](../../packages/core/src/telemetry/instrument.ts) `traceStep`).
- **Upstream attempts.** Every HTTP request of an upstream operation is an `upstream request`
  client span under the operation span, labelled with the HTTP method, its 1-based attempt number
  and the JSON-RPC method (read from the first 512 characters of the body, plain method shapes only).
  A repeat of an earlier attempt's method is linked to it (a span link, at most 4 per span) and
  marked `gateway.upstream.retry`. Attempt spans carry no `mcp.method.name`, so they add no metric
  data points. Outgoing `traceparent` still names the operation span.
- **Outcomes stay local.** The tracer keeps a request outcome code (`success`, `tool_error`,
  `jsonrpc_error`, `policy_denied`, `approval_required`, `refused`, `rate_limited`, `error`,
  `outcome_unknown`) and the server-issued invocation and connection ids the request touched, for
  the local recorder only. None of them is put on a span, so they never reach a collector and the
  exported body still never carries a raw connection id. A tool call sets its own outcome; otherwise a buffered
  JSON answer of at most 64 KiB is read from a copy to tell a JSON-RPC error from a tool error, and
  a 4xx or 5xx sets `refused` or `error`.
- **Collector volume.** The per-trace span cap stays at 64, so a request with many upstream
  requests (a paginated catalog refresh makes one attempt span per page) reaches it sooner; spans
  past the cap are dropped and counted in `gateway.telemetry.dropped_spans` on the root span, as
  before. Metric data points are unchanged, because attempt and step spans carry no
  `mcp.method.name`.
- **The tracer runs for local storage too.** With `OBSERVABILITY_ENABLED=true` and a database, a
  tracer exists even without an OTLP endpoint, so upstream requests then carry a `traceparent`
  (with a fresh random trace id unless the caller sent one) where they carried none before. The
  linkability this gives an upstream is the same as in 5.
