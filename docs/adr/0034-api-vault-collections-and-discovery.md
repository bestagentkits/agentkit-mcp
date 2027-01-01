# ADR 0034: Personal REST collections and progressive MCP discovery (API Vault, second phase)

Status: accepted for the API Vault epic's second phase (personal cloud REST, MCP discovery and
execution) on 2026-12-17 by the owner-directed run that implemented it. It builds on
[ADR 0033](0033-api-vault-rest-execution.md) and ships behind the same flag, `API_VAULT_ENABLED`, off
by default. The owner may revise any decision below before an operator turns it on.
Since [ADR 0091](0091-a-fixed-core-of-tools.md) no operation is listed as a tool, pinned or not.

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
   a credential, never a value. Import of that document, with OpenAPI, Postman, cURL and dotenv
   import and versions, is [ADR 0035](0035-api-vault-import-export-versions.md).
2. **Environments carry variables, their own credential and a call policy binding.**
   - _Variables_ fill `{placeholder}` path segments as before, and `{{name}}` references in the
     path and in an operation's new fixed `headers` and `query` values. A value is validated as one
     path segment (no slash, backslash, encoded slash, dot segment or control character) and is
     only ever placed as a percent-encoded segment, a header value or a query value, so it can never
     change the origin or leave the base path the environment's base URL decides.
   - _No literal secret in a definition._ Fixed headers, fixed query values and variables are
     stored, listed, exported and shown on approval pages in clear, and are not scrubbed from
     answers, so a name that denotes a credential (`isCredentialKey` of the response cache, plus
     `x-auth`, `x-token`, `x-session`, `x-csrf` and similar, which covers `x-auth-token`, `api-key`
     and `access_token`) or a value the audit scrubbers would change (bearer and basic credentials,
     JWTs, prefixed keys such as `sk_live_…`, URL userinfo) is refused when it is saved, the same rule
     that refuses literal credentials in workflow templates
     ([`literal-secrets.ts`](../../packages/core/src/apivault/literal-secrets.ts)). The error points at
     the environment credential. The export replaces any such value stored before the rule with
     `[redacted]`.
   - _Own credential_: `POST .../environments` takes an optional `credential`, and
     `PUT`/`DELETE .../environments/{envId}/credential` set, replace or empty it. It is sealed with
     the data keyring under the owner, connection and environment (a slot copied elsewhere does not
     open), and the environment's `secretRef` becomes `environment:<id>`. Emptying keeps that
     reference, so the environment sends nothing (`auth_required`) and never falls back to the
     connection's credential. Setting or emptying the credential of the _active_ environment
     rebuilds the catalog in the same request, since its placement joins every fingerprint there:
     a first credential (such as one set after an import that left the environment waiting; in Automatic
     mode see [ADR 0056](0056-api-drafts-in-automatic-mode.md)), a
     removal, or a move to another header or type quarantines the operations until they are
     approved again, and a value-only replacement keeps their fingerprints. (Found by the beta
     qualification: before, the catalog kept the old fingerprints and every call answered
     `stale_definition` until a manual refresh.) Credential types are those of the first phase:
     bearer, basic and API key in a header or one query parameter, all added only at send time.
     Like a connection's credential (ADR 0002 §3), a slot sealed under a key that is no longer
     current is re-sealed with the current key when a call reads it (compare-and-set on the IV that
     was read, not an edit of the environment), so an operator can retire an old data key once
     every credential was used.
   - _A key stays with its host._ A credential is sent only to the host (scheme, name and port) it
     was entered for. That host is stored next to the sealed credential and compared with the base
     URL of the call where the credential is opened, both read with the credential itself, so no
     order of moves, additions, activations or replacements pairs a key with another host. It holds
     for an environment's own credential (the environment's host when it was entered), the
     connection's (the active environment's host then) and a workspace member's
     ([ADR 0039](0039-api-vault-sharing-and-limits.md)); an OAuth grant already names its origin
     ([ADR 0044](0044-api-vault-protocols.md)). An environment at any other host answers
     `auth_required` and shows `needsCredential` until a person enters a key for it. Nothing is
     deleted: moving back finds the key still there, and another path on the same host keeps it.
     Every route that replaces a credential, the device route included, also takes the `baseUrl` the
     person was shown and refuses the change (`version_stale`) when it would be stored for another
     host by now. A credential
     stored before this rule keeps the hosts it was already sent to at the time of the upgrade;
     replacing it binds it to one.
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

   _No write brings an environment's approval back._ The catalog's approvals are those of the
   active environment: its id, origin, base URL, variables, credential query parameter, secret
   reference and credential placement join every operation's fingerprint. A write that changes any
   of them, or which environment is active (an environment added or updated as active, an update of
   the active one, its own credential set, replaced with another type or header names, or emptied,
   an import apply that replaces it or its credential, and a REST connection's own credential
   replaced with another placement while the active environment sends it), forgets the catalog
   approval of every operation of the connection in the same batch (a manager's hold is kept). So
   going back to a destination, variables, credential placement or environment approved before
   (A, B, A) leaves the operations quarantined until a client other than their editors approves
   them, as an operation edited back does (ADR 0035 §9). A write that leaves the binding as it was (the
   same values written again, or a credential value replaced in place) keeps the approvals.
   _Non-active environments:_ no catalog approval covers them, so a write to one forgets none; when
   it is later activated, the activation itself forgets the approvals. A call approval is bound to
   the fingerprint in the environment it was requested in, so a change of the base URL, variables
   or credential query parameter of any environment (active or not, through its update route or an
   import apply) voids every call approval of the connection still usable in the same batch, as a
   credential change does (decision 4): changing the environment back cannot revive one.
4. **Revocation voids in-flight approvals.** Setting, replacing or removing an environment
   credential, removing an environment, and replacing a REST connection's own credential each void
   every approval of the connection that could still be used (pending or approved, not consumed),
   in the same batch as the change. The next call is refused before anything is sent when its
   secret is gone. A call already in progress is bound to the state it was prepared from: before
   each further page it re-reads one stamp of its environment (revision, `invoke`, secret
   reference), the sealing of the connection's credential when it sends that one, and whether the
   connection is enabled, and stops (`pagination.stop: "revoked"`, keeping the pages already read)
   when the environment was edited, denied or deleted or the credential replaced or removed. An
   approved call re-reads everything before its first send (ADR 0033).
5. **Credentials refused upstream.** Only HTTP 401 is a refusal of the credential (`auth_required`,
   nothing of the answer returned, outcome known). In the active environment it marks the connection
   `auth_required`, whose status speaks for the active environment. In any other environment it
   marks only that environment (`authStatus: "auth_required"` on the environment, migration
   `0044_api_vault_environment_auth`), so an invoker selecting another environment can never change
   the connection's health or stop its scheduled refresh. A later call in the same environment that
   the upstream answers (at the same revision) clears the mark, and so does setting its credential;
   in the active environment a later answer restores `connected` for the environment's own
   credential as for the connection's. A manager's `POST /connections/{id}/test` checks the active
   environment's secret and restores `connected` too. HTTP 403 forbids this request, not the
   credential: it answers `upstream_forbidden` with `status: 403` and `outcome: "sent"`, its body
   unread, and changes no health.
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
7. **Projection** is for `read` operations only (`projection_refused` for any other, before anything
   is sent or held for approval: a filter that failed on a write's answer could hide that the write
   ran). It compiles before anything is sent (`invalid_projection`, `projection_too_complex`, with
   the bounded engines of the first phase) and applies to the scrubbed, parsed JSON body, after
   pages are merged and before the result cap: a projected call may read up to four times
   `UPSTREAM_MAX_RESULT_BYTES` (never past 32 MiB) and is answered only when the projected value fits
   the cap (`too_large` otherwise). Once the request was sent, a projection that cannot apply (the
   body is not JSON, is binary, empty or withheld, or the expression fails on it) is never reported
   with a code that means "nothing was sent": it answers `projection_failed_after_send` with the
   HTTP `status`, `outcome: "sent"` and a `reason`. JSONPath answers the selected nodes as a list,
   JMESPath one value.
8. **Pagination** is declared per operation (`pagination`, validated by `parsePaginationSpec`:
   `cursor`, `page`, `offset` or `link` style with page and item caps) and joins the fingerprint
   binding. Only a `read` operation is paged (`pagination_refused` for any other, before anything
   is sent; `pagination_unsupported` without a spec). `page.cursor`, `page.page` or `page.offset`
   passes one position through (it must be the spec's style); `page.follow` (1 to 3) reads that many
   more pages and merges their items into `body`. Every page is one request of the call's budget
   (four), shares the operation's deadline and one byte budget, and a `link` page is followed only
   on the same origin and under the spec's path prefix (the credential's query parameter is set
   again from the credential, never taken from the link). A `pathPrefix` must be a plain path (no
   `%`, no dot segment) at or below the base path of every environment of the connection: checked
   when the operation or an environment is saved (`invalid_operation`) and again before a call is
   sent (`invalid_pagination`, nothing sent). Every answer of an operation with a spec carries
   `pagination: {pages, items?, next, more, stop?}`, where `next` is the `page` control that reads
   the following page, computed from the page the request actually read, whether its page, offset
   or cursor came from the `page` control, an argument or a fixed query value.
9. **Binary and oversized answers.** Where the instance serves artifacts (`ARTIFACTS_ENABLED` with
   storage, not for an enterprise principal), a binary body, or a JSON or text body still larger than
   the result cap, is stored as an artifact of the caller through the artifact service (quota, size
   limit, content inspection, expiry, owner scoping, audit) and the result carries `artifact`
   (id, size, type, digest, expiry and a short-lived download target that needs its intent header)
   instead of the body; such a result is never cached. A binary body is scanned for every encoded
   form of the credential first and withheld (`bodyOmitted: "redacted"`) when it holds one, since it
   cannot be scrubbed. An oversized JSON or text body is scrubbed on its decoded form first, and its
   stored bytes pass the same final check: no artifact is stored unless no form of the credential
   (JSON, HTML and percent escapes decoded, read as Latin-1 and as UTF-8) shows in its bytes. Without
   artifacts, a binary body is withheld with a `notice`, and an oversized one is refused with
   `too_large` as before (the #26 limit). A projection on such an answer is refused after sending
   (see 7).

   _Memory._ The body is read once into one buffer (sized from `Content-Length` when declared,
   otherwise grown by doubling up to the call's byte budget), never as chunks plus their
   concatenation; a declared binary type is never decoded into a string. With N the body size: a
   binary body holds the buffer (N), one Latin-1 view of it for the credential check (N, one byte
   per character), the escape-decoding rounds of that check when it has escapes (each at most N, one
   at a time) and a UTF-8 decoding only when it is not ASCII (up to 2N); the same buffer is handed to
   the artifact service. An oversized JSON body holds the buffer, its decoded text, the parsed and
   the scrubbed value, one serialization (measured without encoding it) and that serialization's
   bytes, which are checked and stored as they are: about 5 to 6 N at its peak, where it was about
   8 N before (it was serialized and encoded twice). The read is capped at the binary ceiling, the
   smaller of `ARTIFACTS_MAX_BYTES` (10 MiB by default) and 32 MiB, so a call peaks near 60 MB at
   the default and could pass a 128 MB Workers isolate only near the 32 MiB ceiling (see Gaps).
10. **Discovery.** `mcp_search_tools` takes an optional `tags` filter (every tag must match) while the
    flag is on; operation tags are copied into a text column (`,a,b,`) so the filter is one query, a
    scan of the owner's operations through the primary key's `owner` prefix (`instr` cannot use an
    index on the column, so none is added; the benchmark below measures it at 1,000 operations),
    and it narrows candidates before ranking, together with the profile and `discover` policy
    filters, so an inaccessible operation is never returned or ranked. A collection is a server, so
    `server` filters by collection; name and description were already searched. Schemas load on
    demand with `mcp_get_tool`, profiles pin tools, and every pinned or direct call goes through
    `invokeTool`, which rechecks the profile, discover and invoke policy and the fingerprint on each
    call. Clients that support `listChanged` learn of new or changed operations through the change
    feed (each catalog rebuild bumps the tool revision, and a listening client receives
    `notifications/tools/list_changed` once a new operation is approved); clients without it keep
    using the meta-tools, which always read the current catalog. With the flag off, the listings of
    `mcp_call_tool`, `mcp_search_tools` and directly listed tools are byte for byte those of the
    release before this phase, and REST controls in a direct call's `_meta` are ignored like any
    unknown `_meta` key.
11. **Storage.** Migration `0042_api_vault_environments` adds the sealed credential columns and
    `invoke_policy` to `api_environments` and `tags` to `api_operations` (filled from existing
    definitions). Migration `0044_api_vault_environment_auth` adds `auth_status` to
    `api_environments` (see 5).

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

D1 queries per call (node:sqlite counting each statement, a batch's statements counted one each),
pinned in [`gateway-api-vault-p1-hardening.test.ts`](../../packages/core/test/gateway/gateway-api-vault-p1-hardening.test.ts)
and [`gateway-api-vault-hardening.test.ts`](../../packages/core/test/gateway/gateway-api-vault-hardening.test.ts),
against the Workers Free limit of 50 per invocation:

| Call                                                             | Queries |
| ---------------------------------------------------------------- | ------- |
| `read` in the active environment                                 | 12      |
| `read` in a selected, non-active environment with its own secret | 14      |
| Paged `read` following 2 more pages (one stamp check per page)   | 14      |
| `read` whose oversized answer is stored as an artifact           | 26      |
| Write held for approval                                          | 14      |
| Approved write (definitions read again before sending)           | 17      |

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
[`gateway-api-vault-p1-hardening.test.ts`](../../packages/core/test/gateway/gateway-api-vault-p1-hardening.test.ts)
pins the hardening after the independent QA: projections refused on writes and failing after send
with the status; deep escaped echoes never stored with a form of the secret; further pages stopped
when the connection or environment credential is replaced, the environment denied or deleted;
`pagination.next` from an argument page; link prefixes refused at save and at call; 403 and
another environment's 401 leaving the connection alone and a later answer restoring health;
environment credentials re-sealed under a rotated keyring; literal secrets refused and redacted
from the export; the byte-identical flag-off listing and ignored `_meta` controls; a
`notifications/tools/list_changed` reaching a listening client; and the D1 query counts above.
[`scheduled-refresh.test.ts`](../../packages/core/test/gateway/scheduled-refresh.test.ts) checks that
an idle service tenant's purge leaves no sealed environment credential.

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

Unset `API_VAULT_ENABLED`, as for the first phase. Migrations `0042` and `0044` only add nullable or
defaulted columns; nothing of the first phase reads them.

## Rollout notes

- Every REST tool catalogued before this phase gets a new fingerprint once: `REST_OUTPUT_SCHEMA`,
  which the fingerprint hashes, gained `artifact` and `pagination`. With the flag on, the first
  rebuild after the upgrade quarantines those tools for review, voids their pending approvals and
  drops their reviewed cache rules. Accepted while the feature is unreleased (the flag is off by
  default); MCP tool fingerprints are unchanged.
- A stored definition with a credential-named or credential-looking fixed value no longer parses
  (it is refused like any invalid stored row, fail closed); such an operation must be saved again
  without it, its secret moved to the environment credential.

## Gaps and risks

- The environment policy binding is three values on the environment; per-environment policy rows,
  their audit history and an approval page that shows the environment prominently are P2 (#164).
- Health is per environment only for upstream refusals (401) of a non-active environment; the
  manager's `POST /connections/{id}/test` checks the active environment only. An environment's
  recorded refusal is shown in its view (`authStatus`), not in attention signals yet.
- The check before each further page compares a stamp, so a re-seal of the connection's
  credential by another call during a key rotation also stops a walk (`revoked`); this is rare,
  and calling again reads the remaining pages. The comparison is against what the call actually
  used (the environment row it read and the sealing of the credential it opened), so no change
  that commits after those reads goes unseen by a later page.
- An oversized JSON body near the 32 MiB ceiling can peak around 5 to 6 times its size in heap
  (decision 9); operators who raise `ARTIFACTS_MAX_BYTES` past about 16 MiB on Workers should keep
  REST artifacts in mind. A streaming credential scan over byte windows was not adopted, because a
  bounded window cannot keep the every-decoded-form guarantee for nested escapes.
- A non-active environment's destination change is not quarantined like the active one's: calls to
  it that policy allows go out at once (its usable call approvals are voided in the change's batch,
  decision 3), but without the key, which stays with the host it was entered for. Managers own
  environments, and `invoke: approve` makes every call in one wait for a person. Activating it later
  forgets the catalog approvals, so its operations are reviewed then.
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
- Import of the exported document, OpenAPI import and versions are in
  [ADR 0035](0035-api-vault-import-export-versions.md); per-environment policy and call history
  are in [ADR 0036](0036-api-vault-policy-and-history.md).
- Timings are node:sqlite only; the D1 and Workers benchmark is still owed before the flag is on.

## Recommendation for the next phase

**Go**, with the risks above tracked: every acceptance check holds with zero unauthorized sends and
zero exposed canaries, and the measured overhead and search latency are far inside the targets.
P2 should add import, versions and per-environment policy and history, and run the benchmark on
Workers with D1.

**Alpha (2026-12-17, after the independent QA of this phase): Go** for an Alpha behind
`API_VAULT_ENABLED` on a non-production instance. Both major findings are fixed and pinned by
regression tests: a projection is refused on writes before anything is sent, and a failure after
sending carries the status and `outcome: "sent"`; no artifact is stored unless its bytes pass the
every-form credential check. The minor findings are fixed (revocation stops further pages,
`pagination.next` follows the page read, link prefixes stay under the base path, 403 and other
environments' 401 no longer mark the connection, environment credentials re-seal, literal secrets
are refused and never exported) or documented (fingerprint churn once, memory peaks). Hold a
production enablement until the D1 and Workers benchmark has run and the per-environment policy
model of P2 makes `approve` the default for non-active environments.
