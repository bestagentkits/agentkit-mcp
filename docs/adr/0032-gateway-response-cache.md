# ADR 0032: Opt-in response caching for reviewed read-only tools, off by default

Status: accepted for issue #157 on 2026-12-17 by the owner-directed run that implemented it. The
feature ships **disabled** behind its own flag, `GATEWAY_RESPONSE_CACHE_ENABLED`, on top of the
`gateway` module. The owner may revise any decision below before an operator turns it on.

## Context

Issue #157 asks for opt-in caching of authorized API Vault reads. No separate API Vault exists, so
the owner decided to build it on the MCP gateway: an "operation" is a catalogued upstream tool, the
governed path is `invokeTool`, and "history" is audit payload recording (`recordAuditPayloads`),
which must never turn caching on.

The gateway already re-checks every call against the exposure profile, the discover and invoke
policies, the tool fingerprint and the argument schema, and audits each call with ids, fingerprint
and argument digest. It kept no server-side response cache: every call reached the upstream.

## Decision

1. **Own flag.** `GATEWAY_RESPONSE_CACHE_ENABLED` (off by default) needs the `gateway` module and
   is refused at startup without it ([`config.ts`](../../packages/core/src/config.ts)). Off, no
   route is mounted, `mcp_call_tool` lists no `fresh` input, no cache row is read or written, and
   every call reaches the upstream as before. Recording audit payloads changes none of this. With
   the flag off the gateway does not interpret `_meta["best.agentkit/cache"]` either: an upstream
   result carrying it passes through unchanged, as before the feature (item 9). The one thing the
   flag-off build does is the scheduled clean-up of entries a rollback left (item 8).
2. **The rule is the review.** A cache rule names one tool by connection and name, the fingerprint
   the owner reviewed and a TTL of 1 to 3600 seconds (`PUT /connections/{id}/tools/{name}/cache`).
   It is accepted only for a tool whose stored risk is `read` (the gateway's classification; a
   `readOnlyHint` from an untrusted upstream is no more than that, so the person's rule is what
   vouches for caching it) and only for the tool's current fingerprint. A changed definition
   disables the rule until a person reviews it again. A service principal cannot create a rule;
   anyone with `mcp:manage` and without `mcp:invoke` may remove one or purge. At most 200 rules per
   owner. Rule changes commit with their audit record and purge the tool's entries
   ([`rest-response-cache.ts`](../../packages/core/src/modules/gateway/rest-response-cache.ts)).
3. **Hits come after every check.** Inside `invokeTool` the cache is consulted only after the rate
   limit, discovery and profile filter, the fingerprint check, an invoke policy of `allow` (an
   approval requirement is never answered from the cache), argument validation and the digest, with
   no approval id or approval state on the call, no MCP Apps view handle, and only while the
   connection is `connected`. So access revoked after an entry was stored denies the call with a
   warm cache ([`response-cache.ts`](../../packages/core/src/modules/gateway/response-cache.ts)).
