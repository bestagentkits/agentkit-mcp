---

name: api-vault
description: Manage and call the user's REST API collections on an AgentKit gateway (API Vault) without ever handling a credential. Use when the user asks to list, add, change, preview, roll back or call operations of a REST API collection, or to run several API calls at once, and the gateway lists api_collections, mcp_call_tool or api_call_batch.
license: Apache-2.0
---

# Manage and call REST API collections (API Vault)

A collection is a REST API the gateway calls for the user: operations (method, path, parameters,
risk), environments (base URL, non-secret variables) and a sealed credential that never leaves the
gateway. The same operations exist in the console, the management API (`/api/v1`), these MCP tools
and the `ak` CLI, with the same checks and the same answers
([contract](../../conformance/api-vault-contract.json)). The tools exist only on a gateway with
`API_VAULT_ENABLED`.

To turn documentation into a new collection, use the
[`api-vault-authoring`](../api-vault-authoring/SKILL.md) skill instead.

## Which token does what

- **Manage** (`mcp:manage` without `mcp:invoke`): `api_collections`, `api_import`,
  `api_operations`, `api_environments`, `api_versions`, `api_policy`, `api_history`.
- **Call** (`mcp:invoke`): `mcp_search_tools`, `mcp_call_tool` and `api_call_batch`.
- One token never does both: with a token that holds both scopes, the management tools read but
  every change answers `separation_of_duties`. Tell the user which kind of client is needed; never
  try another route around it. One exception: `api_import` may preview and create a **new**
  collection (no credential). Its read operations are on at once; the user switches on the writes
  in the console.

## Never handle a secret

- Never ask for, accept, repeat or store a credential, token or key, even when the user offers one.
  No tool takes one: a `credential` field answers `credential_not_accepted`.
- When an environment has no credential (a call answers `auth_required`, or `hasCredential` is
  false), call `api_credential_request` with `action: "request"`, the collection, the environment,
  the expected `credentialType` and `header` if you know them, and a one-sentence `reason`. Give the
  user the `url` it answers: they type the secret there, or pick an AK Vault secret for a collection
  routed to their device, and you never see it. Follow with `action: "status"` and the `requestId`;
  once `fulfilled`, the operations may wait for the user's approval again. The tool is listed only
  for a token with `mcp:manage`; otherwise tell the user to set it in the console (API Vault, the
  collection, Environments, Set credential).
- Name operations and environments by name or id. A skill, note or workflow you write refers to
  operations (`billing` / `get_user`), never to a credential or its value.
- You cannot approve an operation or a call. A person approves in the console from another client.

## Manage a collection

1. **Look first.** `api_collections` `list` (with `fields: ["name", "status"]` to keep the answer
   small), then `api_operations` or `api_environments` `list` for one collection. Lists page with
   `limit` and `offset`; continue with `nextOffset` until it is null.
2. **Preview every change with `dryRun: true`.** The answer is `{dryRun, action, diff, effects}`;
   nothing changed. Show the user the diff and the effects in plain words, for example
   `operations_quarantined` (the user must approve them again), `approvals_voided` (pending
   approvals are cancelled), `credential_removed` (calls will answer `auth_required`).
3. **Make the change only after the user agrees**, with the same arguments and no `dryRun`.
4. **New writes and changed operations start quarantined; new reads run at once.** Tell the user to approve each one in the
   console before it can be called.
5. **Undo with a version.** `api_versions` `list` and `diff`, then `rollback` with `dryRun: true`,
   then `rollback` with `expectedVersion` set to the newest version, so a change someone else made
   meanwhile refuses the rollback (`version_stale`) instead of being lost. Every operation the
   rollback restores comes back quarantined, even one that was approved before: tell the user to
   approve each one in the console.

Imports: `api_import` `preview` with the document inline (OpenAPI, Postman, cURL, dotenv) or a public OpenAPI URL in
`openapiUrl` (use it for large APIs), show the
diff, conflicts and omissions, then `apply` with the preview's `digest`.

## Call operations

- Before a long run, call `mcp_diagnose` with the `tools` it will use (`"collection/operation"`). If
  `ready` is false, give the user `setupUrl` once: that page completes everything that is missing.
  Then check again and start.
- Find an operation with `mcp_search_tools`, then call it with `mcp_call_tool` (`server` is the
  collection name, `tool` the operation name). `environment`, `projection` and `page` narrow the
  call and its answer.
- For several independent calls, use `api_call_batch` (at most 10 items, and on a gateway on Workers
  Free 3; its description says how many this gateway allows, and a larger batch is refused before
  any item runs). Each item is its own call:
  it is rate limited, checked by policy and approved on its own, and answers its own `status`:
  - `ok`: `result` is the answer (`{status, headers, body}` for a REST operation);
  - `approval_required`: give the user `approvalUrl`; after they approve, send **that item** again
    with its own `approvalId`. An approval never covers another item, even an identical-looking one
    with different arguments;
  - `error`: read `error.code`, `error.remediation` and `error.retryable`;
  - `skipped`: not run, because `stopOnError` stopped the batch. It answers `retryable: false`:
    do not resend the whole batch, which would run the earlier items again; send only the skipped
    items once the failure is resolved.
- A batch is not a transaction. Do not batch writes that must all succeed together; run them one by
  one and stop at the first failure.
- To aggregate over many reads (list, then read each, then combine) when the gateway lists
  `mcp_run_code`, write one run instead: get the declarations with `mcp_code_types` (name the
  servers or tools you need), then send code that awaits `tools.<collection>.<operation>(args)` and
  returns only the summary the user asked for. A refused call throws `ToolError` (read `e.code`);
  a call that needs approval stops the run with `approval_required`: give the user `approvalUrl`
  and, once approved, send that one call with `mcp_call_tool` and its `approvalId`.

## Errors

Every error has `code`, `message`, `retryable` and, when known, `remediation`. Repeat a request
unchanged only when `retryable` is true (for `rate_limited`, wait `retryAfter` seconds first).
Give a write an `idempotencyKey` of your own in `mcp_call_tool`: repeating the exact call with the same
key returns its first answer instead of sending it twice, and a new key makes a new call.
Otherwise follow `remediation` or explain the code to the user: `not_found` (list again and use an
id it returns), `invalid_request` (fix the named fields), `policy_denied` (the user's policy
forbids it), `separation_of_duties` (another client must do this).

## CLI (planned)

The `ak` CLI will expose the same operations with non-interactive JSON output, named in the
contract's `cli` fields (for example `ak mcp gateway api operations list <collection> --json`).
They are planned and may not exist in the installed `ak` yet; check `ak mcp gateway --help` before
suggesting one, and use the MCP tools otherwise.

## Done means

- Every change was previewed with `dryRun` and shown to the user before it was made.
- No credential passed through you; the user knows where to set one.
- The user knows which operations wait for their approval, and which batch items need approval.
