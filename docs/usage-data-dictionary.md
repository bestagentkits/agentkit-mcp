# Usage data dictionary (`usage/v1`, version 1)

The usage answers of the observability surface (`observability_get_usage`, `GET
/api/v1/observability/usage` and their drilldown and export twins) name each figure by a measure
id. The typed source of truth is
[`usage-dictionary.ts`](../packages/core/src/observability/usage-dictionary.ts), which
`observability_get_usage_dictionary` and `GET /api/v1/observability/usage/dictionary` serve with its
caveats. A test fails when a measure there is missing from this page. The design rationale and gaps
are in the ADR 0019 addenda on [usage analytics](adr/0019-hybrid-observability-diagnostics.md#addendum-usage-analytics-and-telemetry-controls)
and [cost attribution and telemetry controls](adr/0019-hybrid-observability-diagnostics.md#addendum-usage-cost-attribution-and-separate-telemetry-controls).

## How to read a figure

| Field          | Meaning                                                                                                                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value`        | The number, or `null` when the gateway does not record it. `null` is never written as 0                                                                                                                                            |
| `unit`         | `count`, `ratio` (0 to 1), `ms`, `bytes` or `currency`                                                                                                                                                                             |
| `availability` | `measured` (a complete record of your activity), `sampled` (a lower bound from sampled records), `estimated` (priced with the operator rate card, never billed), `unavailable`                                                     |
| `provenance`   | The table it is read from: `audit_events`, `trace_summaries`, `jobs`, `event_deliveries`, `artifacts`; `rate_card` for the cost estimate; or `none`                                                                                |
| `freshness`    | `live` (written while the request is served), `after_response` (local traces, written just after), `not_applicable`                                                                                                                |
| `coverage`     | `complete`, and `reasons`: `sampled`, `retention` (window before the retention horizon), `expires` (rows removed with the object), `capped`, `feature_off`, `not_recorded`, `insufficient_sample`, `not_configured` (no rate card) |
| `denominator`  | For a rate, the measure it divides by                                                                                                                                                                                              |
| `sampleSize`   | For a percentile, the observations behind it                                                                                                                                                                                       |

## Measures

Each measure states its source, its freshness (when its record is written) and its coverage kind,
which says what its value means and what 0 means:

| Coverage      | Meaning                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `complete`    | Every matching record kept within retention is counted; 0 means none happened                                                  |
| `lower_bound` | Records can be dropped (best effort) or removed (expiry), so a count can be lower than the activity; 0 means none was recorded |
| `sample`      | Read from sampled records, never a total; 0 means none was sampled                                                             |
| `estimate`    | Computed from measured figures and the operator rate card; null until a rate card exists                                       |
| `none`        | Not recorded at all; always null, never 0                                                                                      |

The dictionary answer also lists each measure's caveats: for an unavailable measure, why it is.

| Measure                          | Unit     | Counts                          | Denominator             | Source           | Availability | Freshness      | Coverage    |
| -------------------------------- | -------- | ------------------------------- | ----------------------- | ---------------- | ------------ | -------------- | ----------- |
| `requests.total`                 | count    | request                         |                         | none             | unavailable  | not_applicable | none        |
| `requests.stored_traces`         | count    | stored request trace            |                         | trace_summaries  | sampled      | after_response | sample      |
| `tools.search.stored_traces`     | count    | stored mcp_search_tools request |                         | trace_summaries  | sampled      | after_response | sample      |
| `tools.inspect.stored_traces`    | count    | stored mcp_get_tool request     |                         | trace_summaries  | sampled      | after_response | sample      |
| `tools.invoke.attempted`         | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.attempted.meta`    | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.attempted.direct`  | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.executed`          | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.succeeded`         | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.tool_error`        | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.failed`            | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.outcome_unknown`   | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.denied`            | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.approval_required` | count    | tool call attempt               |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.success_rate`      | ratio    |                                 | `tools.invoke.executed` | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.upstream_ms.p50`   | ms       |                                 |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.upstream_ms.p95`   | ms       |                                 |                         | audit_events     | measured     | live           | lower_bound |
| `tools.invoke.upstream_ms.p99`   | ms       |                                 |                         | audit_events     | measured     | live           | lower_bound |
| `approvals.approved`             | count    | approval decision               |                         | audit_events     | measured     | live           | complete    |
| `approvals.denied`               | count    | approval decision               |                         | audit_events     | measured     | live           | complete    |
| `approvals.executed`             | count    | consumed approval               |                         | audit_events     | measured     | live           | lower_bound |
| `tasks.accepted`                 | count    | accepted task                   |                         | none             | unavailable  | not_applicable | none        |
| `audit.errors`                   | count    | audit record                    |                         | audit_events     | measured     | live           | lower_bound |
| `audit.denials`                  | count    | audit record                    |                         | audit_events     | measured     | live           | lower_bound |
| `skills.library_changes`         | count    | skill library change            |                         | audit_events     | measured     | live           | complete    |
| `cache.hits`                     | count    | cache hit                       |                         | none             | unavailable  | not_applicable | none        |
| `jobs.created`                   | count    | durable job                     |                         | jobs             | measured     | live           | lower_bound |
| `jobs.completed`                 | count    | durable job                     |                         | jobs             | measured     | live           | lower_bound |
| `jobs.failed`                    | count    | durable job                     |                         | jobs             | measured     | live           | lower_bound |
| `jobs.cancelled`                 | count    | durable job                     |                         | jobs             | measured     | live           | lower_bound |
| `events.deliveries.delivered`    | count    | webhook delivery                |                         | event_deliveries | measured     | live           | lower_bound |
| `events.deliveries.dead`         | count    | webhook delivery                |                         | event_deliveries | measured     | live           | lower_bound |
| `artifacts.created`              | count    | artifact                        |                         | artifacts        | measured     | live           | lower_bound |
| `artifacts.bytes`                | bytes    | byte                            |                         | artifacts        | measured     | live           | lower_bound |
| `overhead.audit_records`         | count    | audit record                    |                         | audit_events     | measured     | live           | lower_bound |
| `overhead.stored_trace_bytes`    | bytes    | byte                            |                         | trace_summaries  | measured     | after_response | lower_bound |
| `overhead.instrumentation_ms`    | ms       |                                 |                         | none             | unavailable  | not_applicable | none        |
| `overhead.otlp_export`           | count    | OTLP export request             |                         | none             | unavailable  | not_applicable | none        |
| `tokens.input`                   | count    | input token                     |                         | none             | unavailable  | not_applicable | none        |
| `tokens.output`                  | count    | output token                    |                         | none             | unavailable  | not_applicable | none        |
| `tokens.cache`                   | count    | cache token                     |                         | none             | unavailable  | not_applicable | none        |
| `tokens.reasoning`               | count    | reasoning token                 |                         | none             | unavailable  | not_applicable | none        |
| `routing.decisions`              | count    | routing decision                |                         | none             | unavailable  | not_applicable | none        |
| `routing.fallbacks`              | count    | model fallback                  |                         | none             | unavailable  | not_applicable | none        |
| `cost.attributed`                | currency |                                 |                         | none             | unavailable  | not_applicable | none        |
| `cost.infrastructure_estimate`   | currency |                                 |                         | rate_card        | estimated    | live           | estimate    |
| `cost.per_accepted_task`         | currency |                                 |                         | none             | unavailable  | not_applicable | none        |

Percentiles are nearest rank over executed calls and are given only when `n * (1 - q) >= 5`: p50
with at least 10 calls, p95 with 100, p99 with 500.

## Distinctions

- **Tool success is not task acceptance.** `tools.invoke.succeeded` means the upstream answered
  without an error result. Whether the result did what the person wanted needs task evidence the
  gateway does not hold, so `tasks.accepted` is unavailable.
- **Approved is not executed.** `approvals.approved` counts decisions; `approvals.executed` counts
  approved calls that started (the approval is consumed just before the upstream call, even when
  that call then fails).
- **Attempted is not billed.** `tools.invoke.attempted` counts calls the gateway received, approval
  retries included. No billing or provider usage reaches the gateway.
- **Unavailable is not zero.** Every measure with coverage `none` is always `null`:
  `requests.total`, `tasks.accepted`, `cache.hits` (the gateway keeps no response cache), the
  instrumentation and OTLP export overhead, provider tokens, Decision Layer routing,
  `cost.attributed` and `cost.per_accepted_task`. Sampled and feature-gated figures are `null` while
  their feature is off, and the cost estimate is `null` without a rate card.
- **Estimated is not billed.** `cost.infrastructure_estimate` prices measured figures with the
  operator's rates; no bill or provider usage reaches the gateway, so nothing is reported as billed.

## Overhead

The cost of observing is reported beside the traffic it observes, where the gateway measures it:

- `overhead.audit_records`: every audit and diagnostic record written for you in the window, the
  storage the security audit and local diagnostics add.
- `overhead.stored_trace_bytes`: the byte length of your stored span lists started in the window,
  the storage local trace recording adds (only traces still kept, so a lower bound).
- `overhead.instrumentation_ms` is unavailable: the gateway does not time its own instrumentation.
- `overhead.otlp_export` is unavailable: the exporter counts per process across every owner and
  keeps nothing durable, so no owner share exists, and the collector bills the operator directly.

## Provider usage and Decision Layer

No upstream tool result and no gateway record carries authoritative token counts, model or billed
amount, and the gateway makes no model call, so `tokens.input`, `tokens.output`, `tokens.cache`
and `tokens.reasoning` are unavailable and never inferred. This gateway has no Decision Layer and
receives no routing records, so `routing.decisions` and `routing.fallbacks` are unavailable.

## Cost

Cost is attributed only from measured figures and documented rates. The operator may configure an
infrastructure rate card in `USAGE_RATE_CARD` (off by default):

```json
{
  "currency": "USD",
  "version": "2026-12",
  "rates": { "tools.invoke.executed": 0.00002, "artifacts.bytes": 0.00000002 }
}
```

A rate prices one unit of a figure the gateway measures for the owner: `tools.invoke.attempted`,
`tools.invoke.executed`, `jobs.created`, `events.deliveries.delivered`, `events.deliveries.dead`,
`artifacts.created`, `artifacts.bytes`, `overhead.audit_records` and `overhead.stored_trace_bytes`
(served as `rateableMeasures` by the dictionary). Requests are not counted per request and OTLP
export is counted per process, so neither can be priced; startup refuses a card that names them.
Rates are finite numbers from 0 to 1,000,000 in the card's ISO 4217 currency.

With a card, `cost` is `status: "estimate"`, `basis: "estimate"`, the card's `currency` and
`rateVersion` (the provenance of the estimate), one `lines` entry per rate (quantity, unit rate,
amount) and `complete: false` whenever a priced figure may leave out activity, so the amount is a
lower bound. A priced figure that is unavailable (its feature is off) has a null amount; when every
priced figure is unavailable, cost stays `unknown`. Without a card, cost is `status: "unknown"` with
null amount, currency, basis and rate version, and `cost.infrastructure_estimate` is null with
coverage `not_configured`. `providerUsage` is always `unknown`. Nothing is ever reported as billed.
Cost per accepted task waits for authoritative task acceptance (Project Tasks).

## Telemetry controls

`observability_get_telemetry_controls` and `GET /api/v1/observability/telemetry/controls` show three
separate controls, each set on its own in the operator environment:

1. **Local diagnostics and security audit**: always on. `settings` lists each retention and quota
   with the value in force, its default and its bounds: `AUDIT_RETENTION_DAYS` (default 90, 1 to
   3650), `DIAGNOSTIC_RETENTION_DAYS` (default 7, 1 to the audit retention),
   `LOCAL_TRACE_RETENTION_DAYS` (default 7, 1 to 7) and `LOCAL_TRACE_MAX_PER_OWNER` (default 250, 1
   to 250). The scheduled purge and every trace write honour them with the statements they already
   run.
2. **OTLP export**: per signal (`OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`,
   `OTEL_LOGS_EXPORTER`), off when unset, with the collector host and per-process health only.
3. **Product analytics contribution**: off by default on fresh installs, upgrades and self-hosted
   instances alike. `PRODUCT_ANALYTICS_OPT_IN=true` records the operator's explicit opt-in, but no
   first-party receiver exists, so nothing is collected, queued or sent either way
   (`enabled: false`, `receiver: null`, `outboundCalls: false`, `reason`). `preview` shows the
   contribution this deployment would make.

`costAttribution` shows the rate card in force, if any. No route or tool changes these settings.

## Product analytics payload (`product-analytics/v1`)

The exact, aggregate-only payload a contribution would hold; nothing else is ever added. The
dictionary answer serves the same list as `productAnalytics.fields`.

| Field                 | Type                                                                    | Meaning                                                                                                                     |
| --------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `schema`              | `"product-analytics/v1"`                                                | Payload version                                                                                                             |
| `week`                | `YYYY-MM-DD`                                                            | UTC Monday the week starts on; no finer time                                                                                |
| `gatewayVersion`      | string                                                                  | Release version when it is a plain release (`1.2.3`, `1.2.3-beta.4`), else `other`; never a commit                          |
| `features.<feature>`  | boolean                                                                 | Whether `observability`, `console`, `mcpApps`, `mcpEvents`, `mcpTasks`, `artifacts`, `skillLibrary` and `otlpExport` are on |
| `volume.toolCalls`    | `"0"`, `"1-9"`, `"10-99"`, `"100-999"`, `"1000-9999"`, `"10000+"`, null | Bucket of the instance-wide weekly tool call count                                                                          |
| `volume.connections`  | as above                                                                | Bucket of the instance-wide connection count                                                                                |
| `volume.activeOwners` | as above                                                                | Bucket of the instance-wide weekly active owner count                                                                       |

The volume buckets are null in every preview: they could be computed only at send time, from
instance-wide counts no observability answer may show, and nothing computes them while no receiver
exists. A contribution never holds owner, client, connection, tool, server or instance ids or any
stable cross-instance id; names, hosts, URLs or operator settings; tool arguments or results,
prompts, resources, skill bodies, source files or transcripts; error text, audit payloads,
credentials, tokens or headers; or exact counts and timestamps. A receiver can only be added by a
reviewed code change after a privacy review that names its destination, retention, deletion and
rate limit; never by configuration.

## Never read

Usage reads only the fields the event catalog lists. It never reads tool arguments or results,
recorded audit payloads, prompts, resources or skill bodies, credentials, tokens or headers, and
never other owners' records or instance-wide volume.
