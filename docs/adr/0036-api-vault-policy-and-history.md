# ADR 0036: Auto/Ask/Deny policy and call history for REST collections (API Vault, policy and history)

Status: accepted for the API Vault epic's policy and history work item on 2026-12-17 by the
owner-directed run that implemented it. It builds on [ADR 0033](0033-api-vault-rest-execution.md)
and [ADR 0034](0034-api-vault-collections-and-discovery.md) and ships behind the same flag,
`API_VAULT_ENABLED`, off by default. The owner may revise any decision below before an operator
turns it on.

## Context

The policy and history item asks for Auto, Ask and Deny per collection, endpoint and environment;
imported operations defaulting to Ask; 30 days of call metadata; opt-in, bounded, redacted payloads;
search, compare and replay under current grants; and the trace, agent and session ids of the
execution contract, with users told apart from agents. It must stay distinct from the response
cache ([ADR 0032](0032-gateway-response-cache.md)): history must never imply caching.

The gateway already has a policy lattice (instance, user, connection and tool `invoke` rules; any
deny wins, then approve, then allow, then the risk default, which
[ADR 0050](0050-automatic-permission-preset.md) later made automatic by preset), and ADR 0034 added a three-valued
environment binding (`inherit`, `approve`, `deny`) as a placeholder for real environment policy.

## Decision

1. **Modes are the existing lattice, with one more level.** Auto is `allow`, Ask is `approve`, Deny
   is `deny`, and Inherit is no rule. A collection is a `connection` rule, an endpoint a `tool`
   rule, and a new `environment` level targets `<connectionId>/<environmentId>`
   ([`evaluate.ts`](../../packages/core/src/policy/evaluate.ts)). `loadPolicies` loads the
   connection's environment rules with the others (same query), and `decide` applies them only when
   the call names its environment (`environmentId`). `invokeTool` decides once before argument
   validation, as before, and again with the environment once the adapter has resolved it (a pure
   re-decision over the loaded rules, no extra query): a Deny there refuses with nothing sent, an
   Ask there holds a call other levels would allow. Deny wins at every level; Ask beats Auto; an
   Auto may still run a write (an explicit override of the risk default, as for MCP tools). No
   parallel policy system exists.
2. **The environment binding is subsumed.** Migration `0046_api_vault_history` copies every stored
   `api_environments.invoke_policy` other than `inherit` into an environment policy row (`approve`
   stays approve; `deny` and any unknown value become deny, as they already read), marked
   `origin = 'environment_binding'`, and resets the column to `inherit`; the column is no longer
   read. The environment routes keep their `invoke` field as a convenience: writing it replaces the
   environment's `invoke` rules (guarded on the environment existing), reading it derives the mode
   from those rules in the same query as the row (so it can also read `allow`, Auto set through the
   policy API). The in-flight page stamp reads the same derived value, so an environment Deny added
   while a paged call runs stops its next page. Rules of a deleted environment go with it (a
   trigger).
3. **Mode management.** `GET`/`PUT /api/v1/connections/{id}/policy` reads and sets a mode at one
   level (`{mode, operation?}` or `{mode, environment?}`). Setting replaces every `invoke` rule at
   exactly that level and target in one batch with its audit record (`gateway.policy.set_mode`),
   guarded on the REST connection and on the per-owner policy cap (counted without the rows it
   replaces, so a refused change removes nothing). A service principal may set Ask or Deny, never
   Auto, as for `POST /policies`, which now also takes `level: "environment"` for a REST
   connection's environment. Policy views carry `origin`.
4. **Imported operations default to Ask.** _Superseded by
   [ADR 0050](0050-automatic-permission-preset.md) (decision 8): an imported operation gets no rule and
   follows the account's permission mode. A migration removed the rows, and
   deleting an operation now removes only its Auto._ [`policy.ts`](../../packages/core/src/apivault/policy.ts)
   exports `defaultImportedPolicy(db, {owner, connectionId, operations, origin, now})`, returning
   the statements to commit in the import's own batch: for `origin: "import"` one `tool`-level
   `approve` row per operation, `origin = 'import'`, written only while the operation exists and no
   `invoke` rule targets it (a person's rule wins; a second import never doubles it); for
   `origin: "manual"` nothing, so the risk default decides (a `read` runs; write, destructive and
   unknown ask, as before). Import rows do not count against the per-owner policy cap (they are
   bounded by the operation limits), go with their operation (a trigger on `api_operations`), and are
   replaced when a person sets the operation's mode. The import routes and a rollback (for the
   operations it brings back) call it. A deleted operation takes every operation-level `invoke`
   rule with it, a person's included (`forgetOperationPolicy`, in the deletion's batch): a rule
   names its operation only by name, so one left behind would decide for a later, different
   operation of that name, and a stale Auto would suppress that import's Ask.
5. **History is its own bounded table, not the audit trail.** Audit rows carry most of the fields
   but not the HTTP status, bytes, pages or caller class, are kept 90 days, and their search is
   built for audit, so each REST call outcome also writes one `api_call_history` row
   ([`history.ts`](../../packages/core/src/apivault/history.ts),
   [`api-history-record.ts`](../../packages/core/src/modules/gateway/api-history-record.ts)):
   operation, environment (id and name), catalog fingerprint, argument digest, outcome (`success`,
   `error`, `denied`, `approval_required`), policy reason or refusal code, error code, HTTP status,
   duration, response bytes read, pages answered, `outcomeUnknown`, invocation id, and the
   execution contract's `traceId`, `agentId` (OAuth client id) and `sessionId`, plus the principal
   kind, actor chain and caller class: `agent` for a delegated principal (an actor chain), `service`
   for a service principal, `user` for a person's own token whichever client it came through. Rows
   start once the operation is resolved (an unknown server or tool is audit-only), include refused
   approvals (declined, denied, used up), and share invocation and trace ids with the audit row.
   Writes are best effort like `AuditSink.record`. A cache hit is audited as before and not a
   history row.
