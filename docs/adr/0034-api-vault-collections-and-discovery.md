# ADR 0034: Personal REST collections and progressive MCP discovery (API Vault, second phase)

Status: accepted for the API Vault epic's second phase (personal cloud REST, MCP discovery and
execution) on 2026-12-17 by the owner-directed run that implemented it. It builds on
[ADR 0033](0033-api-vault-rest-execution.md) and ships behind the same flag, `API_VAULT_ENABLED`, off
by default. The owner may revise any decision below before an operator turns it on.

## Context

The first phase made a REST API a connection kind whose operations are governed catalog tools, with
one environment and one connection credential. The second phase asks for personal cloud REST
(collections with several environments, each with its own credential, tested for success, invalid
credentials and revocation, with secrets kept out of exports, schemas, traces and errors) and for
progressive discovery and execution over MCP (search by name, tag, collection or description,
schemas on demand, pinned tools, refreshed clients, grants rechecked on pinned calls, projection,
pagination and bounded binary downloads).

## Decision

1. **A collection is a connection.** Its endpoints are its operations, its environments are stored
   per connection (at most 10), and `GET /api/v1/connections/{id}/export` returns it as a
   secret-free document (`agentkit.api-collection/v1`): operations and environments as their
   managers see them, each environment naming its secret reference and whether its own slot holds
   a credential, never a value. Import of that document is the next phase.
2. **Environments carry variables, their own credential and a call policy binding.**
   - _Variables_ fill `{placeholder}` path segments as before, and `{{name}}` references in the
     path and in an operation's new fixed `headers` and `query` values. A value is validated as one
     path segment (no slash, backslash, encoded slash, dot segment or control character) and is
     only ever placed as a percent-encoded segment, a header value or a query value, so it can never
     change the origin or leave the base path the environment's base URL decides.
   - _Own credential_: `POST .../environments` takes an optional `credential`, and
     `PUT`/`DELETE .../environments/{envId}/credential` set, replace or empty it. It is sealed with
     the data keyring under the owner, connection and environment (a slot copied elsewhere does not
     open), and the environment's `secretRef` becomes `environment:<id>`. Emptying keeps that
     reference, so the environment sends nothing (`auth_required`) and never falls back to the
     connection's credential. Credential types are those of the first phase: bearer, basic and API
     key in a header or one query parameter, all added only at send time.
   - _Call policy binding_ (`invoke`): `inherit` (default), `approve` (every call in the
     environment waits for a person, even a read a policy allows) or `deny` (every call is refused
     with `policy_denied` before anything is sent). It is checked on every call, in the active
     environment too. A full per-environment policy model is the next phase; this is its binding.
