# ADR 0033: REST connections behind one governed dispatcher (API Vault, first phase), off by default

Status: accepted for the API Vault epic's first phase (gateway feasibility and execution boundaries)
on 2026-12-17 by the owner-directed run that implemented it. The feature ships **disabled** behind
its own flag, `API_VAULT_ENABLED`, on top of the `gateway` module. The owner may revise any decision
below before an operator turns it on.

## Context

The API Vault epic asks for personal and workspace REST APIs that agents can call through the
gateway, under the same governance as MCP tools, with credentials that never reach the agent. Its
first phase asks two questions: can the gateway execute plain HTTP APIs without a second governed
path (feasibility), and where are the boundaries of that execution (who may edit, call and approve,
what may leave the gateway, and what an agent can and cannot influence)?

The gateway already has the pieces. MCP over MCP (#2) made `invokeTool`
([`invoke-tool.ts`](../../packages/core/src/modules/gateway/invoke-tool.ts)) the single governed
call path: rate limit, discovery and profile filter, fingerprint pin, invoke policy, argument
validation against the catalogued schema, approvals bound to fingerprint and argument digest,
SafeFetch egress, outcome-unknown semantics, audit and telemetry. The unified discovery layer (#91,
[ADR 0025](0025-unified-discovery-and-decision-layer.md)) searches and routes over catalog rows,
whatever produced them. What was missing is a source of catalog rows other than an MCP server's
`tools/list`, and a final step that speaks HTTP instead of MCP.

## Decision

1. **A connection kind, not a second gateway.** `upstream_connections.kind` is `mcp` (default) or
   `rest`; one REST connection is one API collection. Anything that is not `mcp` reads as `rest`
   (fail closed). Every MCP-only path refuses a REST connection: `targetFor` throws, OAuth start
   answers `409 oauth_not_supported`, and testing a REST connection sends no request (it checks the
   flag, the active environment, the destination and the credential only)
   ([`connection-model.ts`](../../packages/core/src/upstream/connection-model.ts),
   [`upstream-ops.ts`](../../packages/core/src/modules/gateway/upstream-ops.ts),
   [`rest-connection-ops.ts`](../../packages/core/src/apivault/rest-connection-ops.ts)).
2. **Operations and environments are stored definitions.** An operation is a name, title,
   description and tags, a method, a `{param}` path template, path, query and header parameters
   with scalar JSON schemas (query may be an array of scalars), an optional JSON body (never on GET
   or HEAD), a declared risk (`read`, `write`, `destructive`; default `unknown`, which the gateway
   risk model treats like a write) and optional response hints and timeout. An environment is a
   name, a public HTTPS base URL (origin plus optional path prefix), non-secret variables for path
   placeholders, the credential's placement (headers, or one query parameter for an `api_key`) and
   a secret reference, today always `connection:<id>`, the connection's sealed credential (per
   environment credentials are a later phase). Exactly one environment per connection is active.
   Every row carries its owner; bounds: 1,000 operations per connection, 50 per request, 10
   environments, 64 parameters, 16 KiB per schema, 32 KiB per definition, 256 KiB request body,
   1 to 30 s timeout ([`model.ts`](../../packages/core/src/apivault/model.ts),
   [`store.ts`](../../packages/core/src/apivault/store.ts), migration `0041_api_vault_rest`).
3. **The catalog is generated, so every gateway feature applies unchanged.** A refresh of a REST
   connection rebuilds its catalog rows from its operations and active environment through the
   same `catalog.refresh` as an MCP upstream: search, profiles, policies, approvals, quarantine,
   response cache, workflows and monitoring see ordinary tools. Each tool's input schema is
   generated (`additionalProperties: false`, parameters by name plus `body`), its annotations and
   stored risk come from the declared risk, and its output schema is `{status, headers, body,
   bodyOmitted?}` ([`rest-catalog.ts`](../../packages/core/src/apivault/rest-catalog.ts)).
4. **The fingerprint covers the destination.** `toolFingerprint` takes an optional `binding` that
   joins the hash only when present, so MCP fingerprints are unchanged. For a REST tool the binding
   is the method, path template, parameter names and locations, body media, risk and the active
   environment's id, origin, base URL, variables, credential placement and secret reference. Any
   edit of an operation and any retargeting of an environment therefore quarantines the tool until
   a person approves the new fingerprint, and voids pending approvals (they bind the fingerprint).
   At call time the adapter recomputes the fingerprint from the stored rows and refuses with
   `stale_definition` when it no longer matches the catalog row (an edit that has not been
   refreshed yet), marking the catalog stale.
