# Usage data dictionary (`usage/v1`, version 1)

The usage answers of the observability surface (`observability_get_usage`, `GET
/api/v1/observability/usage` and their drilldown and export twins) name each figure by a measure
id. The typed source of truth is
[`usage-dictionary.ts`](../packages/core/src/observability/usage-dictionary.ts), which
`observability_get_usage_dictionary` and `GET /api/v1/observability/usage/dictionary` serve with its
caveats. A test fails when a measure there is missing from this page. The design rationale and gaps
are in the [ADR 0019 addendum](adr/0019-hybrid-observability-diagnostics.md#addendum-usage-analytics-and-telemetry-controls).

## How to read a figure

| Field          | Meaning                                                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value`        | The number, or `null` when the gateway does not record it. `null` is never written as 0                                                                                                           |
| `unit`         | `count`, `ratio` (0 to 1), `ms`, `bytes` or `currency`                                                                                                                                            |
| `availability` | `measured` (a complete record of your activity), `sampled` (a lower bound from sampled records), `unavailable`                                                                                    |
| `provenance`   | The table it is read from: `audit_events`, `trace_summaries`, `jobs`, `event_deliveries`, `artifacts`, or `none`                                                                                  |
| `freshness`    | `live` (written while the request is served), `after_response` (local traces, written just after), `not_applicable`                                                                               |
| `coverage`     | `complete`, and `reasons`: `sampled`, `retention` (window before the retention horizon), `expires` (rows removed with the object), `capped`, `feature_off`, `not_recorded`, `insufficient_sample` |
| `denominator`  | For a rate, the measure it divides by                                                                                                                                                             |
| `sampleSize`   | For a percentile, the observations behind it                                                                                                                                                      |

## Measures

| Measure                          | Unit     | Counts                          | Denominator             | Source           | Availability |
| -------------------------------- | -------- | ------------------------------- | ----------------------- | ---------------- | ------------ |
| `requests.total`                 | count    | request                         |                         | none             | unavailable  |
| `requests.stored_traces`         | count    | stored request trace            |                         | trace_summaries  | sampled      |
| `tools.search.stored_traces`     | count    | stored `mcp_search_tools` call  |                         | trace_summaries  | sampled      |
| `tools.inspect.stored_traces`    | count    | stored `mcp_get_tool` call      |                         | trace_summaries  | sampled      |
| `tools.invoke.attempted`         | count    | tool call attempt               |                         | audit_events     | measured     |
| `tools.invoke.attempted.meta`    | count    | attempt through `mcp_call_tool` |                         | audit_events     | measured     |
| `tools.invoke.attempted.direct`  | count    | attempt through a direct tool   |                         | audit_events     | measured     |
| `tools.invoke.executed`          | count    | attempt dispatched upstream     |                         | audit_events     | measured     |
| `tools.invoke.succeeded`         | count    | executed call, no error result  |                         | audit_events     | measured     |
| `tools.invoke.tool_error`        | count    | executed call, error result     |                         | audit_events     | measured     |
| `tools.invoke.failed`            | count    | executed call, no usable answer |                         | audit_events     | measured     |
| `tools.invoke.outcome_unknown`   | count    | failed call that may have run   |                         | audit_events     | measured     |
| `tools.invoke.denied`            | count    | attempt refused before running  |                         | audit_events     | measured     |
| `tools.invoke.approval_required` | count    | attempt held for approval       |                         | audit_events     | measured     |
| `tools.invoke.success_rate`      | ratio    |                                 | `tools.invoke.executed` | audit_events     | measured     |
| `tools.invoke.upstream_ms.p50`   | ms       |                                 |                         | audit_events     | measured     |
| `tools.invoke.upstream_ms.p95`   | ms       |                                 |                         | audit_events     | measured     |
| `tools.invoke.upstream_ms.p99`   | ms       |                                 |                         | audit_events     | measured     |
| `approvals.approved`             | count    | approval decision               |                         | audit_events     | measured     |
| `approvals.denied`               | count    | approval decision               |                         | audit_events     | measured     |
| `approvals.executed`             | count    | consumed approval               |                         | audit_events     | measured     |
| `tasks.accepted`                 | count    | accepted task                   |                         | none             | unavailable  |
| `audit.errors`                   | count    | audit record                    |                         | audit_events     | measured     |
| `audit.denials`                  | count    | audit record                    |                         | audit_events     | measured     |
| `skills.library_changes`         | count    | skill library change            |                         | audit_events     | measured     |
| `cache.hits`                     | count    | cache hit                       |                         | none             | unavailable  |
| `jobs.created`                   | count    | durable job                     |                         | jobs             | measured     |
| `jobs.completed`                 | count    | durable job                     |                         | jobs             | measured     |
| `jobs.failed`                    | count    | durable job                     |                         | jobs             | measured     |
| `jobs.cancelled`                 | count    | durable job                     |                         | jobs             | measured     |
| `events.deliveries.delivered`    | count    | webhook delivery                |                         | event_deliveries | measured     |
| `events.deliveries.dead`         | count    | webhook delivery                |                         | event_deliveries | measured     |
| `artifacts.created`              | count    | artifact                        |                         | artifacts        | measured     |
| `artifacts.bytes`                | bytes    | byte (declared size)            |                         | artifacts        | measured     |
| `cost.attributed`                | currency |                                 |                         | none             | unavailable  |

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
- **Unavailable is not zero.** `requests.total`, `tasks.accepted`, `cache.hits` (the gateway keeps
  no response cache) and `cost.attributed` are always `null`; sampled and feature-gated figures are
  `null` while their feature is off.

## Cost

Cost is attributed only from measured provider usage or documented rates. Neither exists in the
gateway today, so every report answers `cost.status: "unknown"` with null amount, currency, basis
and rate version. The gateway itself makes no model calls.

## Telemetry controls

`observability_get_telemetry_controls` and `GET /api/v1/observability/telemetry/controls` show:

1. **Local diagnostics and security audit**: always on, with audit and diagnostic retention and the
   local trace quota (operator environment and module options).
2. **OTLP export**: per signal (`OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER`,
   `OTEL_LOGS_EXPORTER`), off when unset, with the collector host and per-process health only.
3. **Product analytics**: off and absent. There is no receiver, no collection and no outbound call
   to any analytics collector, on fresh installs, upgrades and self-hosted instances alike, and no
   setting turns it on.

No route or tool changes these settings.

## Never read

Usage reads only the fields the event catalog lists. It never reads tool arguments or results,
recorded audit payloads, prompts, resources or skill bodies, credentials, tokens or headers, and
never other owners' records or instance-wide volume.
