# ADR 0046: API Vault observability: call chains, latency and error views, and threshold alerts

Status: accepted for #175 on 2026-12-17 by the owner-directed run that implemented it. Everything
here is served only with `OBSERVABILITY_ENABLED` and `API_VAULT_ENABLED` together; correlation ids
on history and audit rows are written whenever `API_VAULT_ENABLED` is on. The owner may revise any
decision below before an operator turns it on.

## Context

Issue #175 (epic #158, "API over MCP") asks operators and owners to see what API Vault calls do:
which call of a batch, a Code Mode run, a function, a workflow or a replay failed, how slow each
collection, operation, environment and route is, when the error rate or the tail latency crosses a
line, and which recent calls a breaking upstream change broke. It builds on hybrid observability
([ADR 0019](0019-hybrid-observability-diagnostics.md): local traces, OTLP export, the Attention
Inbox), on REST call history ([ADR 0036](0036-api-vault-policy-and-history.md)), on workspace
sharing ([ADR 0039](0039-api-vault-sharing-and-limits.md)) and on connection monitoring
([ADR 0031](0031-connection-monitoring-impact.md)).

Calls of a collection carry credentials of many shapes (bearer keys, OAuth client secrets and the
tokens they yield, login passwords and sessions, cookies, HMAC keys and signatures, a device's own
AK Vault secret, a member's own credential), argument values, and tenant ids. None of them may reach
a trace, an exported span, metric or log, or a view.

## Decision

1. **One trace per call chain, one span per call.** A chain is the unit an agent started: a batch
   (`api_call_batch`), a Code Mode run, a function call, a workflow run or a history replay
   ([`call-chain.ts`](../../packages/core/src/modules/gateway/call-chain.ts)). Opening one starts an
   internal span under the request span, or under the enclosing chain's span when one chain runs
   inside another (a workflow run inside a function call keeps the function's trace), and every governed call inside it (`invokeTool`) gets a
   `tool call` span under the chain span. A call outside any chain is the request span itself. With
   telemetry off the gateway still issues the trace and span ids itself, so correlation never
   depends on sampling or export.
2. **Ids on the rows, not only in traces.** Migration `0056_api_vault_observability` adds
   `span_id`, `parent_span_id`, `chain_kind`, `chain_id` and `route` (`cloud` or `device`) to
   `api_call_history`, next to its existing `trace_id`, with indexes for the caller's calls by time
   and by trace and for a chain. Each call's audit record carries the same `traceId` and, inside a
   chain, `callSpanId`, `parentSpanId`, `chainKind` and `chainId`. A batch answers its
   `batch.{id,traceId}`, a Code Mode run record and a function call record their `traceId`, and a
   replay's chain span links to the recorded call's trace and span.
3. **Adapter sends are spans of the call, by role only.** A REST call's upstream span has one
   attempt span per HTTP request with `gateway.apivault.request` = `send`, `page` (a later page of a
   paginated read) or `auth` (a token endpoint or login request of the protocol adapters,
   [ADR 0044](0044-api-vault-protocols.md)). A REST body is never read for telemetry: the MCP
   `rpc_method` sniffing does not apply to REST, because an argument may look like a JSON-RPC method.
   `gateway.upstream.retry` marks only a repeat within one page or token exchange (a request sent
   again after a refused session), never the next page of a paginated read.
   Spans carry no URL, path, query, header, argument or response value; the connection is the
   `gateway.connection.hash` pseudonym (a truncated SHA-256 of its id, as for MCP connections), and the route is the `gateway.execution.runtime` label, which
   is also a metric attribute.
4. **Percentiles come from history, not traces.** Local traces are sampled (failures and slow
   requests kept, the rest by chance), so a percentile over them would be biased. The latency view
   (`GET /api/v1/observability/api-vault/latency`, tool `observability_get_api_latency`,
   [`api-vault-query.ts`](../../packages/core/src/observability/api-vault-query.ts)) reads the
   complete call history of a window (at most 7 days, default 24 hours) and groups it by operation,
   collection, environment or route, with P50, P95 and P99 by nearest rank, outcomes, error rate and
   the top error codes. A percentile is reported only over enough timed calls (P50 one, P95 twenty,
   P99 a hundred), otherwise `null`. It reads at most 20,000 rows in all (`partial` past that): the
   calls of the caller's own collections first, and their calls of collections shared with them in
   what that leaves, in five queries, pinned by a test. Only calls that reached the history count: a
   response-cache hit ([ADR 0032](0032-gateway-response-cache.md)) answers
   before the history write, so cached answers never enter these views, the chain view or the alerts.
5. **The chain view joins history to the stored trace.** `GET /api/v1/observability/api-vault/chains/{traceId}`
   (tool `observability_get_api_chain`) answers every call recorded under the trace id: collection,
   operation, environment, route, outcome, status, error code, duration, span and parent span, and
   the chain they ran in, with a summary, plus whether a local trace is stored and its path. Six
   queries, pinned. An unknown, foreign or malformed trace id is `not_found`, over REST (`404`) and
   the tool alike.

   A chain is one caller's. The trace id comes from the request, and a caller may continue any
   inbound W3C `traceparent` (ADR 0019), so the id alone does not prove that calls belong together:
   a member could send the owner's trace id. The view therefore answers the caller's own calls under
   the id when there are any (of their own collections and of collections shared with them), and
   otherwise, in their own collections, only the calls of the member who made the earliest call under
   it. A member's call never joins the owner's chain or another member's, while exported spans keep
   the inbound parent unchanged.
6. **Scope follows ADR 0039.** An owner reads the calls of their own collections, those of
   workspace members included (with the member's subject). A member reads only their own calls of
   collections shared with them, without the owner's history ids, connection id, approval id or
   caller. Another member's calls are never visible. A local request trace stays the caller's own,
   as in [ADR 0019](0019-hybrid-observability-diagnostics.md#addendum-trace-explorer): an owner
   sees a member's call in the chain view, never the member's request trace. Exported telemetry
   names no subject, workspace, share or connection id.
7. **Alerts are evaluated on read, no new scheduler.** Two Attention Inbox rules judge the owner's
   enabled REST collections over the last hour of history
   ([`api-vault-alerts.ts`](../../packages/core/src/modules/gateway/api-vault-alerts.ts)), in the
   one bounded query the inbox read already pays: `api_error_rate` (at least 10 calls and an error
   rate at or above the threshold, default 20 %, severity `error` from 50 %) and `api_latency`
   (at least 20 timed calls and P95 at or above the threshold, default 5,000 ms). Both thresholds
   are owner settings of `PATCH /api/v1/observability/attention/rules/{rule}`. Below its sample
   floor a rule is unobserved for that collection: an open incident is neither recovered nor raised
   again while too few calls ran to tell, so calls that all still fail never look recovered. A
   collection with no call in the window is judged clean, except when the read reached its 5,000-row
   cap: busier collections' newer calls may then have crowded its calls out, so every collection
   below the floor of the rows read is unobserved, and the others are judged on their newest calls
   (`partial`). An incident names
   the run, error and threshold counts, the top error code and the latest failed trace id, and its
   next step is the latency view. A member's inbox is never judged by the owner's collections.
8. **A breaking change leads to the calls it broke.** The impact view
   (`GET /api/v1/connections/{id}/impact`) answers `recentFailures`: at most 10 failed calls of the
   affected tools over the last 24 hours, each with its error code, invocation id, trace id and,
   for a REST collection with observability on, its chain path. One query on the owner's audit
   records; never an argument.

## Consequences

- Every failed API Vault call can be followed from an incident or an impact view to the chain it ran
  in and the stored trace, with the same ids in history, audit records and exported spans.
- Latency views are exact over the history window they read; past 20,000 rows they are marked
  `partial`, and a narrower window or filter gives the exact figures.
- The `tool call` span exists only inside a chain, so a lone call's trace has the same shape as
  before. A trace holds at most 64 spans: a long run or batch keeps its first spans and drops the
  rest, while history keeps every call.
- The redaction suite captures every OTLP trace, metric and log post in an in-process collector and
  checks each protocol adapter, Code Mode, functions, batches, replays, sync logs, the device route
  and workspace-shared calls; a new adapter or chain kind belongs in it.
- The Go CLI and the console can read the two routes; dedicated CLI commands are a follow-up.

## Rollback

Unset `OBSERVABILITY_ENABLED` or `API_VAULT_ENABLED`: the routes answer `404`, the tools and the two
rules disappear (the rule list omits them, and reading or changing one answers `404 not_found`), and
nothing else changes. The five columns stay; with API Vault on they keep being
written, and nothing reads them while observability is off. Reverting the code leaves them unread.
