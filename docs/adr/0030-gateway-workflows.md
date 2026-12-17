# ADR 0030: Saved gateway workflows over governed tool calls, off by default

Status: accepted for #155 on 2026-12-17 by the owner-directed run that implemented it. The feature
ships **disabled** behind its own flag, `GATEWAY_WORKFLOWS_ENABLED`, which needs the `gateway`
module. The owner may revise any decision below before an operator turns it on.

## Context

Issue #155 ("API over MCP") asks for reusable API workflows that agents can run as MCP tools or
read as skills: saved definitions with typed inputs, steps over registered operations, branching,
bounded parallelism, timeouts and retries, approvals that pause and resume a run, a redacted
history, and no credentials in definitions or exports. This repository has no separate API vault;
the owner directed that the backlog be built on the existing MCP gateway, where a **registered
operation** is a catalogued upstream tool: one of the owner's connections plus a tool name.

## Decision

1. **Its own flag.** `GATEWAY_WORKFLOWS_ENABLED` (off by default) is refused at startup without the
   `gateway` module. Off: no `/api/v1/workflows` route (404), no workflow tool, no run writes and no
   scheduled purge. The storage (migration `0038_gateway_workflows`: `gateway_workflows`,
   `gateway_workflow_runs`, `gateway_workflow_run_steps`) is created either way and an older build
   ignores it.
2. **People write definitions, agents run them.** Definitions are created, replaced and deleted
   only through the management API behind the `mcp:manage` gate, so the shared separation of duties
   refuses a token that also holds `mcp:invoke`, and every change commits with its audit record
   (`durableCommit`, `gateway.workflow.add|update|remove`). Agents get `mcp_list_workflows`
   (`mcp:discover`) and `mcp_run_workflow` (`mcp:invoke`); a run never starts over REST, because a
   management token cannot invoke tools. Every row carries the owner and every query filters on it.
3. **Definition format** ([`workflow-model.ts`](../../packages/core/src/modules/gateway/workflow-model.ts)).
   A name under the MCP tool naming rules, a description, `inputs` (an object JSON Schema the bounded
   validator accepts; run inputs are validated against it), an optional run deadline, and up to 20
   steps, single or in parallel groups of 2 to 4. A step names `server` or `connectionId`, a `tool`,
   an argument template, an optional `when` condition, an optional `fingerprint` pin, `timeoutMs`
   and `retries`. Bounds live in
   [`workflow-limits.ts`](../../packages/core/src/modules/gateway/workflow-limits.ts).
4. **A small path language, no code.** In a template, an object that is exactly
   `{"$ref": "<path>"}` is replaced by the value at the path: `inputs.<name>` or
   `steps.<id>.structuredContent|content|isError`, followed by `.key` and `[index]` segments (at
   most 16, 256 characters). Resolution walks own properties of plain JSON only. An unresolved
   reference drops its key (an array element becomes null), so the catalogued input schema, checked
   on the governed path, decides whether the call is still valid. Conditions are trees of `eq`,
   `ne`, `gt`, `lt` and `exists` comparisons on references and literals (or another reference) with
   `and`, `or` and `not`, at most 32 nodes and 4 levels; `eq`/`ne` compare canonical JSON and
   `gt`/`lt` hold only between two numbers or two strings. A false condition marks the step
   `skipped`.
5. **Save-time checks.** Every reference must parse and name a declared input or a step of an
   earlier entry: an unknown step, the step itself, a later step or a step of the same parallel
   group is refused, so steps can never form a cycle. Each step must name one of the owner's
   connections and a tool catalogued on it (`invalid_target`). Messages name JSON paths, never
   values.
6. **No credentials in definitions or exports.** A literal string the audit scrubbers would change
   (bearer and basic credentials, JWTs, prefixed API keys, URL userinfo or sensitive query values),
   and any non-empty literal under a key that names a credential (the approval page's rule:
   `api_key`, `password`, `client_secret`, `authorization`, ...), refuses the definition with
   `credential_in_definition`; descriptions and the inputs schema are scrubbed the same way. A
   secret a run needs comes from the run's inputs, which are never stored, or from the connection's
   own sealed credential. The broader audit payload key rule is not used because it would refuse
   ordinary arguments such as `author`. `GET /workflows/{id}/skill` writes SKILL.md text from the
   checked definition and connection names only.