5. **One dispatcher, branching only at the last step.** `invokeTool` stays the only governed path.
   For a REST connection it calls the execution adapter's `prepare` after the invoke policy and
   argument validation and **before** any approval is requested or used up: the request is built
   and checked against the stored definitions (flag, environment, secret reference, fingerprint,
   credential, arguments), so a call that could never be sent costs no approval and reaches no
   approver. Inside the existing upstream span, budget and outcome handling, the final step is
   `adapter.send` instead of `callTool`; everything after it (cache store, `restoreConnected`,
   failure recording, audit) is shared. The only other edits to `invokeTool` are the trace fields
   and a `used` credential variable for scrubbing.
6. **Execution adapter and tracing contract.**
   [`execution-adapter.ts`](../../packages/core/src/apivault/execution-adapter.ts) defines
   `ExecutionAdapter<Prepared>`: `runtime` (`cloud` now, `device` later), `prepare(input)` that
   sends nothing and returns the prepared call or a refusal code, and `send(prepared, {signal,
   instrument, trace})`. The cloud adapter
   ([`cloud-rest-adapter.ts`](../../packages/core/src/apivault/cloud-rest-adapter.ts)) sends through
   `ctx.upstreamFetch`; a device adapter would relay the same prepared call to a paired device and
   must keep the same refusal codes and result shape. The trace is `{traceId, agentId, sessionId,
   invocationId}`: `traceId` is the W3C trace id of the call (issued when telemetry is off),
   `agentId` the OAuth client id, `sessionId` the MCP session when the transport has one. The
   audit row of every REST call carries `runtime`, `traceId`, `agentId` and `sessionId`; the span
   carries only `gateway.execution.runtime`, since client and session ids stay out of exported
   telemetry; the outgoing request carries `traceparent` when telemetry is on.
