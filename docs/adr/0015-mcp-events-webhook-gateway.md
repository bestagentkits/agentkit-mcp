# ADR 0015: MCP Events as a gateway-owned webhook outbox

Status: proposed. Records a spike implemented behind `MCP_EVENTS_ENABLED` (off by default); the
owner accepts or revises it.

## Context

Agents and their operators want to hear about facts that happen while no tool call is running: an
approval waiting for a person, an upstream tool that changed its definition. Polling the
management API for these is slow and wasteful, and pushing them needs a delivery path that survives
the gateway's stateless serving (no session, no long-lived connection, a 15-minute cron on Workers).

The MCP project has an Events extension, `io.modelcontextprotocol/events` (SEP-3415). Its state on
2026-12-04 is recorded in the [Phase 0 evidence report](../phase-0-evidence.md#mcp-events-extension):
the SEP is Final, the extension page says Beta, its reference repository says Experimental with no
release and no conformance suite, and the pinned TypeScript SDK (2.4.0) has no Events API. It
defines `events/list`, `events/poll`, `events/stream`, `events/subscribe` and `events/unsubscribe`
with poll, push and webhook delivery, where the host subscribes over MCP and supplies the webhook
secret itself. One host documents webhook-only support for it.

These business events are not the protocol's `notifications/*/list_changed`: those tell a connected
host to re-list, carry no business fact and are owned by the protocol hardening work.

## Decision

1. **Do not advertise the native extension.** The capability registry, `server/discover` and
   `initialize` stay unchanged until the extension has a released SDK API and a conformance suite
   the gateway passes. The extension registry
   ([ADR 0016](0016-extension-registry-and-protocol-era-bridge.md),
   [`extensions.ts`](../../packages/core/src/protocol/extensions.ts)) declares it not served in
   either era and not forwarded upstream, so the capability document lists it with
   `enabled: false` and the registry's overclaim check refuses any server that would advertise it.
   Native support is recorded as not claimed in the [support matrix](../support-matrix.md).
2. **A gateway-owned webhook, wire-compatible with the SEP-3415 webhook mode.** Subscriptions are
   managed over the REST management API, not over MCP, so a person (not an agent) chooses where
   events go. Each delivery is a Standard Webhooks message: `webhook-id` (the delivery id, stable
   across retries), `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256 of
   id.timestamp.body>` and `X-MCP-Subscription-Id`. The body is the SEP's occurrence envelope
   `{eventId, name, timestamp, data, cursor, _meta}` with `cursor: null` (there is no poll cursor)
   and `_meta["best.agentkit/event"] = {version, source, subject}`. A receiver written for the
   native webhook mode verifies these messages unchanged. The difference: the gateway generates the
   `whsec_` secret and answers it once, instead of accepting one from the client.
3. **Behind `MCP_EVENTS_ENABLED`, off by default.** It needs the `gateway` module. Off means no
   `/api/v1/events` routes (404), no producer hooks, no outbox writes and no delivery step in the
   cron. Migration `0012_events_outbox` creates its three tables on every instance, empty when off.
4. **Producers, all from committed transitions.**
   - `approval.required`: a pending approval was stored. Data: approval id, connection id, tool
     name, expiry. The event expires with the approval.
   - `mcp.tool.schema_changed`: a catalog refresh changed the fingerprint of existing tools, or the
     owner switched one to its waiting version ([ADR 0054](0054-compatible-tool-changes.md)). One
     event per refresh, at most 50 tool names with their new fingerprints, plus the changed count.
     Expires after 24 hours.
   - `mcp.server.disconnected`: a `connected` upstream connection failed and moved to `error` or
     `auth_required`. Data: connection id, the new status and the gateway's failure code (never
     upstream text). A further failure while it is already failing records nothing; recovering and
     failing again records a new event. Expires after 24 hours.
   - `run.finished` and `run.stuck` (added with the run summary): a saved workflow or Swarm run ended, or
     waits for a person. Fields and limits: [ADR 0062](0062-what-agents-did.md).
   - `attention.incident.opened` (added with the Attention Inbox): reading the inbox or the health
     snapshot opened or re-opened an incident of a rule whose owner left notification on. Data:
     incident id, rule, severity, resource type and id, reopen count. At most 20 per owner and hour,
     never for `event_delivery_failure`; see the
     [ADR 0019 addendum](0019-hybrid-observability-diagnostics.md#addendum-attention-inbox-rule-settings-and-notifications).
5. **Durable outbox in the fact's transaction.** A producer appends two statements to the batch
   that commits the fact ([`outbox.ts`](../../packages/core/src/events/outbox.ts)): an
   `INSERT OR IGNORE` of the event, guarded by a SQL condition that holds only when the fact
   committed (the pending approval row exists; the connection exists and its tool holds the new
   fingerprint), and a fan-out into `event_deliveries` for the owner's active subscriptions to that
   type that were verified before the event occurred. The batch is one transaction on D1 and on
   `node:sqlite`, so there is never an event without its fact or a fact without its event. A
   connection failure goes through the connection store's `recordFailure`, which commits the outbox
   statements and the status update in one batch; there the event statements run first, so their
   guard (`status = 'connected'`) reads the state the transaction starts from.
6. **Dedupe.** The event id is derived from the type, owner and fact (`evt_` + SHA-256 prefix), and
   deliveries are unique per (event, subscription), so the same fact committed twice, or two racing
   refreshes observing the same change, deliver once. A schema change's fact includes each tool's
   catalog revision before the change, so a definition that changes back and forth (A, B, A, B)
   records every change, not only the first of each pair.
7. **Immediate delivery after the commit.** Once a request's batch commits and it recorded the
   event and fanned it out to at least one subscription (a guard that did not hold, an event already
   recorded or a type nobody subscribed to starts nothing and costs no query), the deliveries of the
   new event are attempted right away (`deliverEvents`), kept alive past the response by the
   runtime: on Workers the `ctx.waitUntil` of the committing request itself (found through its
   async context, so a concurrent request that ends first cannot cut the attempt short), the
   in-flight tracker on Node. A Worker cron run has no such
   hook: it delivers what its own refresh committed in its delivery step (item 8), inside its budget.
   The attempt uses the same claim and lease, access recheck, SSRF guard, signature and outcome
   rules as the cron, and is bounded to 2 deliveries (the per-owner bound). An attempt that fails in
   a way worth retrying (a timeout, a network error, or any answer but `2xx`, `410` and `413`) is tried once more after
   3 seconds, inside the same `waitUntil` or in-flight work; a second failure waits for the cron's
   backoff. Both attempts together cost at most 6 D1 calls (10 statements) and 12 fetches. Whatever
   is left (more subscriptions, a second failure, an attempt the runtime stopped) stays `pending`
   for the cron. The lease keeps a concurrent cron run from sending a delivery that is mid-attempt,
   and a settled delivery is no longer `pending`, so the cron never sends it again. An embedder that
   gives no `background` hook gets cron delivery only.
8. **The cron retries and recovers, at least once.** The events steps run last in the scheduled
   run, after the idle service tenant purge, the catalog refresh and durable job upkeep and
   recovery, so an event the refresh or a resumed job records goes out in the same run; only the
   artifact GC ([ADR 0017](0017-artifact-gateway.md)) may follow them. Retention
   purges one events table (each in turn, so each is cleaned every third run; all three with a
   Workers Paid or unbounded budget, so on Node), then delivery claims due deliveries with a lease
   in one statement, at most 2 per owner, loads them in one query and writes all results in one
   batch ([`webhook-delivery.ts`](../../packages/core/src/events/webhook-delivery.ts)). A failed
   attempt retries after 1, 2, 4 and 8 minutes (capped at 6 hours, rounded up to the cron cadence);
   the 5th failure, an expired event, a `410` or `413` answer, a refused destination or a redirect
   is a dead letter. Receivers deduplicate on `webhook-id`. Node attempts 25 deliveries per run.

   **Run budget.** The events steps join the shared scheduled run budget of
   [ADR 0014](0014-durable-jobs-and-mcp-tasks.md)
   ([`run-budget.ts`](../../packages/core/src/modules/gateway/run-budget.ts)):
   `SCHEDULED_RUN_BUDGET` picks 45 D1 queries and 50 fetches (`free`, the default) or 900 and 900
   (`paid`); Node runs unbounded. The run charges, in order: the schema check (its statements,
   migrations included), the purge, the idle tenant step, the refresh, job upkeep, one resumed job,
   events retention, event delivery, then the artifact GC when storage is bound (first instead in
   each UTC hour's first quarter). Each declares the worst case of a unit of its work and starts it
   only while the budget still covers it; whatever it cannot cover stays due or pending, unclaimed,
   and is named in the run's `deferred` list (`event_retention`, `event_delivery` for these two).
   Declared costs, each batched statement counted as a query (the catalog writes as one, as the
   refresh budget does):

   | Unit                                                           | D1 queries | Fetches |
   | -------------------------------------------------------------- | ---------- | ------- |
   | Schema checks (2, plus any migration statements), then purge   | 2, then 5  | 0       |
   | Tenant selection, then the work on one idle tenant             | 1, then 17 | 0, 12   |
   | Refresh's own statements, then one connection (19, events on)  | 3, then 17 | 0, 24   |
   | Job upkeep batch, then one resumed job (23, events on)         | 3, then 21 | 0, 24   |
   | Events retention (`rotate`; 3 for `all`)                       | 1          | 0       |
   | Delivery step (claim, load, subscription update), one delivery | 3, then 1  | 0, 3    |

   With events on, the event a refresh (or a resumed refresh job) records adds 2 statements, the
   outbox insert and the fan-out, to its catalog batch or, for a failed refresh's
   `mcp.server.disconnected`, to its status write; never both. Worst cases on `free`, held by
   [`scheduled-refresh-budget.test.ts`](../../packages/core/test/gateway/scheduled-refresh-budget.test.ts),
   which also asserts that no run measurably spends more than it declared:

   | Run (events on)                  | Refreshed | Resumed job | Deliveries | D1 queries           | Fetches      |
   | -------------------------------- | --------- | ----------- | ---------- | -------------------- | ------------ |
   | Default limit or limit 2         | 1         | waits       | 5          | 11 + 19 + 3 + 9 = 42 | 24 + 15 = 39 |
   | Idle tenant work                 | waits     | waits       | 5          | 8 + 17 + 3 + 9 = 37  | 12 + 15 = 27 |
   | No catalog due, an abandoned job | 0         | 1           | 4          | 11 + 3 + 23 + 8 = 45 | 24 + 12 = 36 |

   A second connection never fits with events on (11 + 2 × 19 = 49), and after idle tenant work
   not even one does (11 + 17 + 19 = 47): that run defers the refresh to the next run, accepted
   since tenant work happens only once a service tenant has been idle for 30 days. On `paid`,
   fetches bind first: after tenant work, 35 connections, a resumed job and 5 deliveries make
   12 + 35 × 24 + 24 + 15 = 891 fetches; at a refresh limit of 36 or more the resumed job takes the
   last fetches and delivery waits for the next run.

9. **Access is checked again at every attempt.** In the same query that loads the delivery, the
   subscription must still be active and owned by the event's owner, and the event's subject must
   still be visible to that owner (the approval or connection still exists). Otherwise the delivery
   is cancelled (`subscription_inactive`, `access_revoked`) and nothing is sent. Deleting a
   subscription cancels its waiting deliveries in the same batch.
10. **Minimal payloads.** Ids, names, fingerprints, statuses, gateway error codes and expiry only: never tool arguments, results,
    descriptions, schemas or credentials. The receiver reads details through the management API with
    its own token.
11. **Who may subscribe.** `POST /api/v1/events/subscriptions`, `POST .../{id}/verify` and
    `DELETE .../{id}` need `mcp:manage` (the management gate) without `mcp:invoke` (separation of
    duties, [ADR 0005](0005-separation-of-duties.md)) and a person acting directly: the verified
    principal kind must be `user` (the rule that also decides approvals), so a service principal
    (client credentials) or a delegated actor gets `403 principal_not_allowed`, audited with the
    refused kind, even on a subscription of the same subject. Every subscription and delivery read,
    verification and deletion filters on the token's subject; another owner's subscription is a
    `404`.
12. **Destinations.** `https` only, no credentials or fragment, at most 2048 characters, never this
    gateway's own host, and public addresses only, whatever `UPSTREAM_ALLOW_PRIVATE_NETWORKS` says.
    The URL is checked when stored and again on every request through the SSRF-safe fetch
    ([ADR 0003](0003-ssrf-safe-upstream-egress.md)) with redirects refused, so a DNS change to a
    private address after creation is refused at delivery. On Node the connection itself is pinned
    by a webhook-only egress that refuses private addresses at connect time, independent of the
    upstream egress and its private-network opt-in. A request times out after 5 seconds.
13. **Verification challenge.** A new subscription is `pending_verification` and receives nothing.
    `POST .../{id}/verify` sends the signed control envelope `{"type":"verification","challenge"}`
    and activates the subscription only when the endpoint answers `2xx` with `{"challenge"}` echoed.
    A failure answers `422 challenge_failed` and records the code; an unverified subscription is
    deleted after 24 hours. Only events that occur after verification are delivered.
14. **Secrets.** 32 random bytes as `whsec_<base64>`, sealed in the vault bound to the owner and
    subscription id under its own purpose, answered once in the `201` and never readable, logged or
    audited again. The receiver checks the signature and a timestamp window (5 minutes in the
    exported `verifyWebhook`) to refuse replays.
15. **Quotas and retention.** At most 10 subscriptions per owner (`409 limit_reached`), at most 500
    pending deliveries per subscription (a new event beyond that is a `quota_exceeded` dead letter,
    visible in the diagnostics), and finished deliveries and their events are purged after 7 days.
    Deleting an idle service tenant leaves the events tables out of its deletion batch: a service
    principal can never own a subscription (item 11), so it has no subscriptions or deliveries, and
    its outbox events, like its audit events, are weeks past retention by the time the tenant is
    deleted (no scheduled refresh runs for a tenant idle for a day), so retention removes them. This
    keeps the tenant work at 17 queries.
16. **Diagnostics.** `GET .../{id}/deliveries` lists ids, states, attempts, HTTP status and error
    codes, never the payload or the response body. Audit records creation (host and types only,
    never the path, query or secret), verification and deletion. Only the `201` of creation answers
    the full webhook URL; every list, read and verification response redacts it the same way the
    audit does, keeping scheme, host and port and showing `/REDACTED` in place of a path or query
    (either may carry the receiver's own token), so another `mcp:manage` token of the owner cannot
    read it back.

## Contract for future producers

Events from other AgentKit services (for example a listing approved on the website, or a license
or entitlement change) are out of scope here. A producer that feeds this pipeline, whether it
writes to the gateway's store or posts to a future ingestion endpoint, must provide:

- **A committed fact.** The event is written in the same transaction as the state change it
  describes (its own outbox), never from a request handler before or after the commit.
- **A stable event id** derived from the fact (type, owner, resource id and the transition), so a
  retried or duplicated publication is ignored.
- **The owner**, as the AgentKit user id the token subject carries, and a **subject** naming the
  resource (`listings/<id>`), so delivery can recheck that the owner still sees it.
- **A registered type** with a version, a description and the fields of `data`, added to
  [`event-types.ts`](../../packages/core/src/events/event-types.ts) with a visibility check the
  gateway can evaluate at delivery.
- **Minimal data**: ids, states and timestamps; no personal data, money amounts, license keys,
  tokens or free text the receiver cannot fetch with its own token.
- **An expiry** after which a notice is useless (24 hours when the fact has none).
- **Its own idempotent publication with retries**: the gateway deduplicates by event id but never
  asks the producer for a missed event.

## Consequences

- Hosts without the Events extension, and any receiver with an `https` endpoint, can react to
  approvals, tool drift and lost upstreams without polling.
- **Latency, and `approval.required` is best effort.** A healthy receiver gets an event within
  seconds of the commit, and a briefly failing one gets a second attempt 3 seconds later. After
  that, retries follow the 15-minute maintenance cadence (backoff rounded up to it), so an
  `approval.required` (10-minute lifetime) whose two immediate attempts both failed may never arrive
  and end as a dead letter (`expired`). Receivers must treat the approvals API
  (`GET /api/v1/approvals`) as the source of truth and a webhook as a hint to look there, never as
  the only signal that an approval waits.
- **Accepted platform limitation: DNS rebinding on Workers.** Every attempt resolves the host again
  over DNS-over-HTTPS and refuses a private, loopback, link-local or metadata answer
  (`blocked_destination`, a dead letter), and redirects are never followed. The Workers runtime
  offers no way to pin the connection to the checked address, so a resolver that answers publicly
  to the check and privately to the platform's own lookup moments later is not caught there; the
  same limitation applies to upstream egress ([ADR 0003](0003-ssrf-safe-upstream-egress.md)). The
  Node adapter closes it: webhook requests use their own pinned egress, separate from the upstream
  one, whose connect-time lookup refuses every private, loopback, link-local and metadata address
  whatever `UPSTREAM_ALLOW_PRIVATE_NETWORKS` says, so each socket connects only to a public address.
  Accepted because a Worker runs on Cloudflare's network rather than beside the operator's internal
  services, and the check still refuses every stable private answer.
- **Turning the flag off** stops routes, producers and delivery; existing rows stay inert and are
  purged only while the flag is on. Rollback is unsetting `MCP_EVENTS_ENABLED`; the tables are
  harmless when empty.
- Not tested against a real receiver or host yet; the in-process tests cover SSRF and redirect
  refusal, verification, signatures (including the Standard Webhooks test vector), immediate
  delivery without a second send by the cron, retry and backoff, dead letters, dedupe, access
  revocation, tenant isolation, the disconnection event and its atomic batch, and the flag
  ([`events-webhooks.test.ts`](../../packages/core/test/events/events-webhooks.test.ts)).

## Staging needs

1. `MCP_EVENTS_ENABLED=true` in the staging Worker vars, with `MODULES` including `gateway`.
2. Migration `0012_events_outbox` applied on the staging D1 database (it applies itself on first
   use).
3. Real sign-in: `AUTH_MODE=required` and a person's token with `mcp:manage` and without
   `mcp:invoke`; anonymous callers cannot reach these routes.
4. A public `https` receiver that verifies Standard Webhooks signatures and echoes the challenge.
