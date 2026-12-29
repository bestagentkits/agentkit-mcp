# ADR 0035: REST collection import, export and versions (API Vault, P2)

Status: accepted for the API Vault epic's import, export and versions slice on 2026-12-17 by the
owner-directed run that implemented it. It builds on [ADR 0033](0033-api-vault-rest-execution.md)
and [ADR 0034](0034-api-vault-collections-and-discovery.md) and ships behind the same flag,
`API_VAULT_ENABLED`, off by default. The owner may revise any decision below before an operator
turns it on.

## Context

A REST collection could only be built one operation and one environment at a time, and exported
as a secret-free document nothing could read back. People hold their APIs as OpenAPI documents,
Postman collections and environments, cURL commands and dotenv files. Every one of those formats
routinely carries secrets (a bearer token in a header, a key in a query string, a password in a
Postman variable), may be hostile (a document from an unknown vendor), and changes over time, so a
re-import must show what changes and what breaks before it writes anything, and a bad change must
be reversible.

## Decision

1. **Parsing is bounded and local.** The parsers live in
   [`apivault/import/`](../../packages/core/src/apivault/import/) and take the document inline:
   OpenAPI 3.0 and 3.1 (JSON or YAML), Postman Collection v2.1 (and v2.0) and Postman environments,
   cURL commands (one or several, `\` continuations, comment lines), dotenv lines, and the gateway's
   own `agentkit.api-collection/v1` export; `format: "auto"` detects them.
   - _Optional URL input_. The console and HTTP management routes also accept `openapiUrl`
     instead of `document` and `format`. The [import handler](../../packages/core/src/modules/gateway/rest-api-vault-import.ts)
     fetches only that explicit public HTTPS URL, under the caller's host restrictions and the
     public destination policy. The GET has no credentials or redirects, a 15-second timeout
     and a 2 MiB limit. Each preview, dry run and apply reads it again as OpenAPI 3.x, so a change
     to the prepared definitions invalidates the digest. This does not create a sync source.
     The MCP tool continues to accept inline documents only.
   - _Bounds_ (`IMPORT_LIMITS` in [`types.ts`](../../packages/core/src/apivault/import/types.ts)):
     2 MiB per document (a request may be 64 KiB more for its other fields, else
     `413 import_too_large`), 64 levels of nesting (checked by a linear scan before `JSON.parse`),
     250 000 values, 10 000 entries per array or object, 32 `$ref` hops, 200 000 values inlined from
     references, 1 000 requests, 16 folder levels and 500 listed omissions. Exceeding one is
     `400 import_too_complex`; the message names the limit, never a value.
   - _References_: only local `#/` JSON pointers are resolved, by a budgeted resolver; any other
     `$ref` (a URL, a relative file, `#` with no pointer) is refused (`400 unsupported_ref`) before
     the document is interpreted. No reference is fetched. A schema that refers to itself keeps a
     `{}` at the recursion (`recursive_schema` omission) instead of failing.
   - _YAML_ is a safe subset read by a small bounded reader
     ([`yaml.ts`](../../packages/core/src/apivault/import/yaml.ts)): block and flow collections,
     plain, quoted and block scalars. Anchors, aliases, tags, merge keys, complex keys, directives,
     several documents and duplicate keys are refused (`invalid_import`), so alias expansion
     ("billion laughs") and type confusion cannot happen. No YAML library was added.
   - _Scripts_ (Postman pre-request and test scripts) are never run or kept (`script_ignored`).
2. **Never a secret in a definition; credentials only from a separate field.** Auth is mapped to a
   credential _type and placement_ only (`bearer`; `basic`; `api_key` in a header or one query
   parameter; OAuth flows map to `bearer` with an omission saying the flow is not run; digest,
   cookies, signatures and the like are `unsupported_auth`). Credential headers and parameters,
   variables and auth fields whose names denote a credential, values the audit scrubbers would
   change, and examples are dropped and listed as omissions (`secret_dropped`,
   `credential_parameter`). A credential is sealed into an environment only when the request's own
   `credentials` field names that environment; otherwise an environment created from a document
   that declares auth waits for one (`auth_required`). Every imported operation and environment
   then passes the same save-time validation as the management routes (`invalid_operation`,
   `invalid_environment`, literal-secret refusal); one that fails becomes an omission instead of
   failing the whole import.
3. **Imported shape.** Path, query and header parameters become declared parameters (cookie and
   non-scalar parameters are omissions), a JSON request body (`application/json` or `+json`) keeps
   its schema through a keyword allow-list (`nullable` becomes a `null` type), a Postman or cURL
   JSON body yields an inferred schema of types only (never values), and any other body (form,
   multipart, file, GraphQL, XML) is dropped (`non_json_body`). OpenAPI servers become
   environments (server variables filled with their defaults); Postman folders become tags;
   `{{baseUrl}}`-style variables become the environment base URL. Every omission is a
   machine-readable `{code, at, message}` entry, the message naming the field, never its value.
4. **Preview, then apply bound to the preview.** `POST /connections/rest-import/preview` (a new
   collection) and `POST /connections/{id}/import/preview` (an existing one) write nothing: they
   answer the operations and environments as they would be stored, a diff against the collection as
   it stands, the conflicts, the omissions and a SHA-256 digest over the prepared import and the
   current collection. The apply (`.../rest-import/apply`, `.../{id}/import/apply`) parses the
   document again, recomputes the digest and refuses a different one (`409 import_stale`), so an
   apply commits exactly what was previewed or nothing. The apply is planned against the
   collection's latest version, read before the plan, and its batch commits only while that is
   still the latest (a first statement fails the batch otherwise); an edit that lands while the
   apply seals credentials or checks destinations is kept and the apply answers `import_stale`.
   - _Selective merge_: `include` names the operations and environments to apply (all when
     absent). An item in both the document and the collection that differs is a conflict, resolved
     per item as `keep` (default), `replace` or `rename` to a new free name. Removing an operation
     needs it in `remove`, and only an operation the diff lists as removed can be named; an import
     never removes an environment. A dotenv file or Postman environment imports variables into
     environments and never touches operations. Naming an item that is not an included conflict, or
     an unchanged one, is `400 invalid_import` with nothing written.
   - _Credentials and variables survive_: replacing an environment merges variables (imported
     names win), keeps its credential, secret reference and `invoke` binding, and changes the base
     URL only when the document names one.
5. **Export as the collection document or OpenAPI 3.1.** `GET /connections/{id}/export` keeps the
   `agentkit.api-collection/v1` document by default and takes `format=openapi` for an OpenAPI 3.1
   document ([`openapi-export.ts`](../../packages/core/src/apivault/openapi-export.ts)): one server
   per environment with the active one first, gateway-only details (risk, fixed headers and query
   values, pagination, timeout) in `x-agentkit-*` extensions that the OpenAPI import reads back, so
   an export imports again with no change. Both carry an `omissions` array (`x-agentkit-omissions`
   in OpenAPI): redacted values, `{{variable}}` references written with the active value, and a
   credential whose placement the export cannot state. A sealed credential is never opened, so its
   header name is unknown; only a query `api_key` placement (stored in clear) is declared as a
   security scheme.
6. **An immutable version on every definition change, at most 50.** Each change to a collection's
   definitions commits, in the same batch as the change and its audit record, a statement that has
   SQLite snapshot the operations and environment fields (name, base URL, variables, credential
   query name, active, whether it has its own slot) from the rows as stored
   ([`versions.ts`](../../packages/core/src/apivault/versions.ts), table `api_collection_versions`,
   migration `0045_api_vault_versions`). A snapshot equal to the latest is not added, so replacing
   a credential or a policy binding adds no version. The oldest beyond 50 are pruned in the same
   batch, and versions are deleted with their connection (`api_vault_forget_versions` trigger).
   Credentials, sealed slots and secret references are never in a snapshot. Each version records
   who made it (subject and client) and why (the audit action of the change).
7. **Diff with breaking-change classification.** `GET .../versions/{version}/diff?from=` and every
   import preview use one diff ([`diff.ts`](../../packages/core/src/apivault/diff.ts)): operations
   and environments added, removed and changed (by top-level field), and breaking changes coded
   `operation_removed`, `method_changed`, `path_changed`, `parameter_added_required`,
   `parameter_now_required`, `parameter_removed`, `parameter_moved`, `body_added_required`,
   `body_now_required`, `body_removed`, `body_property_required`, `type_narrowed` and
   `environment_removed`, each with where it happened.
8. **Rollback restores definitions, not secrets or policy.** `POST .../versions/{version}/rollback`
   (with an optional `expectedVersion`, `409 version_stale` when another change came since, checked
   again inside the commit's batch like an import apply's version) makes
   the operation set match the version and re-creates an environment the version had that is gone
   since (with an empty own slot when it had one, so it sends nothing until a credential is set).
   Existing environments are left as they are, so current credentials, secret references, variables
   and call policy bindings survive. Outside the definitions only operation call policy follows the
   operations (ADR 0036 §4): a restored operation has no rule of its own (ADR 0050),
   and a removed one takes its operation-level Auto with it, while an Ask or Deny stays; cache rules and profile pins do not
   change. The rollback is an edit like any other: committed with its audit
   record and a new version. Every operation it adds or replaces is quarantined until a person
   approves it from a client other than the one that rolled back, even when the restored definition
   was approved before: the same batch forgets the catalog's approval of each one (a manager's hold
   is kept), so the rebuild never reactivates a remembered fingerprint, and a rollback cannot undo a
   person's removal or change without a fresh review. A client that holds a live API draft cannot roll
   back operations in (`separation_of_duties`, ADR 0037 §7), as it cannot register them by any other
   route.