7. **One governed path.** Each step is one call through `invokeTool`, the path `mcp_call_tool` and
   direct tools take: the per-owner call limit, the discover filter, the fingerprint pin, `invoke`
   policy, argument validation, approvals and audit apply to every step as they stand when it
   starts. A deny policy or a revoked grant that lands mid-run denies the next step it covers and
   stops the run (`failed`, `policy_denied`). Each step's call carries its own invocation id, which
   its history row records, so the run correlates with the `gateway.tool.invoke` audit rows. The
   step sees the caller's request with its own abort signal and without the outer call's request
   state, input responses, progress token or protocol envelope, so an approval always comes back as
   `approval_required` rather than an in-band elicitation for the outer call.
8. **Approvals block, then resume.** A step that needs approval stops the run as `blocked` with the
   approval id. The `approval_required` shape counts only when the owner really has that approval
   pending for the same connection, tool and argument digest, so an upstream result cannot fake a
   block. The caller resumes with `mcp_run_workflow {runId, approvalId}` from the same client; the
   run is claimed with a compare-and-set, continues from the blocked entry with the stored outputs,
   and the blocked step consumes its approval through the same single-use check. A resume is refused
   when the window ended (`resume_expired`, 24 hours) or the workflow changed or was deleted
   (`workflow_changed`); either ends the run.
9. **Sealed, bounded resume state.** A blocked run keeps its inputs and only the outputs some step
   references, at most 64 KiB, sealed with the data keyring (`sealData`, purpose
   `gateway.workflow_resume`, bound to the owner and the run id) as approvals seal arguments. The
   state is cleared when the run leaves `blocked`; a state over the cap fails the run
   (`resume_state_too_large`) instead of storing it.
10. **Timeouts, deadlines and retries.** Each step has a timeout (default 30 s, 100 ms to 120 s) and
    the run a deadline (default 120 s, at most 300 s); both abort the upstream request through the
    call's signal. Only a step whose catalogued tool risk is `read` is retried, only after a
    retryable failure (a timeout, an unknown outcome or a `retryable` error), at most its `retries`
    (0 to 2) with a short backoff. A failure code is read from the result text, which an upstream
    could shape, but the only choice it can sway with an effect, a retry, is also gated on the
    catalogued risk. Any other step is never repeated, and a write whose outcome is unknown stops
    the run as `failed` with `outcomeUnknown: true` and tells the caller to check its effect first.
11. **Redacted history.** A run row holds the workflow revision, client, status
    (`running|completed|blocked|failed`), error code, failed step and `outcomeUnknown`; a step row
    holds status (`completed|skipped|denied|failed|blocked|timeout`), error code, attempts, duration,
    tool fingerprint, argument digest, invocation id and approval id. Never argument or result
    values. `GET /workflows/{id}/runs` and `/runs/{runId}` read them.
12. **Retention.** A new run drops the owner's runs past the 30-day retention and beyond the newest
    500. With the flag on, the scheduled maintenance run adds one bounded step (4 statements, at most
    500 rows each, charged to the run budget): blocked runs past their resume window fail with
    `resume_expired` and lose their state, runs left `running` by a stopped runtime fail with
    `interrupted`, and runs past retention are deleted with their steps. Deleting a workflow deletes
    its runs.

## Rejected alternatives

- **A separate API vault or HTTP operation registry.** Not in this repository; catalogued upstream
  tools already carry schemas, risk, policy and credentials.
- **Running workflows over REST.** A management token cannot invoke tools by design; a REST runner
  would either need both scopes (breaking separation of duties) or bypass the invoke gate.
- **An expression language (JSONPath, JMESPath, JavaScript).** Unbounded cost and a code-evaluation
  surface; the fixed path and comparison forms cover the acceptance criteria.
- **Retrying any retryable failure.** Repeating a write can apply it twice; only reads are retried.
- **Storing step outputs for every run.** Outputs can carry personal data; they are kept only while a
  run is blocked, sealed, capped and limited to what later steps reference.

## Gaps

- A resumed parallel group re-runs only its blocked steps: those whose approval was granted consume
  it, and those still pending keep the run blocked, so a group with several approvals may need more
  than one resume.
- The resume state outlives its window in SQLite free pages and D1 Time Travel until overwritten,
  sealed under the keyring key that wrote it.
- Runs execute inside the `mcp_run_workflow` request; a runtime that stops mid-run leaves the run
  `running` until the scheduled purge marks it `interrupted`, and a write step in flight then has an
  unknown outcome the history cannot show.

Tests: [`gateway-workflows.test.ts`](../../packages/core/test/gateway/gateway-workflows.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).
