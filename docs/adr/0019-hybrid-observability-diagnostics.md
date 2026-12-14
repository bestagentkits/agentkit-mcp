# ADR 0019: Hybrid observability and the diagnostics envelope

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

A person or agent debugging the gateway today has three partial views: `server_health` (liveness),
`mcp_diagnose` and `GET /api/v1/connections/{id}/health` (one connection), and, when an operator
configured one, an OTLP collector holding traces ([ADR 0013](0013-protocol-hardening-listen-cache-telemetry.md)).
The richest local record, the `audit_events` table, has no read surface: the gateway writes one
row per tool call, approval, management change and refusal, but nobody can ask "what failed in
the last hour, and why" without database access.

The gateway is stateless per request ([ADR 0001](0001-portable-stateless-gateway.md)), stores
everything in D1 or SQLite, and runs within the Workers Free budget of 50 D1 queries per
invocation. It already keeps every fact a diagnosis needs: audit rows, connection state,
approvals, durable jobs ([ADR 0014](0014-durable-jobs-and-mcp-tasks.md)) and MCP Events deliveries
([ADR 0015](0015-mcp-events-webhook-gateway.md)). What is missing is a safe, owner-scoped,
versioned way to read them.

## Decision

1. **Hybrid: local diagnostics plus optional export.** Local diagnostics read what the gateway
   already stores and never depend on a collector. OTLP export stays as it is and optional. No
   second tracer, log store or task ledger is added: the query service reads the existing tables.
2. **Off by default, behind `OBSERVABILITY_ENABLED`.** The whole surface (the tools, the routes and
   the `observability:read` scope in protected resource metadata and capabilities) is served only
   when the instance sets `OBSERVABILITY_ENABLED=true` with the gateway module on. A client that
   requests every scope in `scopes_supported` would otherwise be refused sign-in (`invalid_scope`)
   by an authorization server that does not issue the scope yet. Off, no tool is registered, the
   scope is neither advertised nor enforced, `capabilities.observability` is `null`, and every
   route under `/api/v1/observability` answers `404 observability_disabled`. Only staging sets it
   ([`wrangler.jsonc`](../../apps/worker/wrangler.jsonc)); production and self-hosted instances
   turn it on once their authorization server issues the scope. AgentKit registers
   `observability:read` for hosted and self-hosted gateway resources, never for service clients, in
   bestagentkits/ak-web#961.
3. **One versioned envelope, `diagnostics/v1`**
   ([`envelope.ts`](../../packages/core/src/observability/envelope.ts)). A record carries event
   and ingest time, source, severity, component, action, operational outcome, error code, target,
   principal (kind, client, actor chain, service owner, enterprise) and correlation ids (request,
   trace, span, invocation, connection, approval, job, event, artifact). A field the gateway did
   not record is `null`, never inferred. Connection, job and artifact ids are read from `target`
   only for actions whose target is that object; an approval id is read from `target` only when the
   approval step succeeded, because a refused step's target can be an id the caller made up. A
   refused step that resolved its approval (sealed by the gateway, or found by the lookup) records
   `approvalId` in its detail instead. Adding a field or enum value is compatible; removing or
   renaming one needs `v2`.
4. **Error codes computed identically in SQL and TypeScript.** The code is the recorded `code`,
   `tool_error` for an upstream error result (`upstreamError: true`), else the recorded `reason`,
   else `unknown`. A `code` or `reason` names a code when it is non-empty text (cut to its first 256
   characters) or a boolean (`true`/`false`); numbers name none, because their JSON text cannot be
   recovered after parsing. Both read the stored detail before any display truncation, and a
   missing, malformed or non-object detail is `unknown` without failing the query, so a group's
   code always equals its sample record's (tested over the edge cases).
5. **A read-only query service over existing tables**
   ([`query-service.ts`](../../packages/core/src/observability/query-service.ts)):
   - `overview`: audit outcomes in the window, connection health counts and the unhealthy ones,
     pending approvals, failed jobs, MCP Events deliveries by status (null when the feature is
     off), the latest failures and the telemetry status;
   - `errors`: failures and refusals grouped by action, outcome and error code, most frequent
     first, each with its latest record id;
   - `searchLogs`: an allowlist of filters (window, exact action or `prefix.*`, outcome, target,
     connection), newest first, paged by an opaque cursor;
   - `getLog`, `getInvocation`, `health`, `telemetryStatus`.
6. **Invocation correlation.** Every `mcp_call_tool` and direct tool call issues a server-side
   `invocationId` (a random UUID) before anything else, so every audit row of the call carries it,
   including a refusal by the tool call rate limit and the approval it consumes, next to the trace
   and span id while trace export is on
   ([`invoke-tool.ts`](../../packages/core/src/modules/gateway/invoke-tool.ts)). The audit sink
   stores it in its own nullable `audit_events.invocation_id` column (migration
   `0017_observability`) with a partial index on `(subject, invocation_id)` holding only the rows
   that carry one; no insert depends on parsing `detail`. `getInvocation` returns those records,
   and the records of approvals the call requested or consumed as `linked` with
   `relation: "approval"`, never as a parent. A linked approval no longer among the owner's
   approvals is reported as `approval_unknown` rather than guessed at.
