# ADR 0043: Reusable typed functions over governed tool calls, off by default

Status: accepted for #170 on 2026-12-17 by the owner-directed run that implemented it. The feature
ships **disabled** behind its own flag, `GATEWAY_FUNCTIONS_ENABLED`, which needs the `gateway`
module. Functions run on the Code Mode sandbox of [ADR 0042](0042-api-vault-code-mode.md) once it is wired in
(decision 4); until then a call answers `runtime_unavailable` while saving, reviewing, versioning
and test runs work. The owner may revise any decision below before an operator turns it on.

## Context

Issue #170 (epic #158, "API over MCP") asks for reusable functions: small typed JS/TS programs over
the owner's tools that a person can save, edit, test, version, restore and roll back, and that an
agent can call over MCP or a person over REST, with agents able to propose a function and nested
calls governed exactly like direct ones. Workflows ([ADR 0030](0030-gateway-workflows.md)) already
cover declarative step lists; functions add code, a typed interface and versions. Scheduling,
triggers, visual builders and workflow orchestration are out of scope.

## Decision

1. **Its own flag.** `GATEWAY_FUNCTIONS_ENABLED` (off by default) is refused at startup without the
   `gateway` module. Off: no `/api/v1/functions` route (404) and no function tool. The storage
   (migration `0052_api_functions`: `gateway_functions`, `gateway_function_versions`) is created
   either way and an older build ignores it.
2. **A function is a name and immutable versions.** A version holds the source (JavaScript or
   TypeScript declaring `async function main(input, tools)`), an input and an output JSON Schema, a
   description, the tools it may call (`server` and `tool`, at most 20), a timeout and a tool call
   cap. Bounds live in [`model.ts`](../../packages/core/src/functions/model.ts): 100 functions per
   owner, 100 versions per function, 32 KiB of source, 16 KiB per schema, 25 tool calls and 120 s
   at most, a 256 KiB output. A save never edits a version: it records a new one with a `sha256:`
   digest of its whole definition. Every row carries the owner and every query filters on it.
3. **Review before anything runs.** Every new version is `proposed`. It becomes callable only when a
   person approves it naming the digest they read, from a client other than the one that saved it
   (`separation_of_duties`), as API Vault definitions are reviewed
   ([ADR 0037](0037-api-vault-agent-authoring.md)). Only a `user` principal decides
   (`principal_not_allowed`); a stale digest is `digest_mismatch`, a decided version `not_pending`.
   An agent proposes with `mcp_propose_function` (`mcp:invoke`): its version has origin `agent`, at
   most 20 agent proposals wait per owner, and the agent's own client can never approve it. No MCP
   tool approves.
4. **One runtime interface; Code Mode is the sandbox.**
   [`runtime.ts`](../../packages/core/src/functions/runtime.ts) defines `FunctionRuntime`
   (`run({language, source, input, broker, signal, limits})`) and the broker the code calls
   (`tools.call(server, tool, args)` resolves to `{ok, structuredContent?, content?}` or
   `{ok: false, error}` and never throws). The gateway module takes the runtime as the
   `functionRuntime` option. **Integration point:** `defaultFunctionRuntime()` in `runtime.ts`
   returns the unavailable runtime; once the Code Mode sandbox (ADR 0042, `GATEWAY_CODE_MODE_ENABLED`)
   lands, it returns that sandbox's adapter (or the Worker and Node entry points pass it as
   `functionRuntime`). Nothing else changes: the broker, limits and checks stay in the gateway.
   Tests run against an in-process `node:vm` runtime that is not a security boundary and is never
   shipped.