6. **Retention.** `API_VAULT_HISTORY_RETENTION_DAYS` (1 to 90, default 30). The scheduled
   maintenance deletes up to 500 expired rows per run, one statement through the `at` index, only
   with the flag on (`apiHistoryPurged`, deferred as `api_history_retention` when the run budget
   cannot afford it).
7. **Payloads are opt-in, bounded, redacted and sealed.** `PUT /connections/{id}/history-settings
{payloads: true}` (audited, off by default) keeps, for each call that reached the upstream, the
   request (`{arguments, controls}`) and the answer the caller received. Each part goes through the
   audit payload redaction with the call's credential values (credential-named keys and therefore
   every `headers` object, the credential in raw, encoded and partial forms, bearer and basic
   credentials, JWTs, prefixed keys, URL secrets; bounded depth and entries), is withheld when any
   form of the credential still shows after decoding, is capped at 16 KiB serialized, and is sealed
   with the data keyring under the owner, the collection and the entry id. A payload opens only for
   a person signed in directly (as an approval's arguments), each read is audited
   (`gateway.api_vault.history.read_payload`), and a deleted collection's rows lose their payloads.
8. **History never caches.** Nothing in the call path reads history; the payload opt-in neither
   creates cache rules nor changes the cache decision, which stays the response cache's own
   reviewed rules under `GATEWAY_RESPONSE_CACHE_ENABLED`.
9. **Search and compare** are management reads (`mcp:manage`): `GET /api/v1/api-history` (filters:
   connection, operation, environment, outcome, status, agent, caller, trace id, replayed entry,
   time range; offset pages of up to 100), `GET /api/v1/api-history/{id}` and
   `GET /api/v1/api-history/compare?a=&b=` (metadata fields that differ, and up to 200 payload
   differences by JSON path when both kept a payload the caller may read). The MCP twin of search is
   `api_history_search`, behind `observability:read` like the other cross-client diagnostics, so a
   delegated, service or enterprise principal never lists another client's calls.
10. **Replay is an invocation.** `api_history_replay` (`mcp:invoke`; the management API refuses
    invoker tokens) re-issues the recorded operation through `invokeTool` with the current profile,
    policy, fingerprint, approvals and credential. It needs the recorded payload, and refuses
    (`replay_unavailable`) when the arguments were redacted or truncated (their digest must equal the
    entry's), when the collection, operation or environment is gone; it pins the recorded
    environment by id and the recorded fingerprint, refusing `definition_changed` unless
    `acceptCurrentDefinition` is set. A replay of anything but a `read` always needs a new approval
    (`replay_requires_approval`), even under Auto. _Superseded by
    [ADR 0050](0050-automatic-permission-preset.md) (decision 8): a replay is decided like the call
    itself._ The replay's audit and history rows carry
    `replayOf`.

## Measured

D1 queries per call (node:sqlite, each statement counted), pinned in the hardening tests: a `read`
in the active environment 14 (was 12: the history row and the payload opt-in), in a selected
environment 16, a paged read 16, an artifact answer 28, a held write 15, an approved write 19. All
under the Workers Free limit of 50. Migrating a new database groups consecutive migrations into
batches of at most 50 statements (one migration at a time again when a grouped batch fails), so it
takes a handful of D1 calls instead of one per migration, well inside the scheduled run budget of
45; its statements still use that budget up, which defers every step of that first run as before.

## Rejected alternatives

- **A separate Auto/Ask/Deny table per collection.** It would need its own evaluation order next to
  the lattice and could disagree with it.
- **History from audit rows only.** No status, bytes, pages or caller class, a 90-day retention and
  no per-collection payload opt-in; extending `audit_events` would widen the security trail.
- **Replay from the digest alone.** The arguments cannot be recovered from a digest; replaying a
  redacted copy would send different values than the recorded call.
- **Search on `mcp:discover`.** History spans every client of the owner, which an agent's discovery
  token should not list.

## Rollback

Unset `API_VAULT_ENABLED`: routes and tools go (404, unlisted), no history row is written, retention
stops. Migration `0046` is additive (two tables, one column, triggers, an index); environment
bindings stay as policy rows, which only REST calls (refused with the flag off) evaluate.

## Gaps and risks

- History rows are written after the audit row, best effort; a failed write loses that row only.
- The caller class reads the token: a person's own token used by an agent client counts as `user`
  (its `agentId` names the client).
- Payload redaction is pattern and key based; an argument named like a credential is always
  redacted, which also makes that call unreplayable.
- Migration count on a fresh database approaches the per-invocation limit; the next migrations
  should be folded or the first run's budget revisited.

Tests: [`gateway-api-vault-history.test.ts`](../../packages/core/test/gateway/gateway-api-vault-history.test.ts),
[`evaluate.test.ts`](../../packages/core/test/policy/evaluate.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).