7. **Strict owner scope: the person's own view only (v1).** Every query binds the token subject.
   No route or tool accepts a `userId`, `viewAs` or any unknown parameter; another owner's record
   or invocation answers like a missing one. `observability:read` is a person-only scope: service
   and enterprise principals have their scopes narrowed to the gateway's own set, and a delegated
   principal (an actor in the token's `act` chain) has it narrowed away too
   ([`principal.ts`](../../packages/core/src/auth/principal.ts) `PERSON_ONLY_SCOPES`), because the
   audit trail covers every client of the person. Tenant (enterprise organization) and operator
   views were out of v1; they now have their own routes, tools and scopes
   ([addendum](#addendum-tenant-and-operator-views)).
8. **Scope `observability:read`**, separate from `mcp:manage` and `mcp:discover`: reading the audit
   trail is neither managing connections nor discovering tools, and a dashboard or support agent
   should get it without either. The tools are registered only when the scope is held, and the
   REST routes check it themselves. There is no `observability:export` scope; exporting and sharing
   need `mcp:manage` and `observability:read` together (see the export and sharing addendum).
9. **Two surfaces, one contract.** Seven MCP tools and eight REST routes (with the Audit Explorer
   below) under
   `/api/v1/observability` share the zod input and output schemas in
   [`views.ts`](../../packages/core/src/observability/views.ts); the OpenAPI document is generated
   from them. Each tool has a REST twin and answers the same JSON, and a cursor from one surface
   pages the other.
10. **No separate health tool.** `server_health` already answers liveness without a token, and
    `mcp_diagnose` answers one connection's health under `mcp:discover`. The overview's
    `connections` section adds the owner-wide counts and the unhealthy connections, and
    `GET /api/v1/observability/health` gives liveness plus every connection's health in one REST
    call for dashboards. An `observability_get_health` tool would duplicate both.
11. **Bounded queries.** Windows are at most 7 days (default the last 24 hours) and never pass now;
    pages hold at most 100 records; error groups at most 50; an invocation at most 100 records and
    5 linked approvals of 100 records each. Each answer states `retentionDays` and `partial` with
    `partialReasons` (`retention` when the window starts before the retention horizon,
    `group_limit` or `record_limit` when more matched than returned, `approval_unknown` as above).
12. **Tamper-evident cursors** ([`cursor.ts`](../../packages/core/src/observability/cursor.ts)). A
    cursor is the last position and the query's window and filters, sealed with the instance
    keyring (AES-GCM, the credential vault) and bound to the owner. A later page may repeat each
    filter exactly or leave it out; a changed filter, an `until` other than the one the first page
    was sent (or one where it named none), a foreign or another keyring's cursor is
    `invalid_cursor`. Rotating the keyring keeps old keys, so outstanding cursors still open; only
    removing the key that sealed them invalidates them, which costs a repeated search.
13. **Rate limited.** Every query, REST or tool, counts against a per-owner `observability_query`
    bucket (60 a minute, 5,000 a UTC day); a refusal is audited once per window as
    `gateway.observability.query`. Reads themselves are not audited.
14. **Redaction on read.** Detail is parsed defensively and reduced to scalar values; string values
    pass through the audit text scrubber (URL userinfo and sensitive query values, bearer and basic
    credentials, JWTs) and are cut to 256 characters; at most 32 entries are kept, and sensitive
    keys are redacted again, so rows written before a redaction rule changed are covered. The
    telemetry status names the collector host only, never its headers, path or query.
    `Cache-Control: no-store` is on every answer, refusals included.

## Permission matrix

| Caller                                                                      | Tools                   | REST routes                               | What it sees                                                          |
| --------------------------------------------------------------------------- | ----------------------- | ----------------------------------------- | --------------------------------------------------------------------- |
| Instance with `OBSERVABILITY_ENABLED` off                                   | none                    | `404 observability_disabled`              | nothing                                                               |
| No token                                                                    | none                    | `401 invalid_token`                       | nothing                                                               |
| Person (`user`) with `observability:read`                                   | all 20                  | all 22 reads                              | own rows only, every client                                           |
| Person without the scope (even with `mcp:manage`)                           | none                    | `403 insufficient_scope`                  | nothing                                                               |
| Person with `mcp:manage` and `observability:read`, without `mcp:invoke`     | all 20                  | reads, plus export, share and revoke      | own rows; shares named for them                                       |
| Delegated actor, service client, enterprise client                          | none                    | `403 insufficient_scope` (scope narrowed) | nothing                                                               |
| Tenant admin or operator (`observability:tenant`, `observability:operator`) | their view's tools only | their view's routes only                  | see the [tenant and operator matrix](#permission-matrix-of-the-views) |
| Expired token (also after its grant was revoked)                            | none                    | `401 invalid_token`                       | nothing                                                               |

## Data dictionary

Every surface answers with these shapes; the schemas in `views.ts` and `envelope.ts` and the
generated [`openapi.yaml`](../openapi.yaml) are authoritative.

| Field                                             | Source                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `id`                                              | `audit_events.id`                                                                    |
| `source`                                          | Always `audit` today                                                                 |
| `eventTime`, `ingestTime`                         | `audit_events.at` (rows are written as the event happens)                            |
| `severity`                                        | `error` for `error`, `warning` for `denied`, else `info`                             |
| `component`, `action`                             | First two segments of `action`; `action`                                             |
| `outcome`, `errorCode`                            | `audit_events.outcome`; the code rule above                                          |
| `target`                                          | `audit_events.target`                                                                |
| `principal.*`                                     | `principal_kind`, `client_id`, `actor_chain`, `service_owner`, `enterprise`          |
| `correlation.invocationId`                        | `audit_events.invocation_id` (else `detail.invocationId`)                            |
| `correlation.traceId`, `spanId`                   | `detail.traceId`, `detail.spanId`, while trace export or local trace storage is on   |
| `correlation.connectionId`, `jobId`, `artifactId` | `detail`, else `target` for actions whose target is that object                      |
| `correlation.approvalId`                          | `detail.approvalId` (resolved ids only), else `target` of a successful approval step |
| `correlation.requestId`, `eventId`                | `detail`; `requestId` is never recorded today                                        |
| `detail`                                          | Redacted, scrubbed scalar metadata (see 14)                                          |
| Overview `connections`, `/health`                 | `upstream_connections` with `catalog_refresh_state`; never the free-text error       |
| Overview `approvals`, `jobs`                      | Pending, unexpired `approvals`; `jobs` failed in the window                          |
| Overview `eventDeliveries`                        | `event_deliveries` updated in the window, through the owner's `event_subscriptions`  |

## Budgets

D1 cost per request, beyond authentication and the rate limit counter: overview at most 6 queries,
errors 1, a log page 1, one record 1, an invocation at most 11, health 1, telemetry 0. Nothing runs
on the scheduled path, so the scheduled run's query budget is unchanged.

Budgets the opt-in benchmark checks
([`observability-benchmark.test.ts`](../../packages/core/test/observability/observability-benchmark.test.ts),
`OBSERVABILITY_BENCH=1`; it fails when one is exceeded), over 100,000 audit rows spread over 7 days
across 200 owners, one owner holding about 20,000 of them, in node:sqlite in memory, 50 runs per
query for that busiest owner:

| Budget                                                       | Limit           |
| ------------------------------------------------------------ | --------------- |
| p95 of an aggregate over the window (overview, error groups) | 100 ms          |
| p95 of a log page, including a filter that matches nothing   | 100 ms          |
| p95 of one record or one invocation by id                    | 5 ms            |
| Invocation index storage per invoke row it holds             | 120 bytes       |
| Issuing one invocation id per tool call                      | 20 microseconds |

Measured on 2026-12-06 on a shared 4 vCPU Intel Xeon @ 2.10GHz host with 16 GiB RAM, Linux,
Node v22.23.5, under load:

| Query                                        | p50 (ms) | p95 (ms) |
| -------------------------------------------- | -------- | -------- |
| overview, default 24 hours                   | 2.83     | 3.04     |
| overview, 7 days                             | 17.30    | 17.75    |
| error groups, 7 days                         | 19.28    | 19.58    |
| log search, 7 days, 100 rows                 | 1.02     | 1.56     |
| log search, next page by cursor              | 1.15     | 1.76     |
| log search, 7 days, `outcome=error`          | 1.94     | 2.68     |
| log search, 7 days, action prefix            | 1.26     | 2.38     |
| log search, 7 days, `connectionId`           | 1.46     | 1.57     |
| log search, 7 days, `target`, no match       | 13.06    | 14.92    |
| log search, 7 days, `connectionId`, no match | 18.67    | 23.06    |
| single record                                | 0.02     | 0.06     |
| invocation lookup                            | 0.03     | 0.11     |

The invocation index took 1,372,160 bytes for 24,922 invoke rows (55.1 bytes per row) with
UUID-shaped ids. Issuing an id cost 0.28 microseconds per call; each invoke row stores 36 more bytes
in `invocation_id` and about 53 in `detail`.

The existing `audit_events (subject, at)` index serves every windowed query. The 7-day aggregates
and a filter that matches nothing scan the owner's rows in the window, which is the cost that
grows with an owner's volume and the one D1 bills as rows read. D1 latency on Workers has not been
measured; the Worker test runs every query over the schema the Worker migrates, on node:sqlite.

## Operations

- **Turn on:** confirm the authorization server issues `observability:read` for the instance's
  resource (hosted: bestagentkits/ak-web#961), then set `OBSERVABILITY_ENABLED=true` (Worker var
  or the `compose.yaml` environment) and redeploy or restart. The schema migration
  (`0017_observability`) runs on the first request whichever way the flag is set.
- **Check:** `GET /api/v1/capabilities` shows `observability` non-null and `auth.scopesSupported`
  lists the scope; a token with the scope gets `200` from `GET /api/v1/observability/telemetry`.
- **Disable:** unset `OBSERVABILITY_ENABLED` (or set it to anything but `true`) and redeploy. The
  tools disappear, the scope leaves protected resource metadata, and every route answers
  `404 observability_disabled`. Nothing is deleted: the `invocation_id` column and its index stay,
  and the audit purge keeps applying the retention.
- **Troubleshoot:** `403 insufficient_scope` means the token lacks the scope (a delegated, service or
  enterprise token never has it); `400 invalid_cursor` means a later page changed a filter, or the
  key that sealed the cursor was removed: repeat the search without `cursor`; `429 rate_limited`
  carries `Retry-After`; `partial: true` names why in `partialReasons`.

## Not recorded

- `requestId` is not recorded on audit rows today, so it is always `null`.
- Full traces stay in the operator's collector. The gateway records trace and span ids on audit rows
  while trace export or local trace storage is on, and keeps a sampled, capped local copy of request
  traces (the Trace Explorer addendum below); `getInvocation` says `recorded`, `telemetry_disabled`
  or `not_recorded` rather than fetching spans.
- Only audit rows are served as records. Connection, approval, job, delivery and artifact rows feed
  the overview's summaries; record views of their own are reserved as sources in the envelope.
- Audit rows written before this change carry no `invocationId`.
- A rate limit refusal is audited only for the first refusal in its window, so later refused calls
  have no row to look up.

## Later work

- **CLI parity.** The `ak` CLI (bestagentkits/agentkit) gets `ak mcp gateway observability ...`
  commands that call the REST routes with the person's own token and print the same
  `diagnostics/v1` JSON under `--json`; no gateway change is needed.
- **Export and sharing.** Delivered in the export and sharing addendum below. A dedicated
  `observability:export` scope remains later work: it needs the authorization server to advertise
  it first.
- **Tenant and operator views, metrics, incidents and usage tools** need their own design. The
  tenant and operator views are delivered in [their addendum](#addendum-tenant-and-operator-views).

## Addendum: Audit Explorer, structured logs and durable evidence

Added after the first increment, under the same flag, scope, query service, cursors, rate limit and
envelope; no new service, and no existing tool or route changed shape.

### Audit Explorer

- **One more tool and route.** `observability_search_audit` and `GET /api/v1/observability/audit`
  (`searchAudit` in [`query-service.ts`](../../packages/core/src/observability/query-service.ts),
  schemas `AuditSearchQuery` and `AuditPage` in [`views.ts`](../../packages/core/src/observability/views.ts)).
  Filters are an allowlist: window, action (exact or `prefix.*`, the same filter as `searchLogs`),
  outcome, severity (mapped to outcomes), error code (the code rule the error groups use), client
  id, delegated actor (any entry of `actor_chain`), connection and upstream tool (from `detail`).
  The window cap, page size, owner binding and `404`-like answer for foreign ids are those of
  `searchLogs`.
- **Separate cursor purposes.** Page and poll cursors are sealed with their own purposes
  (`observability.audit.page`, `observability.audit.poll`), so neither opens as the other nor as a
  log cursor; both carry the filters, and a changed filter, a foreign owner, another keyring or a
  forged cursor is `invalid_cursor`.
- **Bounded polling.** Every answer carries a `pollCursor` and `pollIntervalSeconds`. Passing it back
  as `after` (never with `cursor`, `since` or `until`) returns records newer than it, oldest first,
  at most `limit` (100) per answer, with `more` when a full batch was returned. A poll never reads
  the last 5 seconds, which may still be being written, so a record committed late within that
  settle window is still delivered and a reader deduplicates by `id`. Delivery is at least once
  only for records committed within 5 seconds of their timestamp: a record whose write took longer
  (a slow D1 batch) or that was stamped by an isolate clock more than 5 seconds behind falls before
  the position a poll already passed and is never polled, though a windowed search still finds it.
  Polling is a convenience feed, not a complete export. The
  recommended interval is 15 seconds, or 1 second while `more` is true. A poll cursor older than the
  7-day window cap is `invalid_cursor`, so a poll never walks more than one window. Each poll counts
  against the `observability_query` limit like any query.
- **Index.** No new index serves the explorer: every query is bounded by the owner and the window
  on `audit_events (subject, at)`, and the filters that read `detail` or `actor_chain` cost what the
  existing `connectionId` filter costs (benchmark below).

### `log/v1` operational lines

Operational failures on the gateway path (the API error handler, scheduled work, tool-call
bookkeeping, upstream refresh, OAuth, import, EMA, artifact transfer and service tenants) write one
JSON line in a versioned shape ([`log-line.ts`](../../packages/core/src/observability/log-line.ts)):
`schema: "log/v1"`, `eventTime`, `ingestTime`, `severity`, `component`, `event`, `outcome`, a fixed
`errorCode`, the `errorClass` (the class name only) and `correlation` (`requestId`, `invocationId`,
`approvalId`, `connectionId`, `jobId`). Component, event, code and ids must match fixed patterns or
become `invalid`/`null`. The line never carries an exception message, a stack, a payload, tool
arguments or results, tokens or emails; the code is derived from the error class (`aborted`,
`timeout`, `type_error`, `audit_write_failed`, else `internal_error`). Console use outside the
gateway and observability path is unchanged.

### Redaction hardening

- **Before persistence.** Every audit sink scrubs `target` and string `detail` values, and caps
  them at 1,024 characters. The scrubber removes URL userinfo and signed or sensitive query values,
  bearer and basic credentials, JWTs, prefixed API keys (the gateway's own `akgw_` family and the
  common provider prefixes) and email addresses.
- **On read.** The same scrubber runs again, so rows written before a rule existed are covered.
  Rendered strings then have control characters and bidi overrides replaced with U+FFFD, and
  HTML-significant characters (`< > & " '` and the backtick) replaced with their fullwidth forms.
  This makes rendering an audit field in a terminal, log viewer or page inert.
- **Limit.** Pattern-based redaction catches known shapes only; a secret with no recognisable
  shape is not detected. The first line of defense remains that audit detail holds ids and codes,
  never arguments, results or credentials.

### Durable evidence

- **Fails closed.** Approval decisions and policy add and remove need durable evidence (access
  changes too, below). With the
  SQL audit sink, the change and its audit row are written in one atomic D1 batch. The row is a
  guarded `INSERT ... SELECT ... WHERE` that inserts only when the change applied, so a change that
  did not apply records nothing. If the batch fails, nothing is applied: the route answers
  `503 audit_unavailable` and writes a `durable_write_failed` line with outcome `error`
  ([`audit.ts`](../../packages/core/src/audit/audit.ts) `recordWithChange`).
- **Which failure.** The database does not say which statement of a failed batch failed, so the
  answer covers any failure to commit the change with its record: a failed change statement or a
  general database outage on these routes now answers `503 audit_unavailable` where it
  answered `500 internal_error` before. The message says the two could not be committed together,
  not that the audit record was the cause.
- **Sinks that cannot batch.** A custom or log-only sink records after the change and turns a
  failure into the same `503`, whose message says the change was applied and must not be repeated.
  It cannot undo a change that was already applied.
- **Access changes too.** The same batch, guard and `503` now cover every change that widens or
  narrows what a caller can reach, with unchanged success codes and no row for a change that did
  not apply (an unknown tool or connection, a stale fingerprint, a taken role):
  - enabling, disabling or approving a tool (`PATCH /connections/{id}/tools/{name}`,
    `gateway.tool.update`, detail `enabled`, `approved` and the tool's current `fingerprint`);
  - updating a connection, including its flags, auto-approval of pending content (with the count
    of items it approved, read just before the batch) and a replaced credential
    (`PATCH /connections/{id}`, `gateway.connection.update`), and removing one
    (`DELETE /connections/{id}`, `gateway.connection.remove`);
  - approving a resource, resource template or prompt (`POST /resources/approve`,
    `POST /prompts/approve`, `gateway.catalog_item.approve`, detail with the approved fingerprint
    and the item's state);
  - creating, updating and deleting an EMA role policy (`ema.policy.create`, `ema.policy.update`,
    `ema.policy.delete`).
- **What happens first.** Some steps only remove access and are not undone by a failed batch: a
  credential replacement revokes the old upstream grant (best effort) before the batch, and a
  policy update or delete revokes the affected EMA tokens before it. After a `503` the old grant or
  tokens may already be gone and the request can simply be repeated; nothing is granted without its
  row.
- **Still best effort.** Tool invocations keep best-effort audit writes. A call's audit row is
  written after the upstream answered, and the upstream's side effect cannot be rolled back with a
  local batch, so failing closed would refuse the answer to an action that already happened and
  invite a duplicate retry; it would also put a write on the hot path of every call. The call's
  outcome is still recorded best effort, and a dropped row is counted. Creating or importing a
  connection, exposure profiles, the other EMA administration (orgs, issuers, clients, links),
  events, jobs and artifacts stay best effort too, with a dropped row counted. A created connection
  remains evident from the stored connection itself, and moving these is separate work.
- **OAuth renewals.** Every renewal of an upstream OAuth grant this runtime stores writes
  `gateway.connection.renew` (security retention): the scheduled refresh as the scheduler
  (`agentkit-mcp-scheduler`), a tool call, resource read, prompt or completion as its caller, a
  console test or refresh as the person who asked, and any other renewal as the gateway itself
  (`agentkit-mcp-gateway`) for the owner. It is best effort, since no person's request waits on it
  and the renewed grant is already stored: a failed write is dropped and counted, never undoing the
  renewal ([`connection-store.ts`](../../packages/core/src/upstream/connection-store.ts) `onRenewed`).
  On the scheduled path the row fits inside the documented worst case of a connection (a store
  that wins the second compare-and-swap round never reads the winner), so a connection still costs
  at most 17 D1 queries and the run budget is unchanged
  ([`scheduled-refresh.ts`](../../packages/core/src/modules/gateway/scheduled-refresh.ts)).
- **Counted drops.** A best-effort write that fails is dropped, counted by retention class, and
  logged as `audit_write_dropped`. The health answer's `recording` section reports the counts
  (`droppedSecurityRecords`, `droppedDiagnosticRecords`, `since`). They are per process and
  instance-wide, reset on restart, carry no owner data and are not a durable metric. The person
  view rounds each count down to 0 or a power of ten and `since` down to the hour; the exact
  figures appear only in the operator view.

### Independent retention

- **Retention classes.** Operational checks (`gateway.catalog.scheduled_refresh`,
  `gateway.connection.test`, `gateway.observability.query`) are stored with
  `retention_class = 'diagnostic'`. Every other action is security audit (`NULL`), so a new action
  defaults to the longer retention. A connection test or scheduled refresh that renews the upstream
  OAuth grant also writes `gateway.connection.renew`, a security row, so the credential change
  outlives the 7-day diagnostic row.
- **Purge.** The scheduled purge removes diagnostics older than `diagnosticRetentionDays` (default
  7, never longer than the audit retention) and everything older than the audit retention (default
  90). Both run in the same rounds as one `DELETE`, so the cron's D1 query budget and its tests are
  unchanged. Answers state `diagnosticRetentionDays`.
- **Migration `0019_audit_retention_class`.** It adds the nullable column and the partial index
  `audit_events_diagnostic_at ON audit_events (at) WHERE retention_class = 'diagnostic'`. The index
  is needed because, without it, the diagnostics purge would scan every row newer than the audit
  cutoff to find the few expired diagnostics in each round. With it, the purge reads only
  diagnostic rows (checked by `EXPLAIN QUERY PLAN` in the tests). Rows written before the migration
  stay security audit.

### Budgets

Audit Explorer page and poll queries cost 1 D1 query each. On the scheduled path only the renewal
row is new, within the existing per-connection worst case (above). The benchmark measures them against the page budget (same host and data as above, 2026-12-06):

| Query                                       | p50 (ms) | p95 (ms) |
| ------------------------------------------- | -------- | -------- |
| audit page, 7 days, severity and error code | 3.53     | 4.88     |
| audit page, 7 days, `connectionId`          | 2.11     | 3.89     |
| audit page, 7 days, `tool`, no match        | 18.34    | 20.44    |
| audit poll, backlog, 100 rows               | 1.39     | 2.69     |

## Addendum: Trace Explorer

Added after the Audit Explorer, under the same flag, scope, rate limit, envelope and sealed cursors;
no existing tool or route changed shape. The spans it stores are those of the extended tracer
([ADR 0013 addendum](0013-protocol-hardening-listen-cache-telemetry.md#addendum-step-spans-retry-links-and-local-outcomes)).

### Surface

- **Two tools and two routes.** `observability_search_traces` and `GET /api/v1/observability/traces`
  list the owner's stored requests by window, trace id, request (root span id, the
  `correlation.spanId` of its audit records), invocation id, connection id, `error` and
  `minDurationMs`, newest first, at most 100 per page.
  `observability_get_trace` and `GET /api/v1/observability/traces/{traceId}` answer one trace as a
  waterfall: the owner's requests in it (at most 20), their spans with depth, offset, scrubbed
  attributes and retry links (at most 500), the owner's audit records of its invocations (at most
  50), and the invocation and connection ids to search runtime `log/v1` lines by. A trace the owner
  has no stored request in is `404 not_found`, exactly like a missing one. Schemas are in
  [`trace-views.ts`](../../packages/core/src/observability/trace-views.ts), queries in
  [`trace-query.ts`](../../packages/core/src/observability/trace-query.ts).
- **Cursor purpose.** Trace page cursors are sealed under `observability.traces.page`, bound to the
  owner, window and filters, so neither a log nor an audit cursor opens as one, and a changed
  filter or a foreign owner's cursor is `invalid_cursor`.
- **Timing and outcome.** Each request reports `timing.upstreamMs` (the union of its client spans),
  `waitMs` (spans waiting for a person, such as an approval) and `overheadMs` (the rest: the gateway
  itself), and its outcome code, so a tool error result, a JSON-RPC error and a policy refusal read
  differently and `outcome_unknown` stays visible.

### Storage

- **Migration `0020_trace_store`** adds `trace_summaries`: one row per request, keyed by owner and
  root span id, with the summary columns and the request's spans as compact JSON (at most 32 KiB;
  the root span is always kept, later spans are counted as dropped). Indexes `(owner, started_at)`,
  `(owner, trace_id)` and `(started_at)` serve the windowed search, a trace lookup and the sweep.
- **Owner.** A row is written only under the subject of a token the gateway verified, and never for
  an anonymous request or a service principal. A caller's `traceparent` only chooses the trace id:
  two owners sharing a trace id each see only their own requests, and every query binds the owner
  and the retention horizon, so naming another owner's trace id returns nothing.
- **Scrubbing.** Span names and string attributes pass the audit scrubber (bounded before the scrub,
  cut to the span attribute limit after it); attribute keys must have the gateway's dotted lowercase
  shape and sensitive keys are redacted. On read, every string is scrubbed again and neutralized as
  in the Audit Explorer.
- **Sampling.** A failed request is stored first, then a refusal or a request of at least 2
  seconds, then about 10% of the rest, drawn per request. Failure is read from the request outcome
  (an error, a tool error, a JSON-RPC error or an unknown outcome); only when no step set an outcome
  does a span ending as an error count. A request that succeeded after a failed upstream attempt is
  therefore not a failure.
- **Quota and retention, on write.** Each write is one D1 batch of three statements: the insert,
  the owner's cap (250 rows: past it the lowest priority, then oldest, go) and 7-day retention, and
  a sweep of at most 25 expired rows of any owner. Nothing runs on the scheduled path, so
  `SCHEDULED_CONNECTION_QUERIES` and the scheduled budgets are unchanged.
- **Best effort.** The write runs after the response (Workers `waitUntil`; Node's background drain),
  never fails or delays the request, and a failure is counted per process and logged as a
  `log/v1` `trace_write_failed` line at most once a minute. The telemetry status
  (`observability_get_telemetry_status`, `/telemetry`) reports the recorder's per-process health in
  `localTraces.recording`: failed writes and the last failure time. Stored and sampled-out counts
  stay internal, because they include other owners' requests and would reveal the instance's
  traffic to any `observability:read` caller. Listen streams are not stored.

### Budgets

A recorded request adds one D1 batch after its response, and a request outside the sample adds
none. A trace search is one indexed query and a trace lookup at most two (the owner's rows of the
trace, then the related audit records through the `(subject, invocation_id)` index). The per-owner
cap keeps every owner query under 250 rows.

### Gaps

- **Sampling is honest, not complete.** A successful request is stored about one time in ten, and
  the per-owner cap can evict even error traces once an owner has 250 higher or equal priority
  rows; every answer reports the sampling settings so a reader knows what may be missing.
- **Pruning needs writes.** Expired rows of an owner who stopped making requests are swept only by
  other owners' writes, 25 at a time, and nothing is pruned while the flag is off; such rows are
  never served past retention, but they stay on disk until a later write reaches them.
- **Streamed answers.** A JSON-RPC error sent on an event stream for a method other than a tool call
  is not classified; its request has no outcome code unless the status code gives one.
- **Request id.** A request is identified by its root span id; there is still no separate request
  id on audit rows.
- **Hosted staging.** Reading staging traces needs a staging token with `observability:read`.
- **Upstream `traceparent`.** With the flag on, upstreams receive a `traceparent` even without an
  OTLP endpoint (ADR 0013 addendum).

## Addendum: exporter health

Added with the OTLP pipeline
([ADR 0013 addendum](0013-protocol-hardening-listen-cache-telemetry.md#addendum-otlp-pipeline-per-signal-export-logs-bounds-and-health)).
Local diagnostics still never depend on a collector, and no tool or route can configure one.

- **Status shape, additive.** `observability_get_telemetry_status` and
  `GET /api/v1/observability/telemetry` gain `collector` (`endpointHost` and `headersConfigured`,
  never the header values or the path, null when nothing is exported), a `logs` object beside
  `traces` and `metrics`, and a `health` object on each signal: `scope: "process"`,
  `lastSuccessAt`, `lastFailureAt`, `lastFailureClass` (`timeout`, `network`, `http_429`,
  `http_4xx`, `http_5xx`, `redirect`, `blocked_destination`), `lastDropAt`, `dropping` and `queuePressure` (0 to 1
  in tenths). The three times are rounded down to the minute, so a quiet instance does not show
  when any owner's latest request happened. A signal that is not exported has `health: null`. `traces.exporting` now follows
  `OTEL_TRACES_EXPORTER`, and the capabilities document's `telemetry` gains `logs`. Schemas are in
  [`views.ts`](../../packages/core/src/observability/views.ts).
- **No volume.** As with `localTraces.recording`, sent and queued counts stay internal: the
  instance's traffic is every owner's and any `observability:read` caller reads the status. Drops
  are reported coarsely, as the last drop time and `dropping` (the last drop is no older than the
  last delivery), because an exact count tracks every owner's request rate during an outage.
- **Process scope.** Each Worker isolate or Node process answers with its own exporter's health,
  so two calls may reach different isolates and disagree. A fresh isolate reports null times until
  it has exported.
- **Logs export.** The `log/v1` lines described above may also leave as OTLP log records when the
  operator sets `OTEL_LOGS_EXPORTER=otlp`, scrubbed again and with connection ids pseudonymized.
  The searchable diagnostics remain the database records, not the exported copy.

## Addendum: usage analytics and telemetry controls

Added after the exporter health addendum, under the same flag, scope, rate limit and sealed cursors;
no existing tool or route changed shape. This increment is backend only.

### Data dictionary

- **Versioned, typed.** [`usage-dictionary.ts`](../../packages/core/src/observability/usage-dictionary.ts)
  defines `usage/v1` (dictionary version 1): every measure's id, unit (`count`, `ratio`, `ms`,
  `bytes`, `currency`), what one unit counts, its denominator when it is a rate, its source record,
  its availability and its caveats, plus the event catalog (which record fields feed which measure)
  and what is never read. The [usage data dictionary](../usage-data-dictionary.md) explains it;
  `observability_get_usage_dictionary` and `GET /usage/dictionary` serve it. Adding a measure is
  compatible; changing what an id counts, its unit or denominator bumps the version.
- **Distinctions kept.** Tool success (`tools.invoke.succeeded`: the upstream answered without an
  error result) is not task acceptance (`tasks.accepted`, unavailable: no authoritative task
  evidence reaches the gateway). Approved (`approvals.approved`) is not executed
  (`approvals.executed`, the approval consumed as the call started). Attempted
  (`tools.invoke.attempted`) is not billed (no billing data exists). Unavailable is `value: null`
  with `availability: unavailable`, never 0.

### Rollups

- **On read, from existing records, nothing stored.** A report reads the owner's `audit_events`
  (tool calls with outcome, `via`, connection, tool, `upstreamError`, `outcomeUnknown` and
  `durationMs`; approval decisions and consumptions; skill library changes; every error and
  refusal), `trace_summaries` (sampled requests, searches and inspections), `jobs`,
  `event_deliveries` (MCP Events on) and `artifacts` (count and declared bytes), all bound to the
  owner and the window ([`usage-query.ts`](../../packages/core/src/observability/usage-query.ts)). No
  rollup table, no write on any request, nothing on the scheduled path: the D1 budget constants and
  the scheduled run are unchanged. Day buckets are UTC days. Migration `0024_observability_indexes`
  adds owner-first indexes for the jobs and deliveries counts, `jobs (owner, created_at, status)`
  and `event_deliveries (owner, updated_at)`, so a 31-day window range-scans the owner's rows instead
  of walking every job or delivery the owner keeps.
- **Bounded.** Windows are at most 31 days (default 7); `compare=previous` reads the window of the
  same length before for the headline counts. A report is at most 8 statements, a drilldown page
  one. The headline counts, the daily counts, the top tools, the error codes and the latency
  percentiles come from one statement with two reads of the owner's audit records of the window.
  The first read parses each row's detail once and groups the rows in one sort by every column a
  count needs; the groups are materialized and every count is a rollup of them. The second read
  groups the executed calls by duration, and the percentiles walk those counts in order instead of
  numbering every call. The comparison window's headline counts are one aggregate read with no sort
  ([#132](https://github.com/bestagentkits/agentkit-mcp/issues/132)).
- **Charged by cost.** A report and its export cost 3 `observability_query` units per started 7
  days of the window, plus one per started 7 days of the comparison window (a 31-day report with
  `compare=previous` costs 20 of the 60 a minute), on the REST routes and the tools alike. A larger
  charge than a configured limit costs that whole window, so a report stays possible; a drilldown
  page, the dictionary and the controls cost one unit. Breakdowns are capped: 20 tools and 20 error codes, the rest folded into `other` (with the
  number of distinct tools), and the paged tool drilldown (`/usage/tools`, cursor purpose
  `observability.usage.tools`) stops at 200 tools with `partialReasons: ["capped"]`.
- **Every figure is qualified.** Each carries `unit`, `availability` (`measured`, `sampled`,
  `unavailable`), `provenance` (the table), `freshness` (`live`, `after_response` for traces) and
  `coverage` (`sampled`, `retention`, `expires`, `capped`, `feature_off`, `not_recorded`,
  `insufficient_sample`). Error and refusal totals include diagnostic rows, so their retention
  horizon is the diagnostic one. Percentiles of upstream time are nearest rank and given only when
  `n * (1 - q) >= 5` (p50 10, p95 100, p99 500 executed calls), with the sample size.
- **Cost.** No measured provider usage (tokens, model, billed amount) reaches the gateway and no
  infrastructure rate is documented in the codebase, so `cost` is `status: "unknown"` with null
  amount, currency, basis and rate version, never an estimate or 0.
  [Superseded](#addendum-usage-cost-attribution-and-separate-telemetry-controls) by the operator
  rate card estimate.

### Export

`observability_export_usage` and `GET /usage/export?format=csv|json` answer the report as text in a
JSON envelope (`format`, `mediaType`, `filename`, `content`), the same on both surfaces. It holds the
owner's aggregates only, never records, so it is served under `observability:read`; the
record export of the export and sharing addendum needs `mcp:manage` as well. Names and codes are scrubbed, cut to
128 characters and neutralized, and CSV cells that could start a formula get a leading apostrophe.

### Telemetry controls

`observability_get_telemetry_controls` and `GET /telemetry/controls` show the three controls in one
read-only view: (1) local diagnostics and security audit, always on, with audit and diagnostic
retention and the local trace quota; (2) operator-configured OTLP export per signal, reusing the
telemetry status above (collector host, per-signal exporting and process health, no volume);
(3) product analytics, reported `enabled: false`, `receiver: null`, `outboundCalls: false`,
`configurable: false`. There is no product analytics receiver, collector call or setting anywhere
in the gateway. No API changes telemetry settings; they stay operator environment only, so no
audited write path is needed yet.

> **Superseded in part** by
> [usage cost attribution and separate telemetry controls](#addendum-usage-cost-attribution-and-separate-telemetry-controls):
> the retention and quota settings and the product analytics opt-in are now operator-configurable,
> and product analytics still sends nothing.

### Privacy

Every answer is the caller's own: no instance-wide or per-process volume, no leaderboard, no
instance-wide or other-owner times, and no parameter that names another owner. Buckets are UTC
days, and an answer states only the caller's window and the moment of computation. The window is
the caller's to choose to the millisecond, so a caller may narrow it until it isolates individual
calls of their own; that is their own data, which `observability_search_logs` already shows
exactly.

### Gaps

- **Requests are not counted.** The gateway writes no per-request record, so `requests.total` is
  unavailable; `requests.stored_traces` and the search and inspection counts are sampled lower
  bounds (local traces are sampled, capped at 250 per owner and kept 7 days).
- **Best-effort audit.** Tool call rows are best effort and a rate limit refusal is recorded once per
  window, so counts can be low; the dropped-write counters stay in the health answer.
- **No cache measures.** The gateway keeps no response cache (ADR 0013), so cache figures are
  unavailable rather than zero.
- **Overhead vs provider latency** is split per request only in sampled traces; the percentiles
  measure upstream time as the gateway saw it.
- **Not covered yet:** skill search and read, active connections over time, Decision Layer routing
  and model usage, cost per accepted task, per-profile and per-scope breakdowns, a settings UI or
  admin write API, and the CLI.
- **31-day D1 benchmark: recorded below.** A report fits the query budget. Its cost is in rows
  read, which grow with the owner's volume; reading each audit row once per report statement
  instead of once per answer cut them by about 55%
  ([#132](https://github.com/bestagentkits/agentkit-mcp/issues/132)). The usage routes stay behind
  `OBSERVABILITY_ENABLED`, which is off by default, and the charge above bounds how often an owner
  can run the heaviest report.

### 31-day D1 benchmark

The opt-in benchmark is
[`usage-d1-benchmark.test.ts`](../../packages/core/test/observability/usage-d1-benchmark.test.ts).
Run it with `USAGE_D1_BENCH=1` from `packages/core`. It runs the real gateway app, with its
authentication, rate limit charge, schema check and trace write, on a **local D1 database**. That
database is Cloudflare's own D1 implementation (workerd, through the worker app's `wrangler`
`getPlatformProxy`) in a temporary directory that the run deletes. D1 reports `rows_read`,
`rows_written` and the SQL time on each call, and the benchmark records them.

No staging or production data is read or written. Staging has no busy owner, and seeding one there
would add synthetic rows to a shared database for figures that the local D1 engine reports in the
same way.

The benchmark fails when any of these happens:

- a request makes more than 50 D1 calls or statements, which is the Workers Free limit;
- a request reads more than 8 rows per audit row of the owner in the windows it reads, plus 4 per
  job, artifact or delivery row. A scan of every owner's rows, or a return to one audit read per
  answer, breaks that limit.

The seeded data covers 62 days, so `compare=previous` also has a full window:

- 883,500 audit rows across 200 owners. The busiest owner writes 2,850 a day, the rate of the
  node:sqlite benchmark above, which gives 88,456 rows in the 31-day window. The mix is 70% tool
  calls (skewed over 40 tools, 30% direct, 82% success), approvals, lists and refreshes.
- 12,400 jobs, 6,200 artifacts and 24,800 event deliveries, half of them the busy owner's.
- 250 stored traces, the per-owner quota.
- Every request is trace-sampled, the worst case. MCP Events and local traces are on, so every
  report statement runs.

Measured on 2026-12-12 over 10 runs per request, on a shared 4 vCPU Intel Xeon @ 2.30GHz host,
Linux, Node v22.23.5. D1 calls count a batch once; statements count each statement in a batch.
"Before" is the first measurement; "after" is the same run once the report read each audit row once
per statement instead of once per answer
([#132](https://github.com/bestagentkits/agentkit-mcp/issues/132)).

| Request                                   | D1 calls | Statements | Rows read before | Rows read after | Rows written | D1 SQL p50 / p95 (ms), after | Wall p50 / p95 (ms), after |
| ----------------------------------------- | -------- | ---------- | ---------------- | --------------- | ------------ | ---------------------------- | -------------------------- |
| usage report, 7 days                      | 10       | 12         | 242,641          | 127,114         | 14           | 129 / 136                    | 185 / 193                  |
| usage report, 31 days                     | 10       | 12         | 1,065,440        | 478,081         | 14           | 535 / 564                    | 599 / 632                  |
| usage report, 31 days, `compare=previous` | 11       | 13         | 1,241,933        | 566,326         | 14           | 733 / 768                    | 797 / 843                  |
| tool drilldown, 31 days, 100 tools        | 4        | 6          | 151,466          | 151,466         | 12           | 251 / 258                    | 279 / 321                  |
| usage export, 31 days, CSV                | 10       | 12         | 1,065,433        | 478,078         | 14           | 551 / 562                    | 615 / 637                  |

Before, a report made 12 D1 calls with 14 statements (13 and 15 with the comparison).

Rows read by each statement of one 31-day report with `compare=previous`:

| Statement                                                                     | Before  | After   |
| ----------------------------------------------------------------------------- | ------- | ------- |
| figures before: materialized CTE read three times (summary, daily, top tools) | 566,753 |         |
| latency percentiles before: window function over every executed call          | 371,924 |         |
| error codes before                                                            | 99,035  |         |
| figures after: summary, daily, top tools, error codes and latency percentiles |         | 450,357 |
| comparison summary (previous 31 days): grouped before, one aggregate after    | 176,495 | 88,248  |
| event deliveries, jobs, artifacts, stored traces                              | 26,955  | 26,955  |
| rate limit charge (4 upserts) and trace write (insert, cap, purge)            | 766     | 766     |

What D1 counts, measured on the same local D1: each step of an index or table scan, each row a
sort returns (a `GROUP BY` or `ORDER BY` that no index serves) and each row of a materialized CTE
every time it is read. Looking up the table row of an index entry is not counted, so a covering
index does not lower the count. The former figures statement read its materialized CTE three times
and sorted it three times; the percentile pass sorted every executed call twice for its window
functions. The figures statement now reads the window twice (once grouped by every column a count
needs, once grouped by duration), sorts each read once, and rolls up the groups, of which there are
far fewer than records: about 20,000 for the 88,456 records here, since a group is one tool's
calls with one outcome on one day.

What this shows:

- **Query budget: met.** The heaviest request makes 11 D1 calls with 13 statements, against the
  limit of 50. The count does not grow with volume.
- **Index use: met.** Every statement reads only the owner's rows through the owner-first indexes.
  The figures statement reads about 5 rows per audit row in the window (12 before), the comparison
  summary 1, and the other tables about 1 to 3 per row. No statement scans other owners' rows.
- **Rows read: the limit that binds.** A busy owner's 31-day report reads about 478,000 rows,
  and 566,000 with the comparison (1.07 and 1.24 million before). Cloudflare's D1 pricing (checked
  2026-12-12) counts rows scanned and gives Workers Free accounts 5 million rows read a day. So
  about ten such reports (four before) use the whole Free allowance of the deployment. On Workers
  Paid, the first 25 billion rows a month are included and then cost $0.001 per million, about
  $0.0006 for one report. The owner charge of 20 units for a 31-day report with comparison allows
  at most 250 a day, which is about 140 million rows. The figures statement's rows still grow with
  the owner's records; only daily rollups, which need a write path and a migration, would make them
  grow with days instead.
- **Latency:** about 0.5 s of SQL for a 31-day report on local D1. Hosted D1 adds a network round
  trip per call (10 to 11 calls), which this run does not measure.

## Addendum: health snapshot and Attention Inbox

Added under the same flag, envelope, rate limit and sealed cursors; no existing tool or route
changed shape. It answers "what needs my attention now" from state the gateway already records,
without contacting an upstream or calling a tool.

### Health snapshot

- **One tool and one route.** `observability_get_health_snapshot` and
  `GET /api/v1/observability/health/snapshot` answer `liveness` (this process answered),
  `readiness` (its database answered), an `instance` aggregate and the owner's `functional`
  signals. `/healthz` and `server_health` remain the unauthenticated liveness probes.
- **Signals.** Each signal has a `status` (`healthy`, `degraded`, `failing`, `unknown`,
  `disabled`), an `observedAt` freshness time and a gateway-written `reason`. A read that fails is
  `unknown` and a feature that is off is `disabled`; neither counts as healthy, and the functional
  status is the worst signal that is not disabled. The owner's signals are connections (status and
  refresh failures, as `server_health` and `mcp_diagnose` see them), auth (rejected credentials and
  OAuth grants that cannot renew themselves, decrypted in memory only to read their expiry),
  catalog drift (quarantined tools), catalog refresh freshness, approvals, jobs, MCP Events
  deliveries, artifact quota and rate limits.
- **Operator aggregate.** The `instance` section reports the database, audit recording, the OTLP
  exporter, local trace recording and the scheduler as status, coarse time and reason only: no
  counts, no other owner's ids and no time finer than the minute, since any `observability:read`
  caller reads it. The scheduler is always `unknown`, because the gateway keeps no record of
  scheduled runs; the owner's `catalogRefresh` signal shows whether the runs keep that owner's
  catalogs current.

### Attention Inbox

- **Migration `0021_attention_incidents`** adds `attention_incidents`: one row per condition,
  unique per owner and fingerprint (rule, resource type and resource id), with severity, status
  (`open`, `acknowledged`, `resolved`), first and last seen, acknowledgement, resolution
  (`recovered`, `manual`, `disabled`, `resource_removed`) and a reopen count. An incident's id is
  derived from its owner and fingerprint, so two evaluations that insert it concurrently agree. `detail` holds gateway-written text,
  evidence (the owner's related audit record ids, a trace id and Audit Explorer filters) and a
  suggested next step: a link or command naming an existing route or tool, never run by the
  gateway. No upstream text, argument or credential is stored. Index `(owner, last_seen_at)`.
- **Rules.** `connection_failure`, `auth_stale`, `auth_expiring`, `schema_drift`,
  `approval_waiting` (after 5 minutes), `job_stuck` (no live lease for a whole lease),
  `job_failed` and `event_delivery_failure` (dead letters or retries, per subscription) over the
  last 24 hours, `artifact_quota` (90% of the count or size), `rate_limited` (a window still
  refusing) and `exporter_failure`. Each is raised only from a signal the gateway already records.
  Repeated failures of one resource update its one incident, so a duplicate event delivery never
  adds a second.
- **Evaluation on read.** The snapshot and the first page of `observability_list_incidents`
  (`GET /api/v1/observability/incidents`) evaluate the owner's inbox: one read of the stored
  incidents, about ten bounded owner-filtered reads, then one batch of only the changes. A
  condition that holds opens its incident or reopens a resolved one; one that cleared resolves as
  `recovered`; a feature turned off resolves its incidents as `disabled`, a connection the owner
  disabled as `disabled` and one the owner deleted as `resource_removed`; a source that could not
  be read leaves its incidents as they are and is listed in `attention.unevaluated`, and an
  unreadable catalog refresh state leaves refresh-failure incidents alone and reports
  `connections` as `unknown`. The exporter is process-wide and kept in memory, so only a process
  whose own latest export outcome is at most 5 minutes old opens, keeps or recovers its incident,
  and an outcome no newer than what the incident records (its failure time, or for a resolved
  incident the time the clear that resolved it was observed, kept in its detail) neither recovers
  nor reopens it: isolates holding different outcomes do not flap it, and a failure newer than that
  clear re-opens the incident even when it is read after the resolution.
- **Bounds.** At most 40 rows written per evaluation (recoveries first, refreshes of `lastSeenAt`
  every 5 minutes last), 100 active incidents per owner (`truncated` reports more), and 100
  resolved incidents kept for 30 days, pruned in the same batch. Every statement of an evaluation
  binds well under D1's 100 parameters: pending conditions that cleared are deleted in chunks of 49
  fingerprints, and a test asserts the bound. The scheduled path gains no
  query: the cron budget constants and `SCHEDULED_CONNECTION_QUERIES` are unchanged, and a test
  asserts that a scheduled run never touches the table.
- **Cursor purpose.** Inbox page cursors are sealed under `observability.incidents.page`, bound to
  the owner and filters.

### Acknowledge and resolve

`POST /api/v1/observability/incidents/{id}/acknowledge` and `/resolve` are the only changes under
the prefix. Acknowledging keeps an incident until its condition clears; resolving closes it, and
it reopens at the next evaluation if the condition still holds.

- **Scope: `mcp:manage`, never `observability:read`.** Hiding an alert changes what the owner is
  shown, so it is a management change like every other: `mcp:manage`, refused with
  `separation_of_duties` when the token also holds `mcp:invoke` (an agent must not silence the
  alerts about its own calls), charged to `api_mutation`. `observability:read` stays read-only.
- **Person only.** Only a person signed in directly may change an incident, refused otherwise with
  `principal_not_allowed` and audited. Only such a person holds `observability:read`, so no other
  principal has incidents, and a delegated actor is the agent the alerts may be about.
- **Durable audit.** Each change commits with its `gateway.observability.incident.acknowledge` or
  `.resolve` record through `recordWithChange`, guarded on the exact status read before the change,
  so the audited `from` is the state the change left; when they cannot commit together nothing
  changes and the answer is `503 audit_unavailable`. The answer is the row as written. A
  concurrent change that moved the incident first, or a change out of order (acknowledging an
  acknowledged incident, resolving a resolved one), is `409 invalid_transition`.
- **No MCP write tool.** The tools only read; no MCP tool manages the gateway, and
  `observability_get_incident` names the REST change instead.

### Gaps

- **Entitlement expiry.** The gateway records no owner entitlement with an expiry it could observe
  (enterprise grants are short-lived tokens, not entitlements), so no entitlement rule is raised.
- **Scheduler health.** Reported as `unknown`, not inferred; persisting scheduled run state would
  add queries to the scheduled path.
- **Quiet owners.** An inbox is evaluated only when its owner reads it, so an incident's
  `lastSeenAt` and recovery reflect the owner's last read, and nothing notifies an owner who does
  not look. Notification belongs to a later increment.
- **Resources and prompts.** Drift is reported for quarantined tools; quarantined resources and
  prompts are not yet rules.

## Addendum: Attention Inbox rule settings and notifications

The inbox evaluation of the addendum above, tuned per owner and optionally notified through the MCP
Events webhook gateway ([ADR 0015](0015-mcp-events-webhook-gateway.md)). No route or tool changed
shape; three routes, one tool and one event type were added.

- **Rule settings.** Migration `0023_attention_rule_settings` adds `attention_rule_settings`, at
  most one row per owner and rule, absent while every value is the default
  ([`attention-settings.ts`](../../packages/core/src/modules/gateway/attention-settings.ts)):
  - a **threshold** for the rules that have one: `approval_waiting` (minutes waiting, default 5),
    `auth_expiring` (hours before expiry, default 24) and `artifact_quota` (percent of the quota,
    default 90), each bounded;
  - a **sustained window** (at most a day): a condition opens its incident only after it held that
    long. `attention_pending`, in the same migration, remembers since when, at most one row per
    owner and fingerprint, deleted when the condition clears or its incident opens;
  - **minimum samples** (at most 1000) for the rules that count items (refresh failures,
    quarantined tools, waiting approvals, stuck or failed jobs, failing deliveries, refused
    requests): a finding with fewer items behind it is treated as unobserved, neither raised nor
    recovered;
  - a **severity override**, a **cooldown** (at most 7 days) that keeps a resolved incident from
    re-opening, a **snooze** (at most 30 days) during which no incident of the rule opens or
    re-opens and none is notified, and **notify** (on by default).
- **Routes and tool.** `GET /api/v1/observability/attention/rules` and `/rules/{rule}` read the
  settings with defaults filled in (`observability:read`; MCP twin
  `observability_list_attention_rules`). `PATCH /rules/{rule}` changes the named settings only; null
  restores a default. A setting the rule does not support is `400 invalid_setting`.
- **Changes are management changes.** Like acknowledging an incident, a change hides or delays what
  the owner is shown: `mcp:manage` without `mcp:invoke`, a person signed in directly only
  (`principal_not_allowed`, audited), charged to `api_mutation`, and committed with its
  `gateway.observability.attention_rule.update` record through `recordWithChange` or not at all
  (`503 audit_unavailable`). No MCP tool changes a rule.
- **Settings unreadable.** An evaluation that cannot read the owner's settings reports the signals
  with the defaults, lists every rule in `attention.unevaluated` and writes nothing, so it never
  opens or notifies what the owner snoozed or muted.
- **Notifications through the existing webhook gateway.** With `MCP_EVENTS_ENABLED`, an evaluation
  that opens or re-opens an incident of a rule with notify on adds an `attention.incident.opened`
  event to its own batch through the existing outbox: the owner's active subscriptions to that type
  receive it, signed, retried, dead-lettered and diagnosed like every event, with an immediate
  attempt after the commit. No broker, queue or delivery path is added. The data is identifiers and
  types only (incident id, rule, severity, resource type and id, reopen count), never titles or
  facts. The event id covers the incident, the generation of its row (when it was first seen) and
  its reopen count, and the event's guard requires the incident to have committed open with that
  generation and count, so concurrent evaluations record it once, a later read of the same open
  incident records nothing, and an incident pruned and raised again (same derived id, reopen count
  0) gets a new event id instead of repeating one a receiver has already seen.
- **Volume and loops.** The guard also requires fewer than 20 such events of the owner in the last
  hour; more incidents still open, silently. Migration `0024_observability_indexes` adds (among
  its owner-first indexes) the `event_outbox (owner, type, occurred_at)` index that this count reads, so it covers only the
  owner's own events. The existing per-subscription pending cap applies on
  top. `event_delivery_failure` is never notified (`notify` cannot be turned on for it): a failing
  endpoint would otherwise raise an incident whose notice fails at the same endpoint. Cooldown and
  snooze also bound how often one condition can notify.
- **Disabled means silent.** With MCP Events off no outbox hook is installed: nothing is recorded or
  sent, whatever the settings say.
- **No cron query.** Settings, pending rows and notices are read and written only on the owner's
  read. The scheduled delivery run drains the new event with its existing claim and load queries,
  and the load query checks that an `attention.incident.opened` subject is still visible by reading
  `attention_incidents` inside that same query. A scheduled run therefore adds no query: the cron
  budget constants are unchanged, and a test asserts that a run reads no Attention Inbox table
  outside that load query, and that a due delivery costs the same number of queries as before.

### Gaps

- **Per-incident snooze.** Snooze and cooldown are set per rule, not per incident or resource.
- **Resolution notices.** Only openings are notified; a recovery is visible in the inbox only.

## Addendum: diagnostics export and sharing

A person can take their own diagnostics out of the gateway, as a file or as a read-only share with
named people on the same gateway. Records come from the explorers' own queries, already scrubbed
and neutralized, so an export or share holds exactly what the person could read: never recorded
payloads, tool arguments, results, prompts or credentials. That is stricter than "excluded by
default": no option includes them.

### Decisions

- **Export rights are separate from view rights.** The staging authorization server advertises
  `mcp:manage` and `observability:read` but no `observability:export`, so a new scope would leave
  every instance unable to export. Exporting, sharing and revoking therefore need **both**
  `mcp:manage` and `observability:read` (the gate checks both on `POST /exports` and `/shares*`
  and names both in its `insufficient_scope` challenge), are refused with `separation_of_duties`
  for a token that also holds `mcp:invoke`, charged to `api_mutation`, and allowed only to a
  person signed in directly (`principal_not_allowed`, audited, otherwise). A read-only dashboard
  token can view but not export; an agent token can do neither. A dedicated
  `observability:export` scope is later work.
- **No human approval step.** Only the person themselves, signed in directly, can export or share,
  never an agent acting for them, so the trusted approval service (which exists for agent-initiated
  actions) adds nothing here.
- **Cost-proportional rate limits.** On top of `api_mutation`, an export or share is charged to the
  owner's `observability_query` bucket: 2 units per started day of an audit window (a 7-day window
  costs 14) and 2 for traces, whose per-owner cap bounds every read.
- **Bounded output.** Windows are at most 7 days. Up to 500 records are answered inline as JSON or
  CSV text. A larger audit window, with artifacts enabled, becomes an `observability_export` job
  that reads at most 5,000 records in 1,000-record pages and writes one artifact (24 hours,
  owner's quota, size limit, content inspection and download intents unchanged,
  [ADR 0017](0017-artifact-gateway.md)); the job's result names the artifact. Export and share
  artifacts are marked `origin: diagnostics`: the artifact API and tools list, read and download
  them only for a person signed in directly with `observability:read`, so a delegated agent or a
  manager without that scope never reaches the records inside. Without artifacts the
  first 500 records are answered, marked `record_limit`. Records that do not fit the artifact size
  limit are dropped from the oldest end and marked `size_limit`; `retention` marks a window that
  starts before the retention horizon.
- **CSV safety.** The usage export's spreadsheet-safe writer moved to
  [`csv.ts`](../../packages/core/src/observability/csv.ts) and is shared: RFC 4180 quoting and a
  leading apostrophe on any cell that could start a formula.
- **Every export is audited** (`gateway.observability.export`, durable: no record, no answer).
- **Sharing model.** Recipients are 1 to 10 token subjects, never the owner. They are not looked
  up, so the answer never tells the caller which subjects use the gateway; only a person signed in
  directly as a named subject, holding `observability:read`, can read the share. A share freezes a snapshot of at most 200
  records as a JSON artifact of the owner, expiring with the share (5 minutes to 7 days, default
  24 hours); recipients read that snapshot, never a live query, so a share cannot widen with time.
  At most 20 shares are active per owner. Creating (`.share.create`, naming the recipients),
  revoking (`.share.revoke`) and every recipient read (`.share.access`, naming the recipient, in
  the owner's trail) commit with their durable audit record or not at all. A revoked or expired
  share reads as `404` for a recipient; its owner still lists it for 7 days. Revoking removes the
  snapshot artifact.
- **Storage.** Migration `0025_diagnostic_shares` adds `diagnostic_shares` and
  `diagnostic_share_recipients`, owner-first indexed; ended shares are pruned 25 at a time on the
  next share creation, never on the scheduled path.
- **Surface.** REST: `POST /api/v1/observability/exports`, `POST /shares`, `GET /shares`,
  `GET /shares/{id}`, `POST /shares/{id}/revoke`. MCP: only reads, `observability_list_shares` and
  `observability_get_share`; no MCP tool exports, creates or revokes.
- **No cron query.** Export jobs take a single attempt, so the scheduled run's bounded job recovery
  (which only takes jobs before their last attempt) never selects one; an interrupted export is not
  retried and the owner exports again. The scheduled budget constants are unchanged.

### Gaps

- **Console UI.** The web console has no export or share screen yet; the REST routes are ready for
  it.
- **Dedicated scope.** `observability:export` waits for the authorization server to advertise it.
- **Shares are small.** A share holds at most 200 records and is not built from a large export
  job; share a narrower window instead.
- **Recipients are not checked.** A mistyped subject makes a share nobody can read; the owner sees
  the recipients in the share and can revoke it. The existence check was dropped because it told
  the caller which subjects use the gateway.
- **Snapshot removal by the owner.** Deleting the snapshot artifact through the artifact API ends
  recipients' access (`410 share_unavailable`) without revoking the share.

## Addendum: usage cost attribution and separate telemetry controls

The second usage increment, under the same flag, scope, rate limit, charge and sealed cursors. No
route or tool was added and no field was removed; the usage answers, the dictionary and the controls
view gained fields and enum values, which the dictionary's compatibility rule allows, so `usage/v1`
stays at version 1. No migration, no stored rollup and no write on any request.

Compatibility notes for strict clients: `cost.status` gained the value `estimate`, and `cost.amount`,
`cost.currency`, `cost.basis` and `cost.rateVersion` are non-null once a rate card is set. The CSV
export keeps its first `cost,cost.attributed` row and adds `cost.status`, `cost.currency`, one row
per rate and a `cost.provider` row. A client that rejects unknown enum values or rows must accept
these before an operator sets `USAGE_RATE_CARD`.

### Cost attribution

- **Operator rate card.** `USAGE_RATE_CARD` (off by default) is JSON with an ISO 4217 `currency`, a
  `version` label and unit `rates` for figures the gateway measures per owner: tool calls attempted
  and executed, jobs created, MCP Events deliveries delivered and dead, artifacts created and their
  bytes, audit records and stored trace bytes ([`usage-cost.ts`](../../packages/core/src/observability/usage-cost.ts)).
  Requests (only sampled traces exist) and OTLP export (counted per process across every owner) are
  not measured per owner, so startup refuses a card that prices them, as it refuses malformed cards
  and rates outside 0 to 1,000,000.
- **Estimate, never a bill.** With a card, `cost` is `status: "estimate"`, `basis: "estimate"`, the
  card's currency and `rateVersion`, one line per rate (quantity, unit rate, amount) and
  `complete: false` whenever a priced figure may miss activity (artifacts and jobs expire, audit is
  best effort), so the amount is a lower bound. A priced figure that is unavailable has a null
  amount; with none measured, cost stays `unknown`. `cost.infrastructure_estimate` carries the same
  amount with availability `estimated` and provenance `rate_card`; without a card it is null with
  coverage `not_configured`. Amounts are rounded to 12 significant digits so float noise never
  shows.
- **Provider cost stays unknown.** An audit of the gateway found no upstream result field, audit
  detail, trace attribute or Decision Layer record carrying token counts, model or billed amount,
  and the gateway makes no model call. `tokens.input`, `tokens.output`, `tokens.cache` and
  `tokens.reasoning` are therefore unavailable, `cost.providerUsage` is always `unknown`, and
  `cost.attributed` (measured or billed cost) stays null. Nothing is inferred.
- **Overhead.** `overhead.audit_records` (every audit and diagnostic record of the owner in the
  window, from the existing summary pass) and `overhead.stored_trace_bytes` (the byte length of the
  owner's stored span lists, a column added to the existing trace read) measure the storage the
  audit and local traces add, with no new statement: a report is still at most 8 statements.
  Instrumentation time and OTLP export volume are unavailable: the gateway does not time its own
  instrumentation, and the exporter counts per process across owners and keeps nothing durable.
- **Cost per accepted task** (`cost.per_accepted_task`) is unavailable until authoritative task
  acceptance exists (Project Tasks).

### Coverage honesty

Every measure now states its `freshness` and a `coverage` kind: `complete` (0 means none happened),
`lower_bound` (records can be dropped or removed; 0 means none recorded), `sample`, `estimate`, or
`none` (always null, never 0), and an unavailable measure's caveats say why. A test checks the
kinds against availability and that every lower bound names a caveat, and the
[usage data dictionary](../usage-data-dictionary.md) lists both per measure. Decision Layer
`routing.decisions` and `routing.fallbacks` are listed as unavailable: this gateway has no Decision
Layer and receives no routing records.

### Three separate controls

1. **Security audit and local diagnostics**, always on. Their retention and quotas are now set
   individually in the environment: `AUDIT_RETENTION_DAYS` (1 to 3650, default 90) and
   `DIAGNOSTIC_RETENTION_DAYS` (1 to the audit retention, default 7) feed the existing module
   retention, so the scheduled purge, `purgeExpired`, every observability answer and the usage
   coverage read the same windows; a `createGatewayModule` option still wins.
   `LOCAL_TRACE_RETENTION_DAYS` (1 to 7) and `LOCAL_TRACE_MAX_PER_OWNER` (1 to 250) can only
   shorten or shrink the trace defaults, enforced by each trace write; usage figures count only traces
   inside the retention, since an expired one lingers until the next write. The purge runs the same
   statements with different cutoffs, so the cron path gains no query and its budget constants are
   unchanged. `localDiagnostics.settings` lists each setting with its value, default and bounds.
2. **OTLP export** (#62) is reflected unchanged, plus `enabled` when any signal exports.
3. **First-party product analytics contribution**, off by default and never enabled implicitly.
   `PRODUCT_ANALYTICS_OPT_IN=true` is the explicit, per-deployment operator opt-in. No first-party
   receiver exists and none was invented, so even an opted-in instance collects, queues and sends
   nothing: the view reports `enabled: false`, `receiver: null`, `outboundCalls: false` and
   `reason` (`not_opted_in` or `no_receiver`), with a `preview` of the exact payload
   ([`product-analytics.ts`](../../packages/core/src/observability/product-analytics.ts)).
   `product-analytics/v1` holds a UTC week, a plain release version (else `other`), feature
   switches and buckets of instance-wide weekly volume; no ids, names, hosts, settings,
   arguments, exact counts or timestamps, and no stable cross-instance id. The buckets are null in
   every preview and never computed: they are instance-wide, which no `observability:read` answer
   may show. A per-user opt-in is not needed while the payload holds nothing per user. No sender
   object exists either: with no destination it would have nothing to do, so the guarantee is
   tested end to end instead, with the gateway run opted in and out and every outbound request
   recorded.

`costAttribution` shows the rate card in force. Settings stay operator environment only and take
effect on restart or redeploy; no route or tool changes them, so no audited write path is added.

### Gaps

- **Product analytics receiver.** Sending waits for a privacy review that decides whether a
  receiver is needed and, if so, its destination, retention, deletion and rate limit; it lands as a
  reviewed code change, never a setting.
- **Per-request totals.** Requests are still not counted per request, so they cannot be priced.
- **OTLP export and collector cost** are not attributable per owner; the collector bills the
  operator directly.
- **Provider tokens and Decision Layer measures** wait for an authoritative source
  ([#131](https://github.com/bestagentkits/agentkit-mcp/issues/131)).
- **Cost per accepted task** waits for Project Tasks acceptance evidence.
- **Settings UI, admin write API and CLI** are not part of this increment; the Dashboard and the
  `ak` CLI read the same view.
- **31-day D1 benchmark:** recorded in the [usage analytics addendum](#31-day-d1-benchmark).

## Addendum: tenant and operator views

Two views beside the person's own: an enterprise tenant admin's view of what an organization they
registered ([ADR 0018](0018-enterprise-managed-authorization.md)) did for its linked members, and an
instance operator's view of instance-wide totals and process health. Each has its own scope, routes
and tools; neither is mixed into the person's view, whose answers, tools and routes are unchanged.
Both are read only, reuse the person view's query service, and need no migration.

### Decisions

1. **Own scopes.** `observability:tenant` and `observability:operator`, neither implied by nor
   implying `observability:read` or `mcp:manage`. Both are person-only scopes
   ([`principal.ts`](../../packages/core/src/auth/principal.ts) `PERSON_ONLY_SCOPES`): narrowed away
   from delegated actors, and never in the service or enterprise principals' scope sets. The gateway
   accepts them only from a token it verified for this resource, like every other scope.
2. **Off unless the instance names the reader.** The tenant view is served only with
   `OBSERVABILITY_ENABLED` and `EMA_ENABLED`, and reads only for an admin named in
   `EMA_ADMIN_SUBJECTS`; the operator view is served only with `OBSERVABILITY_ENABLED` and the new
   `OBSERVABILITY_OPERATOR_SUBJECTS` (1 to 20 AgentKit user ids, refused with `AUTH_MODE=disabled`).
   A view that is not served registers no tool, leaves its scope out of `scopes_supported` and
   capabilities, and answers `404 view_disabled` on every path without reading the token; with
   observability off, the existing `404 observability_disabled` answers these paths too.
3. **Gate order.** Authentication (`401`), the view's scope (`403 insufficient_scope` naming it),
   one `observability_query` unit (`429`), then entitlement: a person signed in directly whose
   subject the instance names for the view, else `403 principal_not_allowed`, audited as
   `gateway.observability.tenant.query` or `gateway.observability.operator.query` with outcome
   `denied`. Charging before entitlement makes probing cost the prober. Only `GET` and `HEAD` are
   served; every answer carries `Cache-Control: no-store`. The MCP tools follow the same order and
   are listed by scope and configuration, with entitlement checked on each call.
4. **Tenant rows.** `GET /api/v1/observability/tenant/{orgId}/overview` and `/audit`
   (`observability_tenant_get_overview`, `observability_tenant_search_audit`) read the organization
   only when the caller registered it (`ema_orgs.owner`); any other id, a missing or malformed one
   answers the same `404 not_found`. They select audit rows whose `enterprise` label names the
   organization (`org:<id>/...`) for subjects with an `active` link to it now. A member's activity
   outside the organization carries no organization label and is never selected, a pending link is
   never shown, and a member who unlinks leaves the view, history included. The overview adds the
   organization's active and pending link counts, outcomes, the 10 most frequent error groups and the
   5 latest failures; the audit search is the Audit Explorer with its filters, redaction, windows and
   pages.
5. **Operator aggregates only.** `GET /api/v1/observability/operator/overview` and `/health`
   (`observability_operator_get_overview`, `observability_operator_get_health`) answer outcomes of
   every owner, the number of active owners (people signed in directly or through a delegated agent; service clients, the scheduler and enterprise rows are not counted), the 10 most frequent error groups without sample record
   ids, connection health counts, pending approvals, failed jobs and MCP Events deliveries by status,
   and this process's exact exporter health per signal (with drop counts), local trace recorder
   counts and dropped audit records. Never a record, record id, subject or owner. There is no
   operator audit search.
6. **Where instance-wide figures appear.** The operator view is the only surface that answers
   instance-wide aggregates and exact per-process counts and activity times, and only to named
   operators. The tenant view answers only its organization's rows; the person view answers only the
   caller's own; its `recording` section and the trace recorder's start time are rounded (counts
   down to 0 or a power of ten, times down to the hour), so exact process figures reach only named
   operators (see the threat model).
7. **Shared query service.** The person view's `summarize`, `errors` and `searchAudit` take an
   audit scope (a `WHERE` fragment, its bound values and the cursor owner) instead of one owner,
   so the views share its windows, filters, redaction, cursors and bounds. Person cursors are sealed to a namespaced owner (`observability-person:<subject>`), so no subject can collide with a view's cursor owner
   ([`query-service.ts`](../../packages/core/src/observability/query-service.ts),
   [`scoped-query.ts`](../../packages/core/src/observability/scoped-query.ts)). A person's scope is
   still their subject alone.
8. **Constant bound values.** Members are read by a subquery on `ema_links`, never bound as a
   list, so a tenant statement binds the same three values for one member or a thousand and stays
   far below D1's 100-parameter limit; a test pages a 150-member organization and checks every
   statement's bound values.
9. **Cursors per view.** Tenant Audit Explorer cursors are sealed to the view, the organization and
   the admin, so one opens neither in the person view, for another organization nor for another
   admin (`invalid_cursor`).
10. **Budgets.** A tenant overview is the organization lookup plus 4 reads, a tenant audit page the
    lookup plus 1, an operator overview 7 and operator health 1; all are window-bound (at most 7
    days) except the current counts of links, connections and pending approvals. Nothing runs on the
    scheduled path and the scheduled budget constants are unchanged.

### Permission matrix of the views

| Caller                                                           | Tenant view                 | Operator view                  |
| ---------------------------------------------------------------- | --------------------------- | ------------------------------ |
| Instance not serving the view                                    | `404 view_disabled`         | `404 view_disabled`            |
| No token                                                         | `401 invalid_token`         | `401 invalid_token`            |
| Person without the view's scope (even with `observability:read`) | `403 insufficient_scope`    | `403 insufficient_scope`       |
| Delegated actor, service client, enterprise client               | `403 insufficient_scope`    | `403 insufficient_scope`       |
| Person with the scope, not named for the view                    | `403 principal_not_allowed` | `403 principal_not_allowed`    |
| Named admin, organization they registered                        | its active members' rows    | n/a                            |
| Named admin, any other organization                              | `404 not_found`             | n/a                            |
| Named operator                                                   | n/a                         | instance aggregates and health |

### Gaps

- **Authorization server.** ak-web must register `observability:tenant` and
  `observability:operator` for gateway resources (person consent only, never for service clients or
  enterprise grants) before an instance serves either view. Proposed consent text: tenant, "Read
  diagnostics of enterprise organizations you administer on this gateway: what each organization's
  access did for its linked members."; operator, "Read instance-wide diagnostic totals and health of
  this gateway you operate."
- **Person view recording counters.** The person view's `recording` section now rounds its
  per-process dropped-record counters down to 0 or a power of ten and its start time down to the
  hour, so exact process figures reach only named operators. The field names and types are
  unchanged.
- **Successful reads are not audited.** As for the person view, only refusals are recorded, so a
  member cannot see when an admin read their organization's activity; a member-visible access log
  needs its own design.
- **No operator audit search.** Operators read aggregates only; finding one owner's records stays
  with that owner or the database.
- **Console and CLI.** The web console has no tenant or operator page, and the `ak` CLI has no
  commands for them yet; the REST routes are ready for both.
- **Open: the D1 benchmark.** An operator overview scans every owner's audit rows of the window,
  which grows with instance volume and has not been benchmarked on D1. Its pending-approval and
  failed-job counts use the indexes of migration `0027_operator_view_indexes`.

## Consequences

- A person or their agent, signed in as that person, can diagnose failures, refusals and connection
  trouble from their own data without database access or a collector, and a dashboard and the `ak`
  CLI can build on the same envelope.
- The audit log becomes a read surface, so what the gateway writes into audit detail is now
  visible to the owner; detail must stay ids and codes, never arguments, results or credentials,
  as it already is, and the scrubber on read is a second line of defense.
- Deploy order matters: an instance may set `OBSERVABILITY_ENABLED` only after its authorization
  server issues the scope ([auth contract open items](../auth-contract.md#open-items)).
