# ADR 0043: Reusable typed functions over governed tool calls, off by default

Status: accepted for #170 on 2026-12-17 by the owner-directed run that implemented it. The feature
ships **disabled** behind its own flag, `GATEWAY_FUNCTIONS_ENABLED`, which needs the `gateway`
module. Functions run on the Code Mode QuickJS sandbox of [ADR 0042](0042-api-vault-code-mode.md)
(decision 4), whether or not `GATEWAY_CODE_MODE_ENABLED` is on. The owner may revise any decision
below before an operator turns it on.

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
   (10 minutes in the background, [ADR 0067](0067-code-and-functions-go-on-in-the-background.md))
   at most, a 256 KiB output. A save never edits a version: it records a new one with a `sha256:`
   digest of its whole definition. Every row carries the owner and every query filters on it.
3. **Review before anything runs** (in Automatic mode with Code Mode on, a version runs at once,
   [ADR 0055](0055-agent-functions-in-automatic-mode.md)). Every new version is `proposed`. It becomes callable only when a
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
   `{ok: false, error}` and never throws). `defaultFunctionRuntime()` returns the adapter in
   [`quickjs-runtime.ts`](../../packages/core/src/functions/quickjs-runtime.ts) over the Code Mode
   sandbox: each run is one fresh QuickJS-WASM instance; the source, its TypeScript types stripped by
   the Code Mode transpiler, is followed by a fixed epilogue that calls `main` with the input (passed
   as JSON text) and a frozen `tools` whose `call` goes to the functions broker, which answers every
   call as a value (a `ToolError` the sandbox raises for arguments that are not JSON becomes
   `{ok: false, error}` too). The broker, the declared-tool check, the call cap, the D1 budget,
   revocation and `invokeTool` stay in the gateway; the sandbox adds its own ceilings: the version's
   timeout (`timeout`), the run's output cap (`output_too_large`), and Code Mode's 32 MiB heap,
   interpreter tick budget (about two to three seconds of work, metered built-ins included; ADR 0042,
   decision 6), 8 MiB of inbound tool results and a
   backstop of 100 sandbox calls (`resource_exhausted`). The caller's cancellation ends the run and
   the call in flight (`cancelled`). The code also sees the rest of the Code Mode SDK (`tools.<server>`,
   `call`, `console`); each of those calls reaches the same functions broker, and console output is
   kept within 4 KiB and dropped, never returned or audited.
   **The sandbox is a library, not a feature.** Functions run whenever `GATEWAY_FUNCTIONS_ENABLED`
   is on; `GATEWAY_CODE_MODE_ENABLED` gates only the `mcp_run_code` tool, so an operator can offer
   reviewed functions without letting agents run arbitrary code. **Shared admission.** Function
   runs and Code Mode runs share the sandbox's admission (ADR 0042, decision 6): one run per owner at
   a time by default (`GATEWAY_SANDBOX_RUNS_PER_OWNER`), two per Workers isolate since both draw
   WebAssembly memory from it, one per sandbox thread on Node (ADR 0042, decision 11). A run past it
   is refused before anything runs with `runtime_busy`, the one function failure answered
   `retryable: true`; its `tool_call` charge is given back and the call is audited as `denied` with
   reason `runtime_busy`. A host may still inject
   another runtime through the `functionRuntime` option (`UNAVAILABLE_FUNCTION_RUNTIME` turns
   execution off: calls answer `runtime_unavailable`). Tests run the real sandbox; no in-process
   `node:vm` runtime exists, and a test asserts that no module under `src/` reaches one.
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
   version answer `version_not_found`. In Automatic mode an agent can do this too
   (`mcp_rollback_function`, ADR 0055). Restore saves an earlier version's definition again as a new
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
9. **Approvals stop the run; the retry resumes it.** A nested call held for approval stops the run:
   no later call is made and the caller gets `approval_required` with each approval id and a
   `continuation`: the results of the nested calls that completed before the hold, sealed with the
   deployment's data keys under the owner
   ([`function-continuation.ts`](../../packages/core/src/modules/gateway/function-continuation.ts)),
   bound to the function version, the input digest and the caller (owner, client and grant), for
   about 24 hours, at most 48 Ki characters of results. The caller calls again with the same input,
   `approvals: [...]` and the `continuation`. Each earlier call is then answered from the
   continuation (status `replayed`, its original `invocationId`) instead of being sent again, as long
   as the code makes the same call (server, tool, argument digest) at the same position; from the
   first difference on, every call is sent. So a function that creates a record before a write that
   needs approval does not create it twice. A continuation for another version, input or caller, or
   one that was altered or expired, is refused before anything runs (`continuation_invalid`). Results
   that did not fit are sent again, and the answer says so. The offered approval ids are read once,
   before the run, in one query charged to the D1 budget; a nested call consumes an offered approval
   only when a person approved it for exactly that server, tool and argument digest, so the same
   policy, approval and audit apply as to a direct call. A still-pending offer is not consumed: the
   call is held again.
