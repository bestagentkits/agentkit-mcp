# Build with AK compatibility and migration

The `build_with_ak` module serves the standalone Build with AK MCP's remote tools, prompts and
resources from the gateway ([ADR 0009](adr/0009-first-party-build-with-ak-module-and-token-exchange.md)).
This page compares the two contracts item by item, says what is verified and how, and explains how
the old and new endpoints coexist. Code and tests own the behavior; this page points to them.

## Baselines and evidence layers

- **Standalone contract:** the MIT Build with AK toolkit at commit `f906d558`. Its MCP surface
  (`src/mcp/{tools,prompts,resources,tool-scopes}.ts`, `src/contracts/`, `src/client/`) is unchanged
  since `53c1d241`, the commit the module was ported from. Recheck the toolkit before relying on
  this table.
- **Build with AK API:** the route claims below (paths, scopes, `STALE_REVISION`,
  `LISTING_QUOTA_EXCEEDED`, `SLUG_TAKEN`, the submit state machine, `referralConversions: null`,
  `/slug-availability`, and `/media` with its `limit`/`cursor` paging) were read from the API
  source at its integration branch head `3c15e1f8` (2026-12-04). Recheck them before relying on
  them.
- **Gateway module:** [`packages/core/src/modules/build-with-ak/`](../packages/core/src/modules/build-with-ak/).
- **Evidence:** UNIT means an in-process test with the TypeScript SDK client against a fake
  authorization server and a fake Build with AK API
  ([`fake-build-with-ak.ts`](../packages/core/test/build-with-ak/fake-build-with-ak.ts)) in
  [`build-with-ak.test.ts`](../packages/core/test/build-with-ak/build-with-ak.test.ts) (BASE) or
  [`build-with-ak-compat.test.ts`](../packages/core/test/build-with-ak/build-with-ak-compat.test.ts)
  (COMPAT). The fake models the API's ownership, scope, quota, CAS, submit state and audience checks;
  it does not prove the real API's behavior. For the live listing check and its limits, see
  [remaining evidence](#remaining-evidence-staging-end-to-end).

Status values: **parity** (same name, input schema and request; output passed through as the API
answers it), **parity+** (parity, plus a documented improvement or additive extension; calls valid on the standalone server behave the same), **differs** (an intentional,
documented difference), **local-only** (not served remotely by design).

## Error envelope

The standalone server answers a failure as `{"error": "<message>", "code": "<CODE>"}`. The gateway
answers with its typed envelope (ADR 0009, decision 7):

```json
{
  "error": {
    "code": "conflict",
    "message": "...",
    "remediation": "...",
    "status": 409,
    "apiCode": "STALE_REVISION",
    "legacyCode": "STALE_REVISION",
    "details": {}
  }
}
```

- `code` is the gateway code; `apiCode` is the API's own code when it sent one; `details` is the
  API's details object, scrubbed and capped at 4 KiB (the standalone server drops it, so the quota
  and `purchaseUrl` of `LISTING_QUOTA_EXCEEDED` now reach the caller as its tool description says).
- `legacyCode` is the `code` the standalone server would have returned for the same failure, so a
  migrating client changes `body.code` to `body.error.legacyCode` and keeps its handling. It is
  absent where the standalone server sets none. A remote resource read (`build-with-ak://remote/*`)
  that fails carries the same `legacyCode` in its JSON-RPC error `data` (COMPAT
  `remote resource read`).
- The gateway passes an API `code` on (as `apiCode`, and as `legacyCode` where the standalone server
  uses the API code) only when it matches `^[A-Za-z0-9_.-]{1,64}$`, so an arbitrary upstream string
  is never echoed. A code that fails the pattern is dropped and `legacyCode` falls back to the status
  mapping (`STALE_REVISION` for a 409, none for an unmapped status), where the standalone server
  passes the raw code through. No code the API sends today is affected (COMPAT `safe pattern`).

