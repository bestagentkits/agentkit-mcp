# ADR 0038: One API Vault contract across the console, REST, MCP and the CLI (API Vault, P3)

Status: accepted for the API Vault epic's interface parity slice on 2026-12-17 by the owner-directed
run that implemented it. It builds on [ADR 0033](0033-api-vault-rest-execution.md) to
[ADR 0037](0037-api-vault-agent-authoring.md) and ships behind the same flag, `API_VAULT_ENABLED`,
off by default. The owner may revise any decision below before an operator turns it on.

## Context

API Vault collections could be managed through the management API (`/api/v1`) and partly through
the console, and called through `mcp_call_tool`. An agent with a management token had only the
authoring drafts of ADR 0037; the `ak` CLI had no API Vault commands; and each surface answered
errors in its own shape (`{error, message}` over HTTP, `{error: {code, message, remediation}}` from
a tool). Two interfaces that implement the same operation separately drift: one checks a limit the
other forgets, one refuses what the other allows. People and agents also needed to see what a change
would do before making it, to undo a change, to fetch only the fields they need, and to send several
calls at once without a batch becoming a way around approvals.

## Decision

1. **One implementation per operation; every interface reaches it.** The MCP management tools
   ([`api-vault-manage-tools.ts`](../packages/core/src/modules/gateway/api-vault-manage-tools.ts))
   do not reimplement anything: each action is dispatched in process to the management route that
   serves it, behind the same gate (`managementGate` in
   [`rest-routes.ts`](../packages/core/src/modules/gateway/rest-routes.ts): service tenant, separation
   of duties, the `api_mutation` limit, `no-store`, the response cache purge) and with the caller's
   own principal. The console replays the same routes with the session's token, and the Go CLI
   (`ak mcp gateway`) calls them over HTTP. The same checks, refusals, audit records and versions
   follow by construction.
2. **Grouped MCP tools with an `action`.** With `API_VAULT_ENABLED`, a token holding `mcp:manage`
   sees seven tools: `api_collections` (list, get, create, update, delete, export), `api_import`
   (preview, apply), `api_operations` and `api_environments` (list, get, create, update, delete, and
   `remove_credential`), `api_versions` (list, get, diff, rollback), `api_policy` (Auto/Ask/Deny and
   history settings) and `api_history` (search, get, compare). Grouping keeps the discovery cost of
   the whole surface to seven tool definitions. A collection or environment may be named by id or
   name. A token that also holds `mcp:invoke` sees the tools and can read, but every change is
   refused with `separation_of_duties`, exactly as over HTTP.