3. **A call selects an environment; the approval binds it.** Without a selection a call goes to the
   active environment as before. With one, the adapter checks the operation is unchanged since the
   catalog row (the first phase's `stale_definition` check), resolves the named environment
   (`environment_not_found` otherwise) and binds the approval to the operation's fingerprint _in
   that environment_: the same binding material as the catalog fingerprint (method, path,
   parameters, origin, base URL, variables, credential placement, secret reference). So an approval
   for `prod` is never valid for `dev`, and any change of the selected environment's destination
   voids it. The environment's name is recorded in the call's audit detail.
4. **Revocation voids in-flight approvals.** Setting, replacing or removing an environment
   credential, removing an environment, and replacing a REST connection's own credential each void
   every approval of the connection that could still be used (pending or approved, not consumed),
   in the same batch as the change. The next call is refused before anything is sent when its
   secret is gone.
5. **Credentials refused upstream.** An HTTP 401 or 403 answer is `auth_required`: the connection is
   marked `auth_required` (its health), nothing of the answer is returned, and the outcome is known.
   A manager's `POST /connections/{id}/test` checks the active environment's secret (its own slot
   when it has one) and restores `connected`.
6. **Per-call controls are not arguments.** A REST tool's generated input schema stays exactly its
   parameters. `mcp_call_tool` takes three optional top-level fields, `environment`, `projection`
   (`{syntax: "jsonpath" | "jmespath", expression}`) and `page` (`{cursor | page | offset, follow}`),
   listed only while `API_VAULT_ENABLED` is on, so the flag-off schema is unchanged. A directly
   listed (pinned) tool takes the same controls in the request's `_meta` under
   `best.agentkit/environment`, `best.agentkit/projection` and `best.agentkit/page`; an invalid one
   refuses the call. A control on an MCP tool is refused (`invalid_arguments`). The controls join
   the argument digest (`{arguments, controls}`), so an approval and a cached result are bound to
   them too, and the approval page shows them
   ([`call-controls.ts`](../../packages/core/src/apivault/call-controls.ts)).
7. **Projection** compiles before anything is sent (`invalid_projection`,
   `projection_too_complex`, with the bounded engines of the first phase) and applies to the
   scrubbed, parsed JSON body, after pages are merged and before the result cap: a projected call may
   read up to four times `UPSTREAM_MAX_RESULT_BYTES` (never past 32 MiB) and is answered only when
   the projected value fits the cap (`too_large` otherwise). A non-JSON body is refused with
   `invalid_projection`. JSONPath answers the selected nodes as a list, JMESPath one value.
8. **Pagination** is declared per operation (`pagination`, validated by `parsePaginationSpec`:
   `cursor`, `page`, `offset` or `link` style with page and item caps) and joins the fingerprint
   binding. Only a `read` operation is paged (`pagination_refused` for any other, before anything
   is sent; `pagination_unsupported` without a spec). `page.cursor`, `page.page` or `page.offset`
   passes one position through (it must be the spec's style); `page.follow` (1 to 3) reads that many
   more pages and merges their items into `body`. Every page is one request of the call's budget
   (four), shares the operation's deadline and one byte budget, and a `link` page is followed only
   on the same origin and under the spec's path prefix (the credential's query parameter is set
   again from the credential, never taken from the link). Every answer of an operation with a spec
   carries `pagination: {pages, items?, next, more, stop?}`, where `next` is the `page` control that
   reads the following page.
9. **Binary and oversized answers.** Where the instance serves artifacts (`ARTIFACTS_ENABLED` with
   storage, not for an enterprise principal), a binary body, or a JSON or text body still larger than
   the result cap, is stored as an artifact of the caller through the artifact service (quota, size
   limit, content inspection, expiry, owner scoping, audit) and the result carries `artifact`
   (id, size, type, digest, expiry and a short-lived download target that needs its intent header)
   instead of the body; such a result is never cached. A binary body is scanned for every encoded
   form of the credential first and withheld (`bodyOmitted: "redacted"`) when it holds one, since it
   cannot be scrubbed. Without artifacts, a binary body is withheld with a `notice`, and an oversized
   one is refused with `too_large` as before (the #26 limit).
10. **Discovery.** `mcp_search_tools` takes an optional `tags` filter (every tag must match) while the
    flag is on; operation tags are copied into an indexed text column (`,a,b,`) so the filter is one
    query, and it narrows candidates before ranking, together with the profile and `discover` policy
    filters, so an inaccessible operation is never returned or ranked. A collection is a server, so
    `server` filters by collection; name and description were already searched. Schemas load on
    demand with `mcp_get_tool`, profiles pin tools, and every pinned or direct call goes through
    `invokeTool`, which rechecks the profile, discover and invoke policy and the fingerprint on each
    call. Clients that support `listChanged` learn of new or changed operations through the change
    feed (each catalog rebuild bumps the tool revision); clients without it keep using the
    meta-tools, which always read the current catalog.
11. **Storage.** Migration `0042_api_vault_environments` adds the sealed credential columns and
    `invoke_policy` to `api_environments` and `tags` to `api_operations` (filled from existing
    definitions).

## Measured

`API_VAULT_BENCH=1 npx vitest run test/bench/api-vault-benchmark.test.ts` in `packages/core`,
node:sqlite, in-process MCP client and REST upstream, Intel Xeon @ 2.30 GHz x4, Node 22, 2026-12-17:

| Measure                                                                           | P50      | P95      |
| --------------------------------------------------------------------------------- | -------- | -------- |
| Gateway overhead of a governed `read` call (500 calls, upstream time excluded)    | 4.05 ms  | 8.91 ms  |
| Same call with a JMESPath projection (100 calls, upstream time excluded)          | 3.84 ms  | 8.82 ms  |
| `mcp_search_tools` with a `tags` filter over 1,000 operations (200 searches)      | 14.52 ms | 19.20 ms |
| `mcp_search_tools` without a filter over the same 1,000 operations (200 searches) | 15.96 ms | 18.99 ms |

The tag search is well under the epic's 200 ms P95 target; the test fails above it. D1 and Workers
timings are still not measured.

Tests: [`gateway-api-vault-p1.test.ts`](../../packages/core/test/gateway/gateway-api-vault-p1.test.ts)
covers each decision above against [`fake-rest.ts`](../../packages/core/test/upstream/fake-rest.ts)
(request counters, two canary secrets): per-environment destinations, variables and credentials;
approvals bound to the environment and voided by a destination change; the `deny` and `approve`
bindings; revocation and rotation with zero sends; 401 and 403; tenant separation; bounded
timeouts; the secret-free export; the search, describe, call and filter demo; projections in both
syntaxes and their refusals; cursor, page and link pagination with a cross-origin next link refused;
binary and oversized answers as artifacts; tag search never returning an inaccessible operation; a
pinned call refused once its grant is revoked; refresh for clients with and without `listChanged`;
and the flag-off meta-tool schemas.

## Rejected alternatives

- **Controls as reserved arguments** (`_projection` in a tool's arguments): every generated schema
  would carry them and an upstream parameter could collide with them.
- **One fingerprint per environment in the catalog.** It would multiply catalog rows by
  environments; binding the approval to the selected environment's fingerprint gives the same
  guarantee for the calls that need a decision.
- **Falling back to the connection credential when an environment's own is removed.** A removal
  would silently send another secret.
- **Following pages for writes.** Reading more would repeat the write.

## Rollback

Unset `API_VAULT_ENABLED`, as for the first phase. Migration `0042` only adds nullable or defaulted
columns; nothing of the first phase reads them.

## Gaps and risks

- The environment policy binding is three values on the environment; per-environment policy rows,
  their audit history and an approval page that shows the environment prominently are P2 (#164).
- Connection health is one status for all environments: a 401 in `dev` marks the whole connection
  `auth_required`, and a later success with an environment's own credential does not restore it
  (a manager's test does).
- A non-active environment's destination change is not quarantined like the active one's: calls to
  it that policy allows go out at once (approvals are voided). Managers own environments, and
  `invoke: approve` makes every call in one wait for a person.
- Artifacts hold the raw binary body for their TTL. A body is stored only when none of its bytes,
  read as Latin-1 and as UTF-8 and with JSON, HTML and percent escapes decoded, shows a form of the
  credential `stripSecrets` knows (otherwise it is withheld as `redacted`); compressed or otherwise
  transformed copies are not recognised.
- A next link never carries the credential back: its query parameter is dropped together with
  every name an upstream framework may read as the same one (case-folded, `.`, space, `+` and
  brackets as `_`) and every parameter whose value holds a secret form; the credential is then set
  again from the store. The same name variants are refused as operation query parameters, fixed
  query values and paging parameters, at build time. Next links whose path holds an encoded slash
  or backslash (`%2F`, `%5C`) are refused.
- An environment added as active is inserted inactive and activated in the same batch only once
  its row exists, so a racing insert that writes nothing never leaves the connection without an
  active environment.
- With `API_VAULT_ENABLED` off the scheduler does not select REST connections, so they record no
  refresh failure and take no slot. An idle service tenant's REST operations and environments are
  deleted with its connections by the `api_vault_forget_connection` trigger (migration `0043`),
  not by more purge statements, which would push the purge's fixed statement count past the
  Workers Free run budget.
- A REST call costs 12 D1 queries for a read, 14 for a write held for approval and 17 for the
  approved write (which reads its definitions again before sending), against the Workers Free
  limit of 50 per invocation
  ([`gateway-api-vault-hardening.test.ts`](../../packages/core/test/gateway/gateway-api-vault-hardening.test.ts)).
- Import of the exported document, OpenAPI import, versions and history are P2.
- Timings are node:sqlite only; the D1 and Workers benchmark is still owed before the flag is on.

## Recommendation for the next phase

**Go**, with the risks above tracked: every acceptance check holds with zero unauthorized sends and
zero exposed canaries, and the measured overhead and search latency are far inside the targets.
P2 should add import, versions and per-environment policy and history, and run the benchmark on
Workers with D1.