| Failure                                                | Standalone `code`                                              | Gateway `code`                                                                                                              | `legacyCode`                                                                               | Evidence                                                                             |
| ------------------------------------------------------ | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| API 401 / 403                                          | `AUTH_FAILED`                                                  | `auth_required` / `forbidden` or `insufficient_scope`                                                                       | `AUTH_FAILED`                                                                              | COMPAT `legacy error codes`                                                          |
| API 404                                                | `NOT_FOUND`                                                    | `not_found`                                                                                                                 | `NOT_FOUND`                                                                                | COMPAT                                                                               |
| API 409 (CAS, quota)                                   | API code, else `STALE_REVISION`                                | `conflict`                                                                                                                  | same as standalone                                                                         | COMPAT; BASE `passes the CAS conflict through`                                       |
| API 422                                                | `VALIDATION_ERROR`                                             | `invalid_arguments`                                                                                                         | `VALIDATION_ERROR`                                                                         | COMPAT                                                                               |
| API 429                                                | `RATE_LIMITED`                                                 | `rate_limited` with `retryAfterSeconds`                                                                                     | `RATE_LIMITED`                                                                             | COMPAT; BASE `maps rate limiting with Retry-After`                                   |
| Other API status (400, 5xx)                            | API code or none                                               | `invalid_arguments` / `upstream_unavailable` / `upstream_error`                                                             | API code or none                                                                           | COMPAT                                                                               |
| API unreachable / timed out / cancelled                | `NETWORK_ERROR` / `TIMEOUT` / `TIMEOUT`                        | `transport_error` / `timeout` / `cancelled`                                                                                 | same as standalone                                                                         | COMPAT `unreachable API`, `timeouts and cancellations`                               |
| Unknown template                                       | `UNKNOWN_TEMPLATE`                                             | `invalid_arguments`                                                                                                         | `UNKNOWN_TEMPLATE`                                                                         | COMPAT                                                                               |
| Image over the intent's `maxByteSize`                  | `FILE_TOO_LARGE`                                               | `too_large`                                                                                                                 | `FILE_TOO_LARGE`                                                                           | COMPAT                                                                               |
| Storage PUT failed / rejected / cancelled              | `R2_UPLOAD_FAILED` / `R2_UPLOAD_REJECTED` / `R2_UPLOAD_FAILED` | `upload_failed` / `upload_failed` / `cancelled`                                                                             | same as standalone                                                                         | COMPAT `storage PUT that fails`, `storage rejection`, `cancelled storage PUT`        |
| Payload over the decoded limit                         | `PAYLOAD_TOO_LARGE`                                            | MCP input validation error (schema `maxLength`): `isError` with plain text `Input validation error: ...`, no error envelope | none (the gateway's defensive `PAYLOAD_TOO_LARGE` branch is unreachable behind the schema) | BASE `refuses base64 text longer than the payload limit`, `exactly the schema limit` |
| Slug or media listing on the old remote                | `CAPABILITY_UNSUPPORTED` (always)                              | served through the API                                                                                                      | none                                                                                       | BASE `reorders blocks and checks slugs and media`                                    |
| Gateway-only (scope, exchange, redirect, response cap) | none (transport-level 401/403 or not applicable)               | `insufficient_scope`, `auth_required`, `exchange_unavailable`, `protocol_error`, `too_large`                                | none                                                                                       | BASE `authorization`, `result safety`                                                |

Successful results carry the same JSON. The gateway writes it compactly in the text block and also
returns objects as `structuredContent`; the standalone server pretty-prints the text.

## Tools

All 17 remote tools keep their names and titles, and all but one keep their descriptions and input
schemas (BASE `lists the standalone tools with their input schemas`). The exception is
`build_with_ak_list_media_assets`: its input schema adds the optional `limit` and `cursor`, and its
description adds the paging contract (see its row below). Scopes match the standalone
`MCP_TOOL_SCOPES`; each tool is listed only to a caller holding its scope and answers the HTTP 403
scope challenge otherwise (BASE `lists each tool only to a caller holding its scope`,
`answers the HTTP scope challenge`).

The gateway also serves three block tools the standalone server does not have, marked `gateway only`
below.

| Tool                                    | API request                                | Status       | Notes and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------------- | ------------------------------------------ | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build_with_ak_get_analytics`           | `GET /listing/analytics?listingId&from&to` | parity       | Measured views and clicks as the API returns them; `referralConversions` stays `null`, nothing is derived. BASE `reports measured analytics as returned`                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `build_with_ak_list_listings`           | `GET /listings?limit&offset`               | parity       | Same 1-100 page size; `total`, `limit`, `offset`, `quota`, `purchaseUrl` passed through. COMPAT `pagination and output`                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `build_with_ak_get_listing`             | `GET /listing?listingId`                   | parity+      | Adds read-only annotations the standalone tool lacks. BASE `keeps two tenants apart`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `build_with_ak_create_listing`          | `POST /listing`                            | parity+      | `LISTING_QUOTA_EXCEEDED` now carries its `details`. BASE `passes the listing quota refusal through`                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `build_with_ak_update_listing`          | `PUT /listing?listingId`                   | parity       | `expectedDraftRevisionId` CAS; `listingId` stays out of the body. BASE `passes the CAS conflict through`; COMPAT `replayed CAS update`                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `build_with_ak_submit_listing`          | `POST /listing/submit`                     | differs      | `listingId` must be a UUID before any request (the API requires one anyway); `destructiveHint` so hosts confirm. The API answers `{success, listing}`, passed through as on the standalone server (whose typed client declares other fields). BASE `submits exactly the frozen revision`; COMPAT `replayed submit`                                                                                                                                                                                                                                                                |
| `build_with_ak_validate_listing`        | none (local)                               | parity       | Same `{isDraftValid, isSubmissionReady, errors}`. BASE `serves the local tools without exchanging a token`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `build_with_ak_list_templates`          | none (local)                               | parity       | Same five templates. BASE                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `build_with_ak_apply_template`          | none (local)                               | parity       | Unknown template keeps `UNKNOWN_TEMPLATE` as `legacyCode`. BASE, COMPAT                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `build_with_ak_check_slug_availability` | `GET /slug-availability?slug`              | parity+      | The standalone remote server always answered `CAPABILITY_UNSUPPORTED`; the gateway calls the API route. BASE                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `build_with_ak_list_media_assets`       | `GET /media?kind&limit&cursor`             | parity+      | Calls the API route instead of `CAPABILITY_UNSUPPORTED`. **Additive extension beyond the standalone schema:** optional `limit` (1-100, server default 50) and `cursor` (opaque, 1-128 characters) page through the library. The result is the API's `{ assets, pagination: { hasMore, nextCursor } }`, passed through unchanged: while `pagination.hasMore` is true, pass `pagination.nextCursor` as `cursor` for the next page (`nextCursor` is `null` on the last page). Without `limit` and `cursor` the request is as before (first page). BASE; COMPAT `media listing pages` |
| `build_with_ak_get_blocks`              | `GET /listing/blocks?listingId`            | parity       | BASE `reorders blocks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `build_with_ak_patch_block`             | `PATCH /listing/blocks/{id}?listingId`     | differs      | `blockId` is 1-64 characters and never `.` or `..`, so it cannot change the request path. BASE `refuses the dot-segment block id`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `build_with_ak_reorder_blocks`          | `POST /listing/blocks/reorder?listingId`   | differs      | Same `blockId` rule. BASE `reorders blocks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `build_with_ak_add_block`               | `POST /listing/blocks?listingId`           | gateway only | Appends one block; `id` is optional. BASE `adds, deletes and replaces draft blocks`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `build_with_ak_delete_block`            | `DELETE /listing/blocks/{id}?listingId`    | gateway only | Same `blockId` rule; `destructiveHint`. BASE `adds, deletes and replaces draft blocks`, `refuses the dot-segment block id`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `build_with_ak_replace_blocks`          | `PUT /listing/blocks?listingId`            | gateway only | Replaces the whole list (at most 30, unique ids); `destructiveHint`. BASE `adds, deletes and replaces draft blocks`, `refuses an invalid block list`                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `build_with_ak_create_upload_intent`    | `POST /media/upload-intent`                | parity       | Adds `method`, `headers` and `next` like the standalone tool. BASE `returns the upload intent`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `build_with_ak_finalize_media`          | `POST /media/finalize`                     | parity       | Returns the finalized asset UUID from the API. BASE `uploads a payload` (finalize step)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `build_with_ak_upload_media_payload`    | intent, presigned PUT, finalize            | differs      | At most 3,000,000 decoded bytes (standalone: 5 MiB) so the call fits the gateway's 4 MiB request cap; larger files use the intent and a direct PUT. The PUT carries no credential and goes only to a public address. BASE `media`                                                                                                                                                                                                                                                                                                                                                 |
| `build_with_ak_upload_media_file`       | reads the caller's disk                    | local-only   | Stays in the stdio package and CLI; the remote gateway never reads a filesystem. BASE (asserts it is not listed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## Prompts

Same names, titles, descriptions, arguments and text, adapted under the MIT notice in
[`content.ts`](../packages/core/src/modules/build-with-ak/content.ts). Listing and getting a prompt
needs `build-with-ak:read` (the standalone server needs no data scope to get a prompt; it reads no
customer data either way).

| Prompt                     | Status | Evidence                                                                   |
| -------------------------- | ------ | -------------------------------------------------------------------------- |
| `review_product_analytics` | parity | BASE `serves the four standalone prompts` (argument interpolation checked) |
| `draft_product_showcase`   | parity | BASE (listed)                                                              |
| `curate_layout_blocks`     | parity | BASE (listed)                                                              |
| `prepare_submission`       | parity | BASE (keeps the explicit approval step before submitting)                  |

## Resources

Same URIs, names, titles, descriptions and JSON. Reading one needs `build-with-ak:read`, as on the
standalone server.

| Resource                            | Source                      | Status     | Evidence                                                       |
| ----------------------------------- | --------------------------- | ---------- | -------------------------------------------------------------- |
| `build-with-ak://remote/analytics`  | `GET /listing/analytics`    | parity     | BASE (listed); same delegated read as `remote/listing`         |
| `build-with-ak://remote/listing`    | `GET /listing`              | parity     | BASE `serves the five standalone resources`; COMPAT per tenant |
| `build-with-ak://schemas/listing`   | static                      | parity     | BASE (no token exchanged)                                      |
| `build-with-ak://schemas/blocks`    | static                      | parity     | BASE (listed)                                                  |
| `build-with-ak://templates/catalog` | static                      | parity     | BASE (listed)                                                  |
| `build-with-ak://workspace/draft`   | the caller's workspace file | local-only | BASE `answers an unknown build-with-ak URI as not found`       |

## Semantics the API keeps

The API stays the authority; the gateway validates shape and passes requests and answers through.

| Semantic                | How the gateway preserves it                                                                                                                                                                                                                                                          | Evidence                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Draft CAS               | Forwards `expectedDraftRevisionId`; a replayed write gets `STALE_REVISION`                                                                                                                                                                                                            | BASE CAS; COMPAT `replayed CAS update`                         |
| Frozen submit revision  | Sends exactly `{listingId, expectedDraftRevisionId?}`; a replayed submit is refused and the frozen revision stays                                                                                                                                                                     | BASE `submits exactly the frozen revision`; COMPAT             |
| Moderation state        | Submitting moves a draft to review; publishing is a moderator action the module cannot take                                                                                                                                                                                           | API owned; COMPAT `replayed submit` (fake state machine)       |
| Listing quota           | Passes `LISTING_QUOTA_EXCEEDED` with quota and `purchaseUrl`                                                                                                                                                                                                                          | BASE quota                                                     |
| Ownership and tenants   | Listing and block ids are arguments, never identity; each delegated token is bound to one subject and grant                                                                                                                                                                           | BASE `keeps two tenants apart`; COMPAT `two tenants on writes` |
| Finalized media         | Media fields take finalized asset UUIDs; a rejected storage PUT is never finalized                                                                                                                                                                                                    | BASE media; COMPAT `storage rejection`                         |
| Analytics               | Returned as measured; no conversions, rates or revenue are computed                                                                                                                                                                                                                   | BASE analytics                                                 |
| Idempotency and retries | The API has no idempotency keys, so a write is never retried, on a 5xx or a transport error                                                                                                                                                                                           | COMPAT `never retries a write`                                 |
| No auto-submit          | No tool or prompt submits on its own; `submit_listing` carries `destructiveHint` and `prepare_submission` stops for approval. By decision the gateway adds no approval gate of its own, as on the standalone server: submitting freezes a revision for moderation and never publishes | BASE catalog and prompts                                       |

## Authorization and isolation

| Requirement                                     | Evidence                                                                                             |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Scope per call, incremental consent             | BASE `answers the HTTP scope challenge`, `exchanges for exactly the scope a tool needs`              |
| Two tenants on reads, writes and resources      | BASE `keeps two tenants apart`; COMPAT `two tenants on writes`                                       |
| Old audience refused at the gateway             | BASE `refuses a token issued for the standalone Build with AK audience` (no redirect, no exchange)   |
| Delegated API token refused at the gateway      | COMPAT `refuses a delegated Build with AK API token presented to the gateway`                        |
| Wrong delegated audience fails closed           | COMPAT `fails closed when the API refuses the delegated audience` (the caller's token is never sent) |
| Revoked grant at exchange                       | BASE `reports a revoked grant as auth_required and never retries it`                                 |
| Revoked grant while a delegated token is cached | COMPAT `stops at once when the grant behind a cached delegated token is revoked`                     |
| No token or secret in results                   | BASE `result safety`; [`token-exchange.test.ts`](../packages/core/test/auth/token-exchange.test.ts)  |
| Workers Free budget per call                    | [`build-with-ak-budget.test.ts`](../packages/core/test/build-with-ak/build-with-ak-budget.test.ts)   |

## Coexistence

- **Both endpoints stay up.** The standalone endpoint `https://bwak.agentkit.best/mcp` keeps serving
  existing clients unchanged. The gateway never redirects to it or from it, and never forwards a
  token between them.
- **Separate audiences, separate consent.** A token for the standalone endpoint is refused by the
  gateway (401), and the standalone endpoint verifies its own audience, so it refuses a gateway
  token. Connecting the gateway is a new OAuth grant for `https://mcp.agentkit.best/mcp`; an
  existing Build with AK grant is never transferred.
- **API keys stay on the standalone endpoint.** The gateway accepts OAuth access tokens only and
  never forwards a Build with AK API key; headless clients that use `x-api-key` keep using the
  standalone endpoint or the CLI.
- **Local workflows stay local.** `build_with_ak_upload_media_file`, the workspace draft resource,
  local preview, Studio and the CLI keep running from the stdio package and CLI.
- **Do not connect both into one host.** The tool names are identical, so a host connected to both
  endpoints sees every tool twice.
- **The gateway warns about a duplicate upstream.** While `build_with_ak` is enabled and configured,
  adding, importing or refreshing a connection to the standalone endpoint (host
  `bwak.agentkit.best` in any letter case, with or without a trailing dot, or a path below
  `BUILD_WITH_AK_API_URL` on its origin) still succeeds, and the response (or, for a catalog refresh
  job, its result; also when `mcp_refresh_catalog` or its task answers from the refresh cooldown
  with `refreshedRecently: true`) carries a `warnings` entry naming the duplication and both
  remedies: delete the connection (`DELETE /api/v1/connections/{id}`) or remove `build_with_ak`
  from `MODULES`
  ([`legacy-endpoint.ts`](../packages/core/src/modules/build-with-ak/legacy-endpoint.ts),
  [`build-with-ak-duplicate.test.ts`](../packages/core/test/gateway/build-with-ak-duplicate.test.ts)).
  It is a warning, not a refusal, because the connection is reversible. Discovery does not hide that
  connection's `build_with_ak_*` tools: search, listing, inspection, invocation and both exposure
  modes each apply their own discover check per tool, and hiding the tools in all of them, and
  showing them again when the module is turned off, would change every one of those paths for a
  case the warning already names.

## Migration

1. **Operator:** enable the module with `MODULES=...,build_with_ak`, the gateway exchange client
   (`AGENTKIT_MCP_GATEWAY_CLIENT_ID`, `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET`) and
   `BUILD_WITH_AK_AUDIENCE`. The authorization server must let that client exchange tokens for that
   audience and issue `build-with-ak:read` and `build-with-ak:write` on the gateway's audience.
   `server_info` says why the module is unavailable until then.
2. **User:** add `https://mcp.agentkit.best/mcp` to the host and approve the Build with AK scopes
   when asked. Approving only `build-with-ak:read` gives the read tools; a write tool then answers
   the scope challenge and the host asks again for `build-with-ak:write`.
3. **Client code:** tool, prompt and resource names do not change. Read error codes from
   `error.legacyCode` instead of `code` (see [error envelope](#error-envelope)), allow for the
   3,000,000-byte payload limit, and stop treating slug availability and media listing as
   unsupported.
4. **Remove the old connection** from the host once the new one works, so tools are not listed twice.

**Telemetry for observed parity.** Every gateway call writes one audit event,
`build_with_ak.tool.call` or `build_with_ak.resource.read`, naming the tool or URI, the scope, the
outcome, the number of API requests and the gateway code and API status on failure; never arguments,
results or tokens ([`delegation.ts`](../packages/core/src/modules/build-with-ak/delegation.ts)).
Compare those outcomes per tool with the standalone endpoint's own logs before any deprecation
decision. The gateway records nothing about the standalone endpoint.

**Rollback.** Remove `build_with_ak` from `MODULES` (or unset `BUILD_WITH_AK_AUDIENCE`) and redeploy:
the tools, prompts and resources disappear from the gateway at once and nothing else changes, since
the module stores no state. Users keep or re-add the standalone connection, which never stopped
working. Revoking the gateway grant in the AgentKit account also stops every delegated call at once,
because the API checks the grant on each request.

**Deprecation is a separate, gated decision.** Nothing here retires, redirects or announces the end
of the standalone endpoint. That needs observed parity on staging and production, an announcement,
migration gates and a rollback plan, decided by the owner.

## Remaining evidence: staging end-to-end

On 2026-12-14, a signed-in TypeScript SDK client called `build_with_ak_list_listings` with
`{"limit":1}` through the staging gateway (`0c7fa0d`, `v0.1.0-beta.59`). The read-only exchange
path returned a listings array and numeric `total`, `limit` and `offset`. This covers one caller
and one read. Steps 3–5 below still require two eligible staging accounts and the full matrix.

1. Registering the gateway's confidential client on the staging authorization server with the token
   exchange grant, allowed to exchange for the staging Build with AK audience, and issuing
   `build-with-ak:read` and `build-with-ak:write` on the staging gateway's audience.
2. In a reviewed change to the staging environment of
   [`apps/worker/wrangler.jsonc`](../apps/worker/wrangler.jsonc), adding `build_with_ak` to
   `MODULES` and setting the `AGENTKIT_MCP_GATEWAY_CLIENT_ID` and `BUILD_WITH_AK_AUDIENCE` vars; then
   setting `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET` as a staging Worker secret and deploying staging
   (`pnpm deploy:staging`).
3. Signing in to the staging gateway from an MCP host with two synthetic staging accounts that are
   eligible for Build with AK, each with one listing.
4. Checking, per account: every row of the tool, prompt and resource tables; a CAS conflict with a
   stale `expectedDraftRevisionId`; `create_listing` past the quota; a submit and a refused re-submit;
   a payload upload and an intent, direct PUT and finalize; analytics with `referralConversions`
   `null`; one account reading the other's listing id (`not_found`); a standalone-audience token
   refused by the gateway; and a revoked grant stopping the next call.
5. Recording the commands, host, accounts (by role, never by name), audit outcomes and results in
   the [support matrix](support-matrix.md) and on the tracking issue. Never run this against
   production.
