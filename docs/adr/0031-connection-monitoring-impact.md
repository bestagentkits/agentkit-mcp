# ADR 0031: Connection monitoring and breaking-change impact, off by default

Status: accepted for issue #156 on 2026-12-17 by the owner-directed run that implemented it. The
feature ships **disabled** behind its own flag, `GATEWAY_MONITORING_ENABLED`, on top of the
`gateway` module. The owner may revise any decision below before an operator turns it on.

## Context

Issue #156 asks to monitor API Vault connections and flag the skills and agents a change affects.
No separate API Vault exists, so the owner decided to build it on the MCP gateway: an "API source
or connection" is an upstream MCP connection, an "operation" is a catalogued tool, and the
"version diff" is the catalog refresh with its fingerprints, drift quarantine and revision counters.

Much already existed: connection health (`GET /connections/{id}/health`), the Attention Inbox with
fingerprint deduplication and the `connection_failure`, `auth_stale`, `auth_expiring` and
`schema_drift` rules ([ADR 0019](0019-hybrid-observability-diagnostics.md#addendum-health-snapshot-and-attention-inbox)),
the scheduled refresh with stale marks and backoff, and bounded active checks (`POST .../test`:
initialize plus one `tools/list` page; `POST .../refresh`). A refresh that fails to fetch or parse
already leaves `catalog_tools` untouched and only marks the catalog stale. What was missing:

- a refresh that answers but lists no readable definition emptied the catalog, so every approved
  tool looked removed;
- removed tools raised no incident at all, and changed ones only a count (`schema_drift`), with no
  link to what depends on them;
- no view told which exposure profiles (and so agents) or skills use a broken tool;
- health did not tell an offline upstream or a never-checked connection from a failure.

## Decision

1. **Own flag.** `GATEWAY_MONITORING_ENABLED` (off by default) needs the `gateway` module and is
   refused at startup without it ([`config.ts`](../../packages/core/src/config.ts)). Off, nothing
   below is mounted, raised or enforced, and refresh, approval and quarantine behave as before.
2. **A broken tool** is an enabled tool approved by fingerprint (never a manager's hold, never a
   tool still awaiting its first approval) that the upstream no longer lists (`stale`: removed) or
   lists with another definition (`quarantined`: changed). It is derived from `catalog_tools` on
   read, so no new table or migration is needed
   ([`monitoring-impact.ts`](../../packages/core/src/modules/gateway/monitoring-impact.ts)).
3. **Fetch or parse failure is never removal.** A refresh that fails keeps the previous catalog,
   marked stale and retried with backoff. With the flag on, a tool list the upstream sent but none of
   whose definitions has a valid name also fails, as `protocol_error`, before the catalog is touched
   ([`monitoring-refresh.ts`](../../packages/core/src/modules/gateway/monitoring-refresh.ts)). An
   empty list is a real answer and is still applied.
4. **One incident per connection and change.** The new rule `breaking_change` raises one incident
   per connection with broken tools, keyed like every incident by rule and resource, so repeated
   checks update it instead of adding another; its facts carry a `changeId` over the broken tools
   and their fingerprints, the removed and changed counts, how many profiles reference or expose
   them, how many were called in the last 24 hours, `skillDependencies: "unknown"`, the impact route
   and the console review page. While it holds, the same connection's `schema_drift` is neither
   raised nor recovered, so one change is one incident. It recovers when every broken tool was
   approved at its reviewed fingerprint, came back with its approved definition, or was disabled by
   the owner ([`monitoring-signals.ts`](../../packages/core/src/modules/gateway/monitoring-signals.ts)).
   Severity is `error` when a profile names a broken tool or one was called lately, else `warning`.
5. **Impact view.** `GET /api/v1/connections/{id}/impact` (owner-scoped, `mcp:manage`) answers the
   monitored health, catalog freshness, the broken tools (at most 100, `truncated` past it), the
   profiles that pin, list or wholly expose them, the skills, the review links and the incident
   ([`monitoring-view.ts`](../../packages/core/src/modules/gateway/monitoring-view.ts)).
6. **Skills are reported as unknown.** Skill manifests declare no tool or server dependency, so
   the gateway says so explicitly instead of guessing from text.
7. **Health states.** `healthy`, `unchecked` (never checked: neither healthy nor failed),
   `unreachable` (timeout or transport failure, category `offline`, kept apart from failure),
   `auth_failed`, `credential_expired` and `credential_expiring` (an OAuth grant that cannot renew
   itself, against the owner's `auth_expiring` threshold), `service_failed`, `unknown` and
   `disabled`. Classified passively from what the gateway recorded; checking again stays the
   existing bounded, non-mutating test and refresh, which never call a tool.
8. **Never act for the owner.** Nothing applies a schema, approves a fingerprint, rebinds a
   credential, widens a profile or runs a tool. Incidents and the impact view hold gateway-written
   counts, names the catalog validated, fingerprints and routes only: no credential, no upstream
   error text, no tool description.
9. **No cloud fallback.** This repository has no local executor; monitoring reads the gateway's own
   state and never routes a check or a call elsewhere.

## Rejected alternatives

- **A stored baseline table per connection.** Deriving the condition from `catalog_tools` keeps one
  source of truth with the quarantine that already gates calls, and needs no migration.
- **One incident per change set** (fingerprint over the change). A change that grows would close one
  incident and open another; the `changeId` fact tells change sets apart on the one incident.
- **Inferring skill dependencies from SKILL.md text.** Unreliable and easy to spoof; `unknown` is
  honest until manifests declare dependencies.

## Rollback

Unset `GATEWAY_MONITORING_ENABLED`. Open `breaking_change` incidents then close as `disabled` on the
next inbox read, and the impact route answers 404. No schema change to undo.

## Gaps

- A removed tool stays `stale` until it returns; accepting a removal means disabling the tool.
- The impact is not shown in `mcp_diagnose` or the console yet; the console links to the existing
  connection page.
- The inbox reads at most 500 broken tools per owner per evaluation; connections past them are left
  unobserved (neither raised nor recovered) until fewer remain.

Tests: [`gateway-monitoring.test.ts`](../../packages/core/test/gateway/gateway-monitoring.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).