10. **Test runs send nothing.** `POST /functions/test` (a draft) and
    `POST /functions/{id}/versions/{version}/test` (any saved version, proposed included) evaluate the
    source with a broker that checks declared tools and caps and answers each call from the caller's
    stubs (`dry_run` without one). A management token can therefore test what it cannot invoke.
11. **D1 budget.** The broker charges each nested call before it is made against the deployment's
    per-request budget (`SCHEDULED_RUN_BUDGET`: 45 queries on Workers Free, 900 on Paid), using the
    costs measured with `countingDatabase` and pinned in `gateway-functions-budget.test.ts`: 4 for
    the call itself, 13 per nested call (11 for a read), the same for one that consumes an approval,
    plus 1 for reading the offered approval ids when there are any; a replayed call costs none. A call
    that would pass the budget is refused with `budget_exceeded` before it is sent (3 nested calls
    fit on Workers Free).
12. **Management parity.** The REST routes and the `api_functions` MCP tool (`mcp:manage`) share the
    management app, so they share the error envelope, `?dryRun=true` previews (nothing written, a
    refusal audited with `dryRun: true`), `fields` selection and paging with totals. Changes commit
    with their audit record (`gateway.function.add|save|restore|approve|reject|rollback|remove`);
    test runs, calls and proposals are audited as `gateway.function.test|call|propose`.
    `mcp_list_functions` and `mcp_describe_function` need `mcp:discover`, `mcp_call_function` and
    `mcp_propose_function` need `mcp:invoke`, as does `mcp_rollback_function` (ADR 0055).
13. **No secrets in definitions or audit.** A credential-shaped value in the source, description or
    schemas refuses the save (`credential_in_definition`); messages name fields, never values. Audit
    rows hold names, versions, digests, codes and counts, never the source, inputs or outputs.

## Rejected alternatives

- **Running functions in the gateway isolate without a sandbox.** Owner code would share the
  gateway's globals and bindings. The sandbox is ADR 0042's; this ADR defines the interface and the
  adapter.
- **Gating functions on `GATEWAY_CODE_MODE_ENABLED`.** It would force an operator who wants only
  reviewed functions to also let agents run arbitrary code; the sandbox is the same either way.
- **A separate concurrency cap for functions.** Both features spend the same isolate memory; two
  caps of two would allow four runs and risk the 128 MB Workers isolate.
- **An idempotency key instead of a continuation.** A key derived from the version, input and call
  index would protect only upstreams that honour one; replaying recorded answers protects every
  upstream and also keeps the code's view of the earlier calls identical.
- **Letting code call `invokeTool` in batches or in parallel.** Serial calls keep the budget, the
  call cap and a held approval exact; parallelism can come later with its own budget rule.
- **Last-writer-wins edits.** Every save is a new version and `expectedLatest` refuses a stale edit
  (`conflict`).
- **Full JSON Schema.** Compatibility between arbitrary schemas is undecidable in general; a subset
  keeps the verdict sound.

## Consequences and known gaps

- Admission is per instance (isolate or process): several Workers isolates serving one owner each
  admit that owner's share, so the per-owner limit is a per-instance fairness bound, not a global
  one. A caller past it gets the retryable `runtime_busy`.
- A function's `console` output is dropped: there is no log channel in the call answer or the audit
  yet, so debugging uses test runs and the returned value.
- Allocation-heavy code costs more wall time per interpreter tick (ADR 0042, Consequences): a
  function filling its 32 MiB heap with small strings took about 9 s under Node before the heap
  limit stopped it. On Node it runs on its own thread, terminated at the version's timeout (at most
  120 s), so it never blocks the gateway. On Workers the metered tick budget is the only bound the
  gateway enforces, with the residual risk ADR 0042 describes (one native call, unmetered
  built-ins); the platform CPU limit is the backstop, as for Code Mode.
- Plain JavaScript also passes through the TypeScript transform, so the rare JavaScript that reads as
  TypeScript (such as `a < b > c`) is parsed as TypeScript.
- The retry runs the code again from the start; only the nested calls are answered from the
  continuation. A function whose code takes another path on the retry (it reads a clock or random
  value, or the input differs) sends its calls from the first difference on, and a caller that does
  not hand the continuation back sends every call again. Results past the continuation's size are
  sent again too. Functions should still make writes last where they can.
- An approval of a shared call ([ADR 0039](0039-api-vault-sharing-and-limits.md)) is decided in the
  workspace, not by `/approvals`; it is offered to a nested call only when it is approved for the
  same tool name and argument digest.
- The compatibility check may report a break that a person can see is harmless; `breaking: true`
  is the way through.