4. **Partitioned key, no secrets.** The key is the SHA-256 of a canonical tuple: owner; principal
   subject, kind, client id, grant id, actor chain, service owner and enterprise grant; effective
   profile id and revision; connection id and negotiated protocol revision; credential identity
   (the sealed envelope's key id and IV, never the secret); deployment environment and resource
   (the execution location); tool name; fingerprint; argument digest. Inputs, pagination and
   projection all live in the arguments. A credential-bearing connection without a readable
   credential identity, or a stored profile without a revision, bypasses the cache. Workspaces are
   owners here: a service principal's tenant is its own owner.
5. **What is stored.** Only a successful result (`isError` falsy) made of text content and an
   optional structured object, with no resource, link, image or audio, no unknown result field and
   a `resultType` of `complete` if any, of at most 64 KiB serialized and the deployment's
   `UPSTREAM_MAX_RESULT_BYTES`, and with nothing that looks like a credential: an object key naming
   one (`token`, `access_token`, `refresh_token`, `id_token`, `api_key`, `client_secret`,
   `password`, `authorization`, `cookie`, `credentials`, ...; pagination cursors such as
   `nextPageToken`, `pageToken` or `nextToken` and token counts such as `max_tokens`,
   `tokens_used` or `token_count` are not credentials, so paginated and metered reads cache), the
   connection's own credential values, bearer or basic credentials, JWT-shaped tokens,
   vendor-prefixed API keys, and URLs with userinfo, a fragment or a query parameter named like a
   credential (`token`, `key`, `sig`, `code`, `session`, ..., the same `redactUrl` rules the audit
   scrubber uses; a URL with only ordinary parameters such as `?id=3` is stored). An upstream restricts caching with `_meta["best.agentkit/cache-control"]`
   in `Cache-Control` syntax: `no-store` or `no-cache` keeps the result out, `max-age=<s>` (and a
   numeric `ttlMs`) shortens the TTL; nothing lengthens the owner's TTL. Entries are sealed with the
   data keyring under the owner and connection, in the gateway's own database, and the sealed blob
   repeats its key. Nothing moves to another store.
6. **Fresh reads.** `mcp_call_tool` takes `fresh: true` (a direct tool call, `_meta`
   `best.agentkit/fresh: true`) to skip the lookup; the upstream result then refreshes the entry.
7. **Invalidation.** The key already changes with the credential, schema, profile and identity. On
   top: every call of a tool that is not `read` purges its connection's entries before the call and
   again after it, whatever the outcome; a successful management change to a connection
   (credential, settings, tools, approvals, refresh, quarantine) purges that connection, deleting a
   connection deletes its rules, entries and mark in the same batch that deletes the connection,
   and a policy or profile change purges the owner's entries; rule changes purge the tool;
   `DELETE /cache` purges explicitly. Each purge raises a per-connection generation, and an entry
   is stored only while the generation its read started under is unchanged, so a read in flight
   across a write or purge never leaves an older result behind. The purge before a write also
   counts the write in flight on the connection's mark for twice the upstream call deadline, and
   the purge after it counts it done: a read planned while a write is in flight goes upstream
   without being stored. So the purge after a write may fail (it is logged) without leaving a
   pre-write result behind: reads of that connection then stay uncached until the write's window
   ends. The purge before a write runs before an approval is consumed, and fails closed: the call
   is refused with nothing sent and the approval still unused. A management change's purge is
   hygiene, logged on failure, since a hit re-checks every live condition first.
8. **Bounded retention and capacity.** At most 100 entries per owner (the oldest go first), expired
   entries of the owner deleted on each store, and in each scheduled run with the flag on one batch
   of bounded deletes (500 rows each) across owners: expired entries, purge marks with no rule or
   entry left in their scope and no write in flight, and the counters of owners without a rule
   untouched for 30 days. A mark is written only while its owner has a rule or an entry in its
   scope, so owners who never cache anything get no rows. With the flag off, each scheduled run
   that still has budget left after every other step deletes a bounded batch of entries whatever
   their expiry (one statement, which finds nothing once the table is empty), so a rollback leaves
   no sealed result behind; rules, marks and counters stay for when the cache is turned on again.
   Service tenants' idle purge does not list the cache tables: a service principal cannot create a
   rule, and without one nothing is written for it.
9. **Visible and measured, never payloads.** A result a rule applied to carries
   `_meta["best.agentkit/cache"]`: `{source: "cache", ageSeconds, storedAt, expiresAt}` on a hit,
   `{source: "upstream", stored, expiresAt?, fresh?}` otherwise. While the flag is on, the gateway
   removes that key from every other upstream result, so an upstream cannot claim a cached answer.
   A hit is audited as its own action,
   `gateway.tool.cache_hit` (ids, fingerprint, argument digest, age, expiry), never as an upstream
   `gateway.tool.invoke`, so usage figures still count upstream requests only; a miss's invoke row
   records the cache outcome code. `GET /cache` answers per-owner counters: hits (upstream calls
   avoided), misses, fresh bypasses, stores, hit rate, upstream milliseconds saved, mean hit and
   upstream latency, and the current entry count and size, in the same queries whatever the number
   of rules (one joined read of the rules and their tools). No log line or counter holds a value.

## Rejected alternatives

- **Caching on the upstream's `readOnlyHint` alone.** The hint is untrusted; the owner's rule
  bound to the reviewed fingerprint is the review.
- **Serving an `approval_required` call from the cache.** A cached answer would bypass the person's
  decision.
- **A generation-free purge.** Without the generation check a read that started before a write
  could store its pre-write result after the write's purge.
- **Turning caching on with audit payload recording.** History and caching are separate opt-ins.

## Rollback

Unset `GATEWAY_RESPONSE_CACHE_ENABLED`: the routes answer 404, nothing is read or served from the
cache and every call goes upstream at once. The migrations `0039_gateway_response_cache` and
`0040_gateway_cache_write_marks` only add tables and columns; the sealed entries left behind are no
longer read, and the scheduled runs delete them in bounded batches (item 8).

## Gaps

- Credential validity is checked as the connection status and the stored credential identity; an
  OAuth grant revoked at its authorization server is noticed only at the next upstream call (as
  without the cache), so a hit may be served until then within the TTL.
- A rule created while a write of its connection is already in flight was not there to make that
  write's first purge record it, so a read under the new rule during that write is guarded by the
  generation alone; if the write's second purge then also fails, that read's result can be served
  until its TTL ends.
- With the flag off, the clean-up of left entries runs only when a scheduled run still has budget
  after every other step.
- Results with resources, links or media are never cached.

Tests: [`gateway-response-cache.test.ts`](../../packages/core/test/gateway/gateway-response-cache.test.ts),
[`scheduled-refresh-budget.test.ts`](../../packages/core/test/gateway/scheduled-refresh-budget.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).
