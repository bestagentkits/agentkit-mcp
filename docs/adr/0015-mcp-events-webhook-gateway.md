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
   the gateway passes. Native support is recorded as not claimed in the
   [support matrix](../support-matrix.md).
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
4. **Two producers, both from committed transitions.**
   - `approval.required`: a pending approval was stored. Data: approval id, connection id, tool
     name, expiry. The event expires with the approval.
   - `mcp.tool.schema_changed`: a catalog refresh changed the fingerprint of existing tools. One
     event per refresh, at most 50 tool names with their new fingerprints, plus the changed count.
     Expires after 24 hours.

   `mcp.server.disconnected` is deferred: a connection's failure is recorded by a single
   connection-store update that has no batch to join, so it has no committed point to attach an
   outbox row to without restructuring that store.
5. **Durable outbox in the fact's transaction.** A producer appends two statements to the batch
   that commits the fact ([`outbox.ts`](../../packages/core/src/events/outbox.ts)): an
   `INSERT OR IGNORE` of the event, guarded by a SQL condition that holds only when the fact
   committed (the pending approval row exists; the connection exists and its tool holds the new
   fingerprint), and a fan-out into `event_deliveries` for the owner's active subscriptions to that
   type that were verified before the event occurred. The batch is one transaction on D1 and on
   `node:sqlite`, so there is never an event without its fact or a fact without its event.
6. **Dedupe.** The event id is derived from the type, owner and fact (`evt_` + SHA-256 prefix), and
   deliveries are unique per (event, subscription), so the same fact committed twice, or two racing
   refreshes observing the same change, deliver once.
7. **Delivery from the cron, at least once.** Each run claims due deliveries with a lease in one
   statement, at most 2 per owner and 5 per run by default (25 on Node), then loads them in one
   query and writes all results in one batch
   ([`webhook-delivery.ts`](../../packages/core/src/events/webhook-delivery.ts)). A failed attempt
   retries after 1, 2, 4 and 8 minutes (capped at 6 hours, rounded up to the cron cadence); the 5th
   failure, an expired event, a `410` or `413` answer, a refused destination or a redirect is a dead
   letter. Receivers deduplicate on `webhook-id`. A run adds 6 D1 queries and at most 15 fetches,
   inside the Workers Free budget next to the catalog refresh.
8. **Access is checked again at every attempt.** In the same query that loads the delivery, the
   subscription must still be active and owned by the event's owner, and the event's subject must
   still be visible to that owner (the approval or connection still exists). Otherwise the delivery
   is cancelled (`subscription_inactive`, `access_revoked`) and nothing is sent. Deleting a
   subscription cancels its waiting deliveries in the same batch.
9. **Minimal payloads.** Ids, names, fingerprints and expiry only: never tool arguments, results,
   descriptions, schemas or credentials. The receiver reads details through the management API with
   its own token.
10. **Who may subscribe.** `POST /api/v1/events/subscriptions` needs `mcp:manage` (the management
    gate) without `mcp:invoke` (separation of duties, [ADR 0005](0005-separation-of-duties.md)) and a
    token acting for a person: a token whose subject equals its client id (a client credentials
    token, RFC 9068) gets `403 human_principal_required`. Every subscription and delivery read,
    verification and deletion filters on the token's subject; another owner's subscription is a
    `404`.
11. **Destinations.** `https` only, no credentials or fragment, at most 2048 characters, never this
    gateway's own host, and public addresses only, whatever `UPSTREAM_ALLOW_PRIVATE_NETWORKS` says.
    The URL is checked when stored and again on every request through the SSRF-safe fetch
    ([ADR 0003](0003-ssrf-safe-upstream-egress.md)) with redirects refused, so a DNS change to a
    private address after creation is refused at delivery. A request times out after 5 seconds.
12. **Verification challenge.** A new subscription is `pending_verification` and receives nothing.
    `POST .../{id}/verify` sends the signed control envelope `{"type":"verification","challenge"}`
    and activates the subscription only when the endpoint answers `2xx` with `{"challenge"}` echoed.
    A failure answers `422 challenge_failed` and records the code; an unverified subscription is
    deleted after 24 hours. Only events that occur after verification are delivered.
13. **Secrets.** 32 random bytes as `whsec_<base64>`, sealed in the vault bound to the owner and
    subscription id under its own purpose, answered once in the `201` and never readable, logged or
    audited again. The receiver checks the signature and a timestamp window (5 minutes in the
    exported `verifyWebhook`) to refuse replays.
14. **Quotas and retention.** At most 10 subscriptions per owner (`409 limit_reached`), at most 500
    pending deliveries per subscription (a new event beyond that is a `quota_exceeded` dead letter,
    visible in the diagnostics), and finished deliveries and their events are purged after 7 days.
15. **Diagnostics.** `GET .../{id}/deliveries` lists ids, states, attempts, HTTP status and error
    codes, never the payload or the response body. Audit records creation (host and types only,
    never the path, query or secret), verification and deletion.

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
  approvals and tool drift without polling.
- **Latency follows the maintenance schedule.** The Workers cron and the Node maintenance timer
  both run every 15 minutes while an approval lives 10 minutes, so an `approval.required` event can
  expire before its first attempt (a dead letter with `expired`). Staging must choose a shorter
  cadence, a longer approval lifetime, or accept that this event type is best-effort.
- **The person check is a heuristic.** Tokens carry no principal kind yet; `subject != clientId`
  separates client credentials from user tokens. It is tightened once service principals land.
- **Time of check on Workers.** The Workers runtime cannot pin a connection to the address the
  DNS-over-HTTPS check resolved, so a rebinding between check and connect remains possible there,
  as for upstreams. Node pins addresses at connect.
- **Turning the flag off** stops routes, producers and delivery; existing rows stay inert and are
  purged only while the flag is on. Rollback is unsetting `MCP_EVENTS_ENABLED`; the tables are
  harmless when empty.
- Not tested against a real receiver or host yet; the in-process tests cover SSRF and redirect
  refusal, verification, signatures (including the Standard Webhooks test vector), retry and
  backoff, dead letters, dedupe, access revocation, tenant isolation and the flag
  ([`events-webhooks.test.ts`](../../packages/core/test/events/events-webhooks.test.ts)).

## Staging needs

1. `MCP_EVENTS_ENABLED=true` in the staging Worker vars, with `MODULES` including `gateway`.
2. Migration `0012_events_outbox` applied on the staging D1 database (it applies itself on first
   use).
3. Real sign-in: `AUTH_MODE=required` and a person's token with `mcp:manage` and without
   `mcp:invoke`; anonymous callers cannot reach these routes.
4. A public `https` receiver that verifies Standard Webhooks signatures and echoes the challenge.
5. A decision on the delivery cadence or approval lifetime (see Consequences).