5. **Typed interface, checked both ways.** Both schemas must sit in a small subset (`type`,
   `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, numeric and length
   bounds, `pattern`, annotations; the root an object) so that compatibility can be decided:
   anything else is `invalid_schema` with the keyword's path. The input is validated before the
   code starts (`invalid_arguments`, nothing runs), the output before it is answered
   (`invalid_output`). Each version shows its TypeScript signature.
6. **Versions, majors and pinning.** Each version belongs to a major. A save is compared with the
   latest approved version: when the new input schema may refuse an input the old one accepted, or
   the new output schema may return a value the old one never could, the save is refused with
   `breaking_change` and the breaks by JSON path, unless `breaking: true` starts a new major. The
   check is conservative: it reports a break whenever it cannot prove coverage (for example a new
   typed property on an open object). Approval checks again against the latest approved version of
   the same major, so two proposals approved in turn cannot break callers together. Majors only
   grow. A call names a function and optionally `version` (that approved version) or `major` (its
   latest approved version); by default the latest approved version runs.
7. **Rollback and restore.** Rollback makes an approved version current by withdrawing every newer
   approved version (`not_approved` when the target is not approved): calls pinned to a withdrawn
   version answer `version_not_found`. Restore saves an earlier version's definition again as a new
   proposed version, checked and reviewed like any save. Diff answers the changed fields, a bounded
   line diff of the source and the compatibility verdict.
8. **Nested calls are direct calls.** The broker sends each tool call through `invokeTool`, the path
   of `mcp_call_tool`, with the caller's own principal: rate limit, resolution, the discover filter,
   workspace membership and shares ([ADR 0039](0039-api-vault-sharing-and-limits.md)), the device
   route ([ADR 0041](0041-api-vault-device-route.md)), `invoke` policy, argument validation,
   approvals and audit all apply as they stand when that call is made, so a revocation between two
   calls refuses the next one with the code a direct call would get. Each nested audit row carries
   the function call's id (`functionCall`), and the `gateway.function.call` row lists the
   invocation ids. Before each call the broker also refuses an undeclared tool
   (`tool_not_declared`), a call past the version's cap (`call_limit`), a caller whose token
   expired or whose EMA grant ended (`token_expired`, `grant_revoked`, which stop the run), and a
   version no longer approved (`function_revoked`, which stops the run). Nested calls run one at a
   time in the order the code makes them.
9. **Approvals stop the run.** A nested call held for approval stops the run: no later call is made
   and the caller gets `approval_required` with each approval id. The caller calls again with
   `approvals: [...]`; a nested call consumes an offered approval only when a person approved it for
   exactly that tool and argument digest, so the same policy, approval and audit apply as to a
   direct call. A still-pending offer is not consumed: the call is held again.
10. **Test runs send nothing.** `POST /functions/test` (a draft) and
    `POST /functions/{id}/versions/{version}/test` (any saved version, proposed included) evaluate the
    source with a broker that checks declared tools and caps and answers each call from the caller's
    stubs (`dry_run` without one). A management token can therefore test what it cannot invoke.
11. **D1 budget.** The broker charges each nested call before it is made against the deployment's
    per-request budget (`SCHEDULED_RUN_BUDGET`: 45 queries on Workers Free, 900 on Paid), using the
    costs measured with `countingDatabase` and pinned in `gateway-functions-budget.test.ts`: 4 for
    the call itself, 13 per nested call (11 for a read), 14 for one that consumes an approval. A call
    that would pass the budget is refused with `budget_exceeded` before it is sent (3 nested calls
    fit on Workers Free).
12. **Management parity.** The REST routes and the `api_functions` MCP tool (`mcp:manage`) share the
    management app, so they share the error envelope, `?dryRun=true` previews (nothing written, a
    refusal audited with `dryRun: true`), `fields` selection and paging with totals. Changes commit
    with their audit record (`gateway.function.add|save|restore|approve|reject|rollback|remove`);
    test runs, calls and proposals are audited as `gateway.function.test|call|propose`.
    `mcp_list_functions` and `mcp_describe_function` need `mcp:discover`, `mcp_call_function` and
    `mcp_propose_function` need `mcp:invoke`.
13. **No secrets in definitions or audit.** A credential-shaped value in the source, description or
    schemas refuses the save (`credential_in_definition`); messages name fields, never values. Audit
    rows hold names, versions, digests, codes and counts, never the source, inputs or outputs.

## Rejected alternatives

- **Running functions in the gateway isolate without a sandbox.** Owner code would share the
  gateway's globals and bindings. The sandbox is ADR 0042's job; this ADR only defines the
  interface.
- **Letting code call `invokeTool` in batches or in parallel.** Serial calls keep the budget, the
  call cap and a held approval exact; parallelism can come later with its own budget rule.
- **Last-writer-wins edits.** Every save is a new version and `expectedLatest` refuses a stale edit
  (`conflict`).
- **Full JSON Schema.** Compatibility between arbitrary schemas is undecidable in general; a subset
  keeps the verdict sound.

## Consequences and known gaps

- Until Code Mode is wired, a call answers `runtime_unavailable`.
- A call held for approval is run again from the start once the approval is offered, so the code's
  earlier calls are made again (each one governed and audited again). Functions should make writes
  last, or be safe to repeat.
- An approval of a shared call ([ADR 0039](0039-api-vault-sharing-and-limits.md)) is decided in the
  workspace, not by `/approvals`; it is offered to a nested call only when it is approved for the
  same tool name and argument digest.
- The compatibility check may report a break that a person can see is harmless; `breaking: true`
  is the way through.