9. **Same governance as every edit.** All routes need `mcp:manage` and are mounted only with the
   flag (404 otherwise). An import or rollback records its editor (`edited_by_client`), so the
   client that imported cannot approve what it imported (`separation_of_duties`), and every new or
   changed operation waits in quarantine. No write brings back an approval given earlier: an import
   apply (a saved API draft included), an operation's own add, replace and delete routes (which the
   `api_operations` tool reaches) and a workspace editor's change forget, in their batch, the
   catalog approval of every operation whose stored definition they add, change or remove (a
   manager's hold is kept; a replace that leaves the definition as it is keeps the approval). So
   re-adding a deleted operation unchanged, or editing one back to a definition approved before,
   waits for a fresh review from a client other than the editor's, as a rollback does. The same
   holds for the environment an operation is sent to: an environment write or an import apply that
   changes the active environment's binding (or which one is active) forgets every operation's
   approval in its batch, so going back to a reviewed destination is reviewed again (ADR 0034 §3). Every write
   is committed with its audit record (`gateway.connection.add`, `gateway.api_vault.import.apply`,
   `gateway.api_vault.version.rollback`); a refused preview or apply is audited
   (`gateway.api_vault.import.preview` for previews) with the error code, never the document.

## Measured

Local, node:sqlite, a 4-core container under load from a parallel run (single runs, so indicative
only):

| Hostile input                                                      | Outcome              | Time   |
| ------------------------------------------------------------------ | -------------------- | ------ |
| 100 000 nested arrays (200 KB)                                     | `import_too_complex` | 0.8 ms |
| 300 000-element array (600 KB)                                     | `import_too_complex` | 8 ms   |
| 3 MiB document                                                     | `import_too_large`   | 3 ms   |
| Remote `$ref`                                                      | `unsupported_ref`    | 0.1 ms |
| YAML alias expansion ("billion laughs")                            | `invalid_import`     | 1 ms   |
| 30 schemas each referencing the next twice (2^30 inline expansion) | `import_too_complex` | 150 ms |

The reference fan-out case is the slowest refusal: the resolver stops at the 200 000-value
expansion budget.

## Rejected alternatives

- _A YAML library_: the common ones expand aliases, resolve tags and accept merge keys, each a
  denial-of-service or confusion risk, and none is bounded by node count. A subset reader covers
  OpenAPI documents as published and refuses the rest.
- _Fetching `$ref` or URLs found inside documents_: an SSRF and exfiltration path from a document the operator
  does not control. A person who needs a remote fragment can inline it first.
- _Storing document secrets as environment credentials automatically_: the person would not know a
  secret was taken from a file, and a shared document's leaked token would become live. The
  separate `credentials` field makes it an explicit act.
- _Snapshots built in TypeScript_: a snapshot built from what the route meant to write could
  disagree with what was stored; SQLite builds it from the rows in the same batch.
- _Rollback that restores environments and credentials_: it would resurrect a revoked secret or
  undo a `deny` binding. Definitions roll back; secrets and policy only move forward.

## Rollback

Turning `API_VAULT_ENABLED` off removes every route (404). The `api_collection_versions` table is
additive; leaving it in place is harmless, and it empties as connections are deleted.

## Gaps and risks

- A secret in a header or variable whose name does not denote a credential, and whose value does
  not look like one to the scrubbers, cannot be recognized and is imported as a fixed value. The
  preview shows every stored header and variable so a person can see it before applying.
- The YAML reader is a subset: a valid document that uses anchors, tags or several documents is
  refused rather than read. Convert it to JSON first.
- An OpenAPI export cannot state a header credential's placement (`credential_placement_unknown`),
  so a re-import of it leaves that environment waiting for a credential.
- Versions hold environment variables, which are non-secret by rule but may be sensitive to the
  owner. They are deleted with the connection, not otherwise expired.
- Timings are node:sqlite only; the D1 statement count of a large import apply and the Workers
  CPU cost of the 2 MiB bound are still owed before the flag is on.