3. **No secret and no approval passes through an agent.** No MCP tool accepts a credential: a
   `credential` or `credentials` field is refused with `credential_not_accepted` before anything is
   read or stored, and the tools only say whether a credential is set. No MCP tool approves an
   operation or decides an approval. A person does both in the console or with the management API;
   this is the one deliberate difference between interfaces, and the contract fixture records it as
   an override with its reason. The credential refusal is a guard of the MCP interface, not an
   authorization boundary: the management API is where a person sets credentials (the console
   replays it with the session's token), so the same manage-only token an agent uses for these tools
   can still set one over HTTP (`PUT /connections/{id}/environments/{env}/credential`, or
   `credential` in `PATCH /connections/{id}`). What the guard guarantees is that no MCP tool carries a
   secret, so it never enters an agent's tool arguments, context or transcript through API Vault
   management. Giving an agent a manage token still trusts it with credentials; the REST routes are
   not changed to tell person clients from agents.
   With `API_VAULT_DEVICE_ENABLED`, an eighth tool, `api_devices` (list, get, revoke, `get_route`,
   `set_route`), manages devices and routes ([ADR 0041](0041-api-vault-device-route.md) §11).
   Approving or denying a device enrollment and deleting a device stay REST-only for the same
   reason: a person on another client decides them, and the contract fixture records them as
   operations with no MCP tool.
4. **Dry run on every API Vault change.** `?dryRun=true` on a management route, or `dryRun: true` on
   an MCP management tool, runs every check the change runs (body, definitions, destinations with
   DNS, names, limits, conflicts, stale previews and versions) and answers `DryRunResult`:
   `{dryRun: true, action, diff, effects, preview}` ([`api-vault-dry-run.ts`](../packages/core/src/modules/gateway/api-vault-dry-run.ts)).
   `diff` compares the collection's definitions now with what the change leaves, `effects` names
   its side effects (`operations_quarantined`, `approvals_voided`, `credential_sealed`,
   `version_recorded`, ...). A dry run that passes writes nothing: nothing is sealed, rebuilt,
   voided, versioned or audited. A dry run that is refused gets the refusal the change would get,
   and that refusal is audited like the change's (`denied`, with the error code only), its detail
   marked `dryRun: true` so a refused preview is never read as a refused change; refusal evidence
   is kept because repeated refused previews are what probing looks like. A dry run is charged to the
   owner's `api_mutation` limit like the change: it runs the change's expensive checks (DNS
   resolution of every destination, parsing an import document up to its size limit, the D1 reads
   of the plan), so an uncharged dry run would be an unlimited way to make the gateway resolve
   names and parse documents. A dry run of a credential checks its shape and never seals it.
   Dry runs are offered on the API Vault routes and on updating or deleting any connection; adding
   an MCP connection with `dryRun` is refused (`invalid_request`), since adding it is its test.
5. **Rollback is the version rollback.** Undoing a change is `POST
   /connections/{id}/versions/{version}/rollback` (ADR 0035), previewed with a dry run and guarded
   by `expectedVersion`; it records a new version, so a rollback can itself be rolled back. The
   console previews it and asks for confirmation. Because `api_versions` offers it to agents, every
   operation a rollback adds or replaces comes back quarantined for review by another client, even
   at a fingerprint approved before, and a client holding a live API draft is refused, as for any
   other route that registers operations (ADR 0035 §8).
6. **One structured error envelope.** Every error carries `code`, `message`, `retryable`,
   `remediation` when the gateway knows the next step, and machine-readable `details`
   ([`error-envelope.ts`](../packages/core/src/tools/error-envelope.ts)). The management API keeps
   `error` (equal to `code`) for older clients and adds the other fields at the top level; MCP tool
   errors and batch items carry them under `error`, MCP management tools add the HTTP `status`.
   `retryable` is true only when repeating the same request later can succeed with nothing else
   changed (a rate limit, a gateway briefly unavailable); a refusal that needs another request, a
   person or an approval never is. The field the issue called `hint` is `remediation`, the name MCP
   tool errors already used.
7. **Field selection and consistent pages.** API Vault lists and reads (connections, operations,
   environments, versions, history, drafts) take `fields` (a comma list over HTTP, an array over
   MCP) naming top-level fields of each item, checked against the view's own fields (at most 32;
   an unknown one is `invalid_request`, and the message lists the allowed names, never the value
   sent). Lists page with `limit` and `offset` and answer `{items, total, nextOffset}` (history
   answers `{items, nextOffset}`, since counting a filtered history would cost a scan).
   `GET /connections` takes `kind=rest`.
8. **Batches are a transport, never a privilege.** `api_call_batch` (`mcp:invoke`, with the flag)
   runs up to 10 calls in order, each through `invokeTool`, the path of `mcp_call_tool`, as its own
   call: its own rate limit charge, resolution, discover policy, fingerprint check, `invoke`
   decision, argument validation, audit and history row
   ([`api-call-batch-tool.ts`](../packages/core/src/modules/gateway/api-call-batch-tool.ts)). An
   approval binds one exact call and is consumed once, so an `approvalId` on one item never covers
   another; two items naming one approval are refused before anything runs. Items get no
   continuation state, client capabilities or progress channel, so an item that needs a person
   answers `approval_required` with its own approval and the batch never waits. Each item answers
   `{index, server, tool, status, result?, approvalId?, error?}` with `status` one of `ok`, `error`,
   `approval_required` or `skipped` (`stopOnError`). A skipped item answers `retryable: false`
   with a remediation to send only the skipped items again: `retryable` describes repeating the
   same request, and repeating the batch re-runs the items before it, which may already have
   written (a cancelled item answers the same way).

   A batch is also bounded by the deployment's per-invocation D1 budget, so it never fails partway
   on the platform's query limit with its earlier items committed. Measured with `countingDatabase`
   (a D1 batch counted as one query, as Workers counts it) and pinned in
   `gateway-api-vault-batch.test.ts`, an item costs 14 queries for a REST read, 15 for a call held
   for approval and 19 for an approved write sent with its `approvalId`; the batch itself adds
   none. Before any item runs, the tool charges 15 per item and 19 per item with an `approvalId`
   and refuses (`invalid_request`, with a remediation naming the item count that fits) a batch whose
   cost exceeds the `SCHEDULED_RUN_BUDGET` plan's query budget: 45 on `free` (the default, under
   the Workers Free limit of 50), so three items without approvals, and 900 on `paid`, where the
   cap of 10 items is the bound. The tool description states the deployment's item count and the
   per-item costs. Reusing the scheduled run's plan keeps one operator setting for "this deployment
   runs on Workers Free or Paid"; a Node deployment, which has no per-invocation limit, sets `paid`
   to get the full cap.
