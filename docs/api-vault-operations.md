# API Vault: setup and operations

How to turn on API Vault (REST collections that agents call through the gateway’s fixed MCP tools), add a collection, approve it,
share it, watch it and roll it back, and how to run reusable functions over it. The decisions behind each step are in ADRs
[0033](adr/0033-api-vault-rest-execution.md) to [0039](adr/0039-api-vault-sharing-and-limits.md);
the request and answer shapes are in the [OpenAPI contract](openapi.yaml) under the `api-vault`
tag; every variable is described in the configuration table of the root [README](../README.md#develop). This guide
links to them instead of repeating them.

The HTTP examples use the management API under `/api/v1`. The console
(`/console/api-vault`) and management MCP tools enforce the same management checks
([ADR 0038](adr/0038-api-vault-interface-parity.md)). The console and HTTP API can import
from a public OpenAPI URL. The MCP tool `api_import` takes an inline document.

## Manage collections in the console

1. In **API Vault**, select **Add an API**. Choose **OpenAPI URL**, **Upload file** or **Paste
   text**, or **Base URL**, and enter the API key if there is one. Remove secrets from documents
   first. Environment name, where the key is sent, variables and a fallback base URL for a missing or
   relative server are under **Advanced**. A document is read before anything is named: select
   **Review import**, check the suggested name, hosts and omissions, then choose which environments
   and endpoints to include. Select **Test and preview**, review the changes and select **Confirm and
   save**. The key is sealed on the active environment after the collection is saved; if that fails the
   page says so and the key is added under **Credentials & secrets**. To add a document to an existing
   collection, select **Import** on its page; a conflicting item stays unchecked by default. Check it
   to replace the saved definition.
2. Open a collection and select **Environments**. Use **New environment** or **Duplicate** to add
   another target. Edit its base URL, non-secret variables, call restrictions and optional API key
   query parameter. Choose **Make active** to switch targets before deleting an active environment.
3. In **Credentials & secrets**, set, rotate or remove a collection credential or a separate
   environment credential. Values are write-only and bound to the host shown. Removing an
   environment's own credential leaves its slot empty. It does not restore inheritance.
   Keep secrets out of headers, parameters, imports and variables.
4. Select **New endpoint** or **Edit**. Choose the method and risk. For a path such as
   `/orders/{id}`, add an `id` parameter with location `path`. Add fixed headers or query values as
   needed. The body field takes a JSON Schema. Use the management API for GraphQL documents.
5. **Test and preview** validates a definition with `dryRun=true` before saving. It never sends the
   request to the upstream API. Review the effects, then confirm or return to editing. To test a live
   request, approve the fingerprint from a different management client and use an authorized MCP client.
6. To suspend a collection, choose **Disable**. To remove it, choose **Delete collection**, review the
   preview and confirm deletion.

## Rights you need

| Step                                  | Token or person                                                              |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| Import, edit, set credentials, policy | `mcp:manage` **without** `mcp:invoke`                                        |
| Approve an operation                  | A person with `mcp:manage`, on a **different OAuth client** than its editors |
| Decide a held call                    | A person, on a different client than the requester                           |
| Discover and call                     | An agent token with `mcp:discover mcp:invoke`                                |
| Share into a workspace                | The collection's owner, `admin` of the workspace                             |

A credential is never accepted from an agent or an MCP tool (`credential_not_accepted`); a person
sets it in the console or through the management API, or answers an agent's credential request
(see 3).

## 1. Enable

API Vault needs the `gateway` module and a data keyring. On a non-production instance first:

```sh
MODULES=gateway
DATA_ENCRYPTION_KEYS='{"k1":"<base64 of 32 random bytes>"}'
API_VAULT_ENABLED=true
# Optional:
API_VAULT_HISTORY_RETENTION_DAYS=30   # 1 to 90
API_VAULT_SHARING_ENABLED=true        # workspaces; needs API_VAULT_ENABLED
API_VAULT_DEVICE_ENABLED=true         # device route; needs API_VAULT_ENABLED and:
API_VAULT_DEVICE_GRANT_KEY=<secret>   # 32 random bytes, unpadded base64url (43 characters)
API_VAULT_PROTOCOLS=hmac,graphql      # protocol adapters, each by name (see 10)
API_VAULT_SYNC_ENABLED=true           # sync sources and suggested fixes (see 11); needs API_VAULT_ENABLED
GATEWAY_MONITORING_ENABLED=true       # breaking-change impact per connection
GATEWAY_CODE_MODE_ENABLED=true        # mcp_run_code and mcp_code_types (see 6b)
ARTIFACTS_ENABLED=true                # binary or oversized answers become artifacts
```

Startup refuses `API_VAULT_ENABLED` without the `gateway` module, and `API_VAULT_SHARING_ENABLED`
without `API_VAULT_ENABLED`, as it refuses `API_VAULT_DEVICE_ENABLED` without `API_VAULT_ENABLED`
or a valid `API_VAULT_DEVICE_GRANT_KEY`, and `API_VAULT_SYNC_ENABLED` without `API_VAULT_ENABLED`. The API Vault migrations (`0041` to `0058`) run with the others; they
only add tables and columns, except `0046`, which moves stored environment call bindings into
policy rows ([ADR 0036](adr/0036-api-vault-policy-and-history.md)). On Workers Free, keep `SCHEDULED_RUN_BUDGET=free`: it also caps an `api_call_batch` at
45 D1 queries (about three reads).

Check: `POST /api/v1/connections` with `kind: "rest"` answers `400 invalid_request` while the flag
is off and is accepted once it is on.

## 2. Import a collection

Preview an inline document first, then apply with the preview's digest.

```http
POST /api/v1/connections/rest-import/preview
{ "document": <OpenAPI 3.x, Postman, cURL, dotenv or an export> }

POST /api/v1/connections/rest-import/apply
{ "document": <same>, "name": "billing", "digest": "<from the preview>" }
```

For a public OpenAPI 3.x JSON or YAML file, replace `document` in both requests with
`"openapiUrl": "https://api.example.com/openapi.json"` and omit `format`. The gateway fetches
the direct HTTPS URL on each preview, dry run and apply, without credentials or redirects
(2 MiB maximum, 15 seconds). It never follows links or external references in a document.
If the prepared definitions or collection change, `409 import_stale` means you need a new preview.
This one-time import does not set up recurring sync.

The preview lists the operations and environments as they would be stored, omissions (including
recognized secrets), and `needsCredential` per environment. Review fixed values for secrets. Every
imported operation starts **quarantined**; once approved it follows the account's permission mode.

## 3. Set the credential

Either pass it with the apply (`"credentials": {"prod": {"type": "bearer", "token": "..."}}`), or
set it afterwards on the environment:

```http
PUT /api/v1/connections/{id}/environments/{envId}/credential
{ "credential": { "type": "bearer", "token": "..." } }
```

Types: `bearer`, `basic` (`username`, `password`), `api_key` (one header, or one query parameter
when the environment declares `credentialQuery`). On the active environment this rebuilds the
catalog: a first credential (except one a person sets in Automatic mode, which keeps the running
operations running, [ADR 0056](adr/0056-api-drafts-in-automatic-mode.md)), a removal, or a new header or type quarantines the operations again,
so approve **after** setting the credential. Add `?dryRun=true` to see the effects first.

A key goes only to the host it was entered for. After moving an environment to another host (not
only another path), or adding one there without a credential of its own, its view shows
`needsCredential: true` and calls answer `auth_required` until a person enters a key for that host.
Moving back needs no new key. A connection's own credential is entered for the host of its active
environment. Send the `baseUrl` you were shown along with a credential to have it refused
(`version_stale`) if the environment went elsewhere meanwhile; the console always does. An entry of a
device route takes `baseUrl` the same way. A workspace member reads the hosts of a share in
`destinations` of `GET .../shares/{share}/credentials`. Replacing a connection's credential answers
`warnings` naming the environments at other hosts that sent the old one.

An agent that finds an environment without a credential asks for it with `api_credential_request`
instead ([ADR 0048](adr/0048-api-vault-credential-requests.md)): the person opens the link it
answers (`/console/api-vault/credential-requests/{id}`, signed in to their own console), sees the
collection, the base URL the credential goes to, the asking client and its reason, and types the
credential (sealed through the route above) or, for a collection routed to a device, names an AK
Vault secret (the route is set again for that environment). The same page declines. The request
expires after 30 minutes; the agent reads only its status. Management API:
`GET /api/v1/api-credential-requests/{id}`, `POST .../fulfill` with exactly one of `credential`
and `vaultReference`, and optionally the `baseUrl` that was shown, `POST .../decline` (a person, on
a client other than the one that asked).
Audit rows `gateway.api_vault.credential_request.*`.

## 4. Approve

List the operations and approve each reviewed fingerprint, as a person on a client other than the
one that imported or edited them (`separation_of_duties` otherwise):

```http
GET   /api/v1/connections/{id}/tools?limit=100
PATCH /api/v1/connections/{id}/tools/{name}   { "approve": true, "fingerprint": "<from the list>" }
```

Then decide how calls run, per collection, operation or environment (Deny wins, Ask beats Auto):

```http
PUT /api/v1/connections/{id}/policy   { "operation": "get_user", "mode": "auto" }
```

Without a rule the account's permission mode decides: Automatic runs the call, Review risky actions
asks for anything but a `read`. Set `ask` on an operation a person should approve every time. A held call answers `approval_required` with an `approvalId`; a person decides it
with `POST /api/v1/approvals/{id}/decision` and the agent repeats the same call with the id.

## 5. First call

An agent with `mcp:discover mcp:invoke` finds the operation with `mcp_search_tools`, reads it with
`mcp_get_tool` and calls it with `mcp_call_tool` (`server` is the collection name). A first read
that answers `{status: 200, ...}` completes setup. The scripted path of steps 2 to 5 takes under a
second of gateway time per collection; see the [beta scorecard](api-vault-beta-scorecard.md).

## 6. Share (optional)

With `API_VAULT_SHARING_ENABLED`, the owner creates a workspace, adds members by token subject with
separate roles (`viewer`, `caller`, `editor`, `approver`, `admin`) and shares a collection:

```http
POST /api/v1/api-workspaces                       { "slug": "acme", "name": "Acme" }
POST /api/v1/api-workspaces/{ws}/members          { "subject": "alice", "roles": ["caller"] }
POST /api/v1/api-workspaces/{ws}/shares           { "connectionId": "<id>", "name": "billing" }
```

Members see the server `S_acme_billing` and call with **their own** credential
(`PUT .../shares/{share}/credentials/{environment}`); the owner's is used only under an explicit,
expiring delegation. Limits (agents, argument constraints, bytes, pages, rates, budgets) are
consumed before sending. Removing a member or a role takes effect on the next request
([ADR 0039](adr/0039-api-vault-sharing-and-limits.md)).

## 6a. Route a collection to a device (optional)

With `API_VAULT_DEVICE_ENABLED`, the owner enrolls a device with the `ak` runner (it asks for the
person-only scope `api-vault:device`), approves the enrollment on another client with
`POST /api/v1/api-devices/{deviceId}/decision {"approve": true, "keyId": "<enrollment code>"}`,
then sets `PUT /api/v1/connections/{id}/route` to
`{"runtime": "device", "deviceId": "...", "secretScope": "personal", "environments": {"prod": {"secretRef": "akvault://NAME", "credential": {"type": "bearer"}}}}`.
Only `akvault://` references are accepted, never a value. Every operation then waits for approval on
another client again, as after any route change. A call answers `device_offline` (nothing sent)
when the device has not polled in the last minute or does not pick the grant up within 10 s, and
`timeout` with `outcome: "unknown"` when it started but never answered. See
[ADR 0041](adr/0041-api-vault-device-route.md).

## 6b. Code Mode (optional)

With `GATEWAY_CODE_MODE_ENABLED`, an agent can aggregate over many calls in one `mcp_run_code` run
and read only the result ([ADR 0042](adr/0042-api-vault-code-mode.md)):

1. `mcp_code_types {"servers": ["billing"], "tools": ["list_invoices", "get_invoice"]}` returns the
   TypeScript declarations of those operations. Narrow by server or tool: whole servers cost more
   tokens than a small task saves.
2. `mcp_run_code {"code": "const list = (await tools.billing.list_invoices({})).body; ... return summary;"}`
   returns `{runId, result, logs, usage}`.

Every SDK call is checked, charged, audited (`gateway.tool.invoke` with `codeRun`) and recorded in
history like `mcp_call_tool`; the run itself is one `tool_call` charge and one `gateway.code.run`
audit row. Plan for:

- **Approvals**: a call that needs one stops the run (`approval_required` with the approval). Set
  the reads an agent aggregates to Auto (`PUT .../policy`), and send approved writes on their own.
- **Budget**: on `SCHEDULED_RUN_BUDGET=free` a run makes at most 2 calls; use `paid` (50) on Workers
  Paid or Node. On Workers, keep the Worker's CPU limit (`limits.cpu_ms`) as the backstop for
  allocation-heavy code; on Node the 15 s (at most 30 s) deadline stops it.
- **Device routes**: device-routed collections cannot be called from a run
  (`device_route_unsupported`).
- **Turn off**: unset `GATEWAY_CODE_MODE_ENABLED`; both tools disappear and nothing is left behind
  but audit rows.

## 7. Monitor

- **Call history**: `GET /api/v1/api-history` (filters by collection, operation, outcome, time),
  `GET /api/v1/api-history/{id}` and `GET /api/v1/api-history/compare?a=&b=`. Rows keep status,
  timing, sizes, trace, agent and session, never values unless a collection opted into sealed
  payloads (`PUT /connections/{id}/history-settings`).
- **Pending approvals**: `GET /api/v1/approvals` (and `/api-workspaces/{ws}/approvals` for shares).
- **Health and breaking changes** (with `GATEWAY_MONITORING_ENABLED`): `GET
/api/v1/connections/{id}/impact` and the Attention Inbox `breaking_change` incident.
- **Latency, errors and call chains** (with `OBSERVABILITY_ENABLED`, `observability:read`;
  [ADR 0046](adr/0046-api-vault-observability.md)): `GET /api/v1/observability/api-vault/latency`
  (`groupBy=operation|collection|environment|route`, `scope=all|collections|calls`, filters
  `connectionId`, `operation`, `environment`, `route`) answers P50/P95/P99, outcomes, error rate and
  top error codes over a window of at most 7 days; P95 needs 20 timed calls and P99 100, otherwise
  `null`. `GET /api/v1/observability/api-vault/chains/{traceId}` lists every call of one trace: a
  batch (its answer names `batch.traceId`), a Code Mode run, a function call, a workflow run or a
  replay, with span, parent span, route and error code, and links the stored request trace. The
  same views are the MCP tools `observability_get_api_latency` and `observability_get_api_chain`.
  History rows carry `spanId`, `parentSpanId`, `chain` and `route` (`cloud` or `device`) for the
  same correlation. Owners see workspace members' calls of their collections; a member sees only
  their own.
- **Alerts**: the Attention Inbox raises `api_error_rate` (at least 10 calls in the last hour, error
  rate at or above 20 % by default) and `api_latency` (at least 20 timed calls, P95 at or above
  5,000 ms by default) per REST collection, evaluated when the inbox is read (no scheduler). Tune
  them with `PATCH /api/v1/observability/attention/rules/{rule}` (`threshold`, and `minSamples`
  to need more calls); each incident names the top error code and the latest failed trace id.
- **What broke**: with monitoring on, `GET /api/v1/connections/{id}/impact` lists
  `recentFailures` of the affected tools (24 hours, at most 10), each with its trace id and chain
  path.
- **Exported telemetry**: with an OTLP collector configured, call chains export as spans named
  `api_call_batch`, `code run`, `function call`, `workflow run`, `history replay` and `tool call`,
  labelled `gateway.chain.kind`; each upstream request is an attempt span labelled
  `gateway.apivault.request` (`send`, `page` or `auth` for a token or login request), and
  `gateway.execution.runtime` (`cloud` or `device`) is also a metric attribute. No URL, argument,
  credential, subject, workspace or connection id is exported (the connection is a hash).
- **Audit**: every change and call is an audit row (`gateway.api_vault.*`, `gateway.connection.*`,
  `gateway.policy.set_mode`, tool calls), holding ids, codes and digests, never secrets.
- **Signals to act on**: `auth_required` (the upstream answered 401: rotate the credential),
  `stale_definition` (a definition changed and was not refreshed: refresh and approve), a rise in
  `approval_required` (policy too strict for the workload) and `outcome: "unknown"` on writes
  (timeouts: check the upstream before retrying).

## 8. Roll back

| What                      | How                                                                                                                                                                                                                                                                                                                              |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A bad definition change   | `GET .../versions`, `GET .../versions/{v}/diff`, then `POST .../versions/{v}/rollback` (keeps credentials, variables and policy; restored operations wait for approval)                                                                                                                                                          |
| A leaked or wrong secret  | `PUT` a new credential or `DELETE .../environments/{envId}/credential`: every pending approval of the connection is voided at once                                                                                                                                                                                               |
| One operation misbehaving | `PUT .../policy {"operation": "<name>", "mode": "deny"}`: refused before anything is sent                                                                                                                                                                                                                                        |
| A collection              | `DELETE /api/v1/connections/{id}`: removes its operations, environments, versions and policy rows                                                                                                                                                                                                                                |
| Sharing                   | Revoke a delegation (`POST .../delegations/{id}/revoke`), remove the member or delete the share; or unset `API_VAULT_SHARING_ENABLED` (routes 404, nothing shared is callable)                                                                                                                                                   |
| Device route              | `POST /api/v1/api-devices/{deviceId}/revoke` (pending grants end unsent, started ones as unknown); `PUT .../route {"runtime": "cloud"}` (re-review needed); or unset `API_VAULT_DEVICE_ENABLED` (device-routed calls are refused with `device_route_disabled`, never sent through the cloud; stored devices and routes are kept) |
| Protocol adapters         | Remove the name from `API_VAULT_PROTOCOLS`: stored credentials, GraphQL operations and receivers stay, nothing of that protocol is sent or accepted (`protocol_disabled`; the receiver URL answers 404). `DELETE .../webhooks/{hook}` drops a receiver and its deliveries                                                        |
| The whole feature         | Unset `API_VAULT_ENABLED`: routes answer 404, `kind: "rest"` is refused, stored REST connections send nothing (`api_vault_disabled`). Migrations are additive and stay in place                                                                                                                                                  |

## 9. Reusable functions (optional)

Reusable functions are typed JS/TS programs over the owner's tools, saved in versions and called by
agents over MCP ([ADR 0043](adr/0043-api-vault-functions.md); request and answer shapes under the
`functions` tag of the [OpenAPI contract](openapi.yaml)).

- **Enable**: `GATEWAY_FUNCTIONS_ENABLED=true` (needs the `gateway` module; migration `0052` adds the
  tables either way). Functions run on the Code Mode QuickJS sandbox
  ([ADR 0042](adr/0042-api-vault-code-mode.md)) whether or not `GATEWAY_CODE_MODE_ENABLED` is on:
  that flag only adds `mcp_run_code` for agents, so you can offer reviewed functions without
  arbitrary code.
- **Save and review**: `POST /api/v1/functions` with `name`, `source`, `inputSchema`,
  `outputSchema` and the `tools` it may call. In Automatic mode with Code Mode on, the version runs
  at once (`review` is null, `approval` is `automatic`), also one an agent saves with
  `mcp_propose_function`; undo it with `POST .../rollback` or `mcp_rollback_function`. Otherwise,
  and always for an organization's client, every save is a proposed version. A person on
  another client approves it with `POST .../versions/{v}/approve {"digest": "..."}` (the save
  answers the route and digest). Agents propose with `mcp_propose_function`; their versions wait
  for the same review.
- **Test before approving**: `POST /api/v1/functions/{id}/versions/{v}/test` with an `input` and
  `stubs` answering each tool call; nothing is sent.
- **Change the interface**: a version that narrows the input or widens the output is refused with
  `breaking_change`; send `"breaking": true` to start a new major. Callers pin `version` or `major`
  in `mcp_call_function`.
- **Monitor**: audit rows `gateway.function.*` (one `gateway.function.call` per call, listing its
  nested invocation ids) and the nested calls' own `gateway.tool.invoke` rows, tagged
  `functionCall`. Watch `budget_exceeded` (too many nested calls for `SCHEDULED_RUN_BUDGET`: 3 fit
  on Workers Free), `function_revoked` (a version withdrawn mid-run), `approval_required` (retry with the
  returned `continuation` so completed calls are replayed, not sent again) and `runtime_busy` (the
  owner's concurrent-run limit, `GATEWAY_SANDBOX_RUNS_PER_OWNER`; retry shortly).
  Sandbox failures name the cause: `timeout` (the version's `timeoutMs`), `resource_exhausted`
  (heap, computation or inbound results), `output_too_large`, `cancelled` (the caller went away),
  `invalid_output` (the output its own schema refuses) and `function_error` (the code threw).
  `runtime_busy` (retryable) means the instance already ran two sandboxed runs, functions and
  Code Mode counted together: a steady rate of it means more instances, or fewer concurrent calls.
  As for Code Mode, keep the Worker's CPU limit (`limits.cpu_ms`) as the backstop for
  allocation-heavy code on Workers.
- **Roll back**: `POST /api/v1/functions/{id}/rollback {"version": n}` withdraws every newer
  approved version at once (a running call stops before its next tool call); `GET .../diff?from=&to=`
  shows what changed. Unset `GATEWAY_FUNCTIONS_ENABLED` to turn the feature off (routes 404, no
  tools); the tables stay.

## 10. Protocol adapters (optional)

REST collections can authenticate with more than a fixed header, and call GraphQL APIs or receive
webhooks ([ADR 0044](adr/0044-api-vault-protocols.md)). Each adapter is staged on its own; stage
one at a time on a non-production instance first.

- **Enable**: `API_VAULT_PROTOCOLS` lists any of `oauth`, `login`, `cookies`, `hmac`, `graphql`,
  `webhooks` (needs `API_VAULT_ENABLED`; an unknown name fails startup). Migration `0054` adds the
  session, receiver and delivery tables either way. A protocol not listed is refused with
  `protocol_disabled` where it would enter or run.
- **Set a protocol credential** (a person, with the management API or the console; never MCP): `PUT
  .../environments/{envId}/credential` with `{"credential": {"type": ...}}`:
  - `oauth2_client_credentials`: `tokenUrl`, `clientId`, `clientSecret`, optional `authMethod`
    (`client_secret_basic` by default or `client_secret_post`), `scope`, `audience`;
  - `login`: `request` (`path` under the base URL, `method` `POST` or `PUT`, `format` `json` or
    `form`, `fields` with `{{name}}` templates), `values` (the secrets the templates name),
    `session` (`{"from": "json", "pointer": "/token"}`, `{"from": "header", "name": ...}` or
    `{"from": "cookie"}`), optional `apply` (`header`, `prefix`), `ttlSeconds`, `expiresInPointer`
    (needs `login`, and `cookies` for a cookie session);
  - `cookie`: `cookies`, a map of session cookies the jar starts from;
  - `hmac`: `secret` (`secretEncoding` `utf8`, `base64` or `hex`), `header`, `canonical` (a template
    of `{method}`, `{path}`, `{query}`, `{host}`, `{body}`, `{body_sha256}`, `{timestamp}`,
    `{nonce}`, `{header:Name}`), optional `algorithm`, `encoding`, `prefix`, `timestamp`, `nonce`,
    `keyId`; `aws_sigv4`: `accessKeyId`, `secretAccessKey`, optional `sessionToken`, `region`,
    `service`, `s3` (S3 signing rules: path as sent, `x-amz-content-sha256`; true by default for
    service `s3`) (both need `hmac`).

  Changing where a secret goes (another token URL, login path or field template, signed header or
  template) quarantines the operations until a person approves them again; rotating only the secret
  does not. Tokens and sessions are bound to the base URL's origin: moving it obtains new ones.
- **OAuth with consent** (`oauth`): `POST .../oauth/start {"issuer": "https://..."}` on the REST
  collection (the resource is the active environment's base URL), open the `authorizationUrl` and
  confirm in the browser, which finishes the consent (only a gateway without console sign-in shows a
  code to send to `.../oauth/complete`). When the grant can no longer be
  refreshed, calls answer `auth_required` naming this route: consent again. The grant is sent only
  to the origin it was consented for: another environment on another origin, or a base URL moved
  since the consent, answers `credential_mismatch` (give that environment its own credential, or
  consent again).
- **GraphQL** (`graphql`): an operation with `"method": "POST"` and `graphql: {document,
  operationName?, persisted?, introspection?, variables?}`. A `read` holds queries only; a mutation
  needs `write` or `destructive` and follows the account's permission mode like any write. A GraphQL operation may not
  declare a URL query parameter or fixed value named `query`, `operationName`, `variables` or
  `extensions` (in any case): a server could read it as the request instead of the stored document.
- **Inbound webhooks** (`webhooks`): `POST .../webhooks {"name": "events"}` creates a Standard
  Webhooks receiver and answers its URL and `whsec_` secret once (configure both at the sender now);
  `{"scheme": "hmac_sha256", "secret": ..., "signatureHeader": ..., "signaturePrefix": ...}` takes the
  sender's own secret. Declare `timestampHeader` or `deliveryIdHeader` only when the sender signs
  them, and name them in `signedContent` (Slack: `"signedContent": "v0:{timestamp}:{body}"`); for a
  sender that signs the body alone (GitHub, Shopify) declare neither, and duplicates are recognised
  by the body. Deliveries are verified, stored once per delivery id and kept for `retentionDays`
  (7 by default). Read them with `GET .../webhooks/{hook}/deliveries[/{id}]`; agents see metadata
  only with `api_webhooks` (a short id and the media type). A delivery never starts anything. A
  receiver URL is not a secret: junk sent to it never spends the receiver's own rate limit.
- **Monitor**: `auth_required` and `renewal_busy` on protocol collections (a refusing provider, or
  an API that keeps refusing fresh tokens or sessions, is paused from the third failure, up to
  15 min); 401, 413 and 429 answers on `/api/v1/api-hooks/*`
  (the scheduled run reports `apiWebhookDeliveriesPurged` and defers `api_webhook_retention` when
  its budget is short); audit rows `gateway.api_vault.webhook.*`.

## 11. Sync and suggested fixes (optional)

A REST collection can follow its documentation and learn from real traffic; every change is a
proposal a person applies ([ADR 0045](adr/0045-api-vault-sync-and-suggestions.md)).

- **Enable**: `API_VAULT_SYNC_ENABLED=true` (needs `API_VAULT_ENABLED`). Migration `0055` adds the
  source and proposal tables either way, and `0057` records who stands behind each proposal.
  Periodic checks also need `GATEWAY_MONITORING_ENABLED`; owners take turns in a scheduled run.
- **Follow a document**: `POST .../sync/sources` with `{"kind": "openapi_url", "url":
  "https://..."}` or `{"kind": "git", "provider": "github" | "gitlab", "repository": "owner/repo",
  "ref": "main", "path": "openapi.yaml"}` (a commit id as `ref` pins it). Public documents only: a
  URL holding a credential is refused (`secret_in_url`). `POST .../sources/{source}/check` checks
  now; the scheduled run checks due sources (default every 24 h, `intervalMinutes` 60 to 10080).
- **Upload evidence**: `POST .../sync/evidence {"log": <HAR, a JSON array or JSON lines>}` (at
  most 4 MiB and 1000 entries). Headers, cookies and credential-looking values are removed and
  listed in `evidence.secretsRemoved` (a header outside the known credential headers is listed as
  `<redacted>`); only HTTPS entries to the collection's environments are read; the log is never
  stored. A log that uses a credential as a JSON key is refused (`secret_in_log`): remove that part
  and upload again. Keys shaped like personal data or record ids (emails, phone numbers, long digit
  runs, UUIDs, hex ids) are dropped, path segments that read as values become path parameters, and
  merged schemas are capped (64 properties per object, a node budget per upload); `evidence.truncated`
  says where something was cut.
- **Suggest from history**: `POST .../sync/suggestions` reads statuses always and, when the
  collection opted in to payload history and you call as a person, the types of recent payloads. A
  proposal built from payloads is `personOnly`: a delegated agent token gets `person_only` when it
  reads it, as it would for the payloads.
- **Review and apply**: `GET .../sync/proposals?status=pending`, then `GET .../proposals/{id}` for
  the diff, breaking changes, suggestions with evidence counts and the impact on profiles. Apply
  with `POST .../proposals/{id}/apply {"digest": ...}` (and the import's `include`, `conflicts` and
  `remove`) as a person signed in directly, from a client that had no part in the proposal: not the
  one it is attributed to (`proposedByClient`), not the one that added its source (`sourceClient`)
  and not the one whose check, upload or history read produced it (`requestedByClient`). The
  console of another session is the usual choice. Removals delete at once, so this review is the
  only one they get; applied additions and changes start quarantined: approve them from yet
  another client. An apply that selects nothing leaves the proposal pending. Refusals:
  `version_stale` (the collection changed: check or suggest again), `proposal_expired` (7 days),
  `proposal_closed` (also when it expired or closed while the apply ran; nothing was written),
  `separation_of_duties`, `person_only` (a delegated or service token). Agents use `api_sync` for
  everything but apply and dismiss.
- **Monitor**: `GET /api/v1/connections/{id}/impact` answers `sync.pending`; sources report
  `status`, `errorCode` and `failures` (checks back off after failures); the scheduled run reports
  `apiSync` or lists `api_sync` in `deferred`. On Workers Free the other steps usually leave no room
  for a source, so periodic checks need `SCHEDULED_RUN_BUDGET=paid` or Node; on-demand checks work
  everywhere. Audit rows `gateway.api_vault.sync.*`.
- **Turn off**: unset the flag; applied operations stay and roll back like any import (see 8).

## Known limits

The [beta scorecard](api-vault-beta-scorecard.md) records the measured targets and the remaining
risks, including what has not been measured on Cloudflare Workers and D1 yet.