7. **Request building rules** ([`request-builder.ts`](../../packages/core/src/apivault/request-builder.ts)).
   Path arguments and variables are percent-encoded per segment and refuse `/`, `\`, encoded
   slashes or backslashes, `.` and `..`, empty values and control characters; the built URL must
   keep the stored origin, start with the stored base path and equal its own normalized form.
   Query values refuse control characters. Only header parameters the definition declares are
   sent; reserved names (host, authorization, cookie, content and transfer framing, hop-by-hop,
   origin, referer, forwarding, `x-real-ip`, `x-api-key`, trace context, `accept-encoding`, and the
   `proxy-`, `x-forwarded-`, `sec-`, `cf-` and `mcp-` prefixes) and the credential's own header
   names are refused at save and at build time, and values must be visible ASCII without CR or LF.
   The credential (`bearer`, `basic`, `api_key` in headers or one query parameter; an OAuth
   credential is refused) is added only here, at send time.
8. **Egress.** Every send goes through SafeFetch with the deployment's destination policy (DNS
   checked on every call, pinned at connect time on Node), `maxRedirects: 0`, the operation's
   timeout and the deployment's result byte cap. Private and metadata targets are refused when an
   environment is saved and again at call time; only the operator's
   `UPSTREAM_ALLOW_PRIVATE_NETWORKS` opts in. A 3xx answer is never followed.
9. **Results and outcomes.** The result is a `CallToolResult` whose `structuredContent` is
   `{status, headers, body}`: headers from an allow-list (content type, ETag, Link, Location,
   request ids, rate-limit and paging headers; never `set-cookie`), body as JSON when it parses,
   text otherwise, omitted for binary or empty bodies. A non-2xx answer sets `isError`; a 401 marks
   the connection `auth_required`. Outcome semantics are those of an MCP call: a destination
   refusal is known not to have run; a timeout, an oversized answer or a redirect on an operation
   that is not `read` reports `outcome: "unknown"` and `retryable: false`.
10. **Scrubbing.** The credential's values, raw, percent-encoded, base64, base64url and
    Basic-decoded, are scrubbed from the body text before parsing, from each parsed string, from
    allow-listed headers and from error text, with the same `stripSecrets` the MCP path uses. If a
    serialized result still holds a credential form after that, the body is withheld
    (`bodyOmitted: "redacted"`). Audit rows hold ids, codes and digests, never values.
11. **Rights separation.** Editing a REST connection, its operations or environments needs
    `mcp:manage` without `mcp:invoke` (the management gate's separation of duties). Invoking needs
    `mcp:invoke` and goes only through MCP. Approving a changed or non-`read` operation is a
    person's decision on the approval or tool fingerprint, never the requesting client. Sharing a
    connection across owners or workspaces is deferred: every row is owner-scoped and another
    owner's connection is invisible (404).
12. **Management API.** `POST /api/v1/connections` with `kind: "rest"` creates the connection with
    its first environment and operations; CRUD under `/api/v1/connections/{id}/operations` and
    `/api/v1/connections/{id}/environments`. Changes commit in one batch with their audit record
    (`gateway.connection.add`, `gateway.api_vault.operation.add|update|remove`,
    `gateway.api_vault.environment.add|update|remove`), guarded on the owner's REST connection,
    and rebuild the catalog; the active environment cannot be deleted. Documented in
    [`docs/openapi.yaml`](../openapi.yaml) under the `api-vault` tag
    ([`rest-api-vault.ts`](../../packages/core/src/modules/gateway/rest-api-vault.ts)).
13. **Own flag.** `API_VAULT_ENABLED` (off by default) needs the `gateway` module and is refused at
    startup without it ([`config.ts`](../../packages/core/src/config.ts)). Off, `kind: "rest"` is
    refused with `invalid_request`, no route is mounted, and a REST connection left from earlier
    sends nothing: calls answer `api_vault_disabled`, refresh and test fail with the same code.

## Measured baseline

`API_VAULT_BENCH=1 npx vitest run test/bench/api-vault-benchmark.test.ts` in `packages/core`
([`api-vault-benchmark.test.ts`](../../packages/core/test/bench/api-vault-benchmark.test.ts)),
node:sqlite, in-process MCP client and REST upstream, on an Intel Xeon @ 2.30 GHz x4, Node 22,
2026-12-17:

| Measure                                                                                              | P50      | P95      |
| ---------------------------------------------------------------------------------------------------- | -------- | -------- |
| Gateway overhead of a governed `read` call, 500 calls after 25 warm-up calls, upstream time excluded | 3.97 ms  | 9.28 ms  |
| Same calls, end to end                                                                               | 4.03 ms  | 9.33 ms  |
| `mcp_search_tools` over a connection with 1,000 operations, 200 searches                             | 13.74 ms | 16.55 ms |

The overhead includes the in-process MCP transport, token check, policy, catalog lookup, request
build, destination check, scrubbing and audit. The test fails above 50 ms (overhead) or 150 ms
(search) at P95, which only catches order-of-magnitude regressions. D1 and Workers timings are not
measured here.

## Rejected alternatives

- **A separate REST call tool or route.** A second path would have to repeat every check of
  `invokeTool` and would drift from it.
- **Translating OpenAPI documents on every call.** Stored, validated definitions make the
  fingerprint and the review meaningful; import from OpenAPI is a later convenience on top.
- **Following same-origin redirects.** Simpler to refuse all of them than to reason about
  credentialed redirects; an API that needs one can be modelled as two operations.
- **Letting arguments set any header.** Credential and framing headers would become agent-controlled.

## Rollback

Unset `API_VAULT_ENABLED`: the routes answer 404, `kind: "rest"` is refused, and existing REST
connections send nothing (`api_vault_disabled`). The migration `0041_api_vault_rest` only adds the
`kind` column (default `mcp`) and the `api_operations` and `api_environments` tables; MCP
connections are unaffected. Deleting a REST connection removes its operations and environments.

## Gaps

- One credential per connection; per-environment credentials, OAuth for REST APIs and secret
  rotation per environment are later phases. (Per-environment credentials, rotation and the
  discovery and execution controls followed in [ADR 0034](0034-api-vault-collections-and-discovery.md).)
- No OpenAPI or Postman import yet; definitions are entered as JSON.
- No device adapter yet; the contract is defined but only `cloud` exists.
- Workspace sharing of collections and their rights model are deferred.
- Workers egress keeps the DNS-rebinding residual risk of every upstream (see the threat model's
  SSRF section).
- Bodies are JSON only; form, multipart and binary request bodies are not supported, and binary
  responses are omitted.
- The credential is unsealed during `prepare`, after policy and argument checks but before an
  approval decision; it stays in memory and is never logged.

## Recommendation for the next phase

**Go.** The REST path reuses the whole governed pipeline with a small, contained change to
`invokeTool`; every acceptance check (stale approval after an edit, destination change, redirect,
private and metadata targets at save and call time, traversal and header injection, echo and error
scrubbing, policy deny, flag off, cross-owner isolation) holds with zero unauthorized sends and zero
exposed canaries, and the measured overhead is a few milliseconds. The next phase should add
per-environment credentials and OpenAPI import, and run the benchmark on Workers with D1 before the
flag is turned on anywhere.

Tests: [`gateway-api-vault.test.ts`](../../packages/core/test/gateway/gateway-api-vault.test.ts)
(against [`fake-rest.ts`](../../packages/core/test/upstream/fake-rest.ts)),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts),
[`modules.test.ts`](../../packages/core/test/modules.test.ts).