9. **One contract, checked by a test and shipped as data.**
   [`docs/conformance/api-vault-contract.json`](../conformance/api-vault-contract.json) lists each
   operation's route, MCP tool and action and CLI command, and cases of allow, deny and error
   outcomes with the principal, the request for each interface, the expected code, dry-run effects
   and pages. [`test/contract/api-vault-parity.test.ts`](../../packages/core/test/contract/api-vault-parity.test.ts)
   runs every case through REST, MCP and, where named, the console proxy, each on its own seeded
   gateway, and requires the same outcome, code and `retryable`, equal bodies (ids and times aside)
   and an unchanged collection after a dry run or refusal. The fixture holds no secret: a
   `{{secret}}` placeholder is filled at run time. The Go CLI runs the same file.
10. **Console pages.** `/console/api-vault` lists REST collections, and `/console/api-vault/{id}`
    shows operations with their review state and an Approve action, environments with set and
    remove credential (a password field sent once to the sealing route; the page shows only whether
    a credential is set), versions with diff and a previewed rollback, and recent calls. The pages
    read the answers defensively (`api-vault-views.ts`, the optional-views pattern) and say so when
    the flag is off. The console replays only the three new changes it makes: set and remove an
    environment credential and roll back.
11. **A companion skill.** [`docs/skills/api-vault/SKILL.md`](../skills/api-vault/SKILL.md) tells an
    agent how to manage and call collections with these tools, names operations and never holds or
    asks for a secret, and links the authoring skill of ADR 0037.

## Rejected alternatives

- _MCP tools that call the services directly_: a second set of call sites for every check, and the
  first refusal one of them forgot would be a bypass. In-process dispatch through the route keeps
  one implementation and costs a Request object.
- _One MCP tool per operation_: about thirty tool definitions in every management client's
  discovery, for no extra authority. An `action` field costs one schema per group.
- _Accepting a credential through MCP for a manage-only token_: the token is held by an agent, and
  the value would pass through its context and logs. A person sets credentials.
- _Batch approval_: approving a batch would let one decision cover calls the person never saw, and a
  batch could pair an approved read with an unapproved write. Per-item approval keeps the decision on
  the exact call.
- _A separate dry-run route per change_: it would duplicate each route's checks and drift. A query
  parameter on the route itself runs exactly the checks of the change.
- _A transactional rollback log instead of versions_: versions already record every definition
  change immutably; a second undo mechanism would disagree with them.

## Rollback

Turning `API_VAULT_ENABLED` off removes the management tools, `api_call_batch` and the routes (404);
the console pages say API Vault is off. The error envelope's added fields and `fields` are additive;
clients that read `error` and `message` read the same values. No migration was added.

## Gaps and risks

- No MCP tool takes a credential, but a manage-only token can set one through the management API
  (§3); a deployment that must keep credentials away from every agent-held token has no
  enforcement for that yet (a dedicated scope or a person-client check would be one).
- `retryable` follows the code and status. A code a route adds later without a rule reads as not
  retryable, the safe default.
- The contract suite compares the interfaces this repository serves. The Go CLI conforms by running
  the same fixture in its own repository; until its API Vault commands ship, the fixture names them
  and the skill marks them planned.
- History and `fields` select top-level fields only; nested selection is out of scope.
- A batch of writes is not atomic: each item commits or fails alone, and `stopOnError` only skips
  the items after the first that did not succeed.
- The per-item query costs are measurements of the REST path, not a running count: a change that
  adds queries to `invokeTool` must update the pinned numbers and the constants in
  `api-call-batch-tool.ts`, or a Free batch could again exceed the platform limit. External fetches
  (up to four upstream pages and their DNS lookups per item) stay well under the 50 a Free
  invocation allows at three items and are not charged separately.
