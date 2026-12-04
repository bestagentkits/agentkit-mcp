# Phase 0 evidence report

> **Stateful record.** This is a snapshot, not evergreen guidance. Scope: `dev` at commit
> `83bde5f`, observed 2026-12-03 (UTC). Re-run the checks below before relying on any result. The
> go/no-go decision belongs to the project owner; this report only gathers the evidence.

The criteria come from Phase 0 of the [v1.0 EPIC (#1)](https://github.com/bestagentkits/agentkit-mcp/issues/1),
which says no broad implementation or production side effects happen before the go/no-go review.

## Recommendation

**No-go for production side effects. Continue staging-only development.** Two of the three
must-pass gates (native host interoperability and safe self-hosted OAuth) have no evidence yet, and
the third (authoritative paid distribution) is blocked on external work. Nothing here argues
against the portable, stateless architecture in [ADR 0001](adr/0001-portable-stateless-gateway.md).

## Evidence gathered

### Test suite

`pnpm test` on this worktree at `83bde5f`:

| Package                 | Result                                                  |
| ----------------------- | ------------------------------------------------------- |
| `packages/core`         | 27 files passed, 1 skipped; 511 tests passed, 1 skipped |
| `apps/fixture-upstream` | 1 file, 2 tests passed                                  |
| `apps/worker`           | 2 files, 5 tests passed                                 |

The skipped file is the live fixture test, which needs the fixture URL and key
([`fixture-smoke.live.test.ts`](../packages/core/test/live/fixture-smoke.live.test.ts)); it was
not run for this report.

### Staging smoke

`pnpm smoke:staging` ([`scripts/smoke.mjs`](../scripts/smoke.mjs)), anonymous (no token):

| Check                          | Result                                                      |
| ------------------------------ | ----------------------------------------------------------- |
| `GET /healthz`                 | Pass: staging reports commit `83bde5f`                      |
| Protected resource metadata    | Pass: resource matches, staging authorization server listed |
| Invalid bearer token           | Pass: `401` with `resource_metadata` challenge              |
| SDK client, legacy negotiation | Pass: legacy era, 5 tools, anonymous principal              |
| SDK client, auto negotiation   | Pass: modern era, 5 tools, anonymous principal              |

Staging runs `AUTH_MODE=optional` with `MODULES=gateway`
([`wrangler.jsonc`](../apps/worker/wrangler.jsonc)), so these runs cover public capabilities only.

### Documents produced

- [Threat model](threat-model.md), including the data ownership map (assets table).
- [Auth contract and scope registry](auth-contract.md), version 0 (draft).
- [Host and client support matrix](support-matrix.md).
- ADRs for decisions already in code: [0002](adr/0002-upstream-auth-sealing.md),
  [0003](adr/0003-ssrf-safe-upstream-egress.md),
  [0004](adr/0004-meta-tool-exposure-and-governed-invocation.md),
  [0005](adr/0005-separation-of-duties.md), [0006](adr/0006-optional-modules-and-skills-isolation.md),
  all proposed and awaiting owner acceptance.

## Criteria status

| #   | Phase 0 criterion                                                                                                                                | Status            | Evidence and gap                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Validate the 2026-07-28 protocol and 2025-11-25 compatibility; advertise only implemented capabilities                                           | **Partial**       | SDK pinned at 2.4.0; both eras pass the staging smoke and the in-process tests; only enforced module scopes are advertised. No conformance suite run                                                                                                                                           |
| 2   | SDK and extension work on Workers and Node without a runtime fork                                                                                | **Partial**       | Workers proven. The core uses Web-standard APIs only, but there is no Node adapter; only a SQLite store exists ([`node-sqlite.ts`](../packages/core/src/store/node-sqlite.ts))                                                                                                                 |
| 3   | Native skill discovery, retrieval, consent, digest verification and progressive disclosure on at least two native-capable hosts                  | **Not met**       | Native `skills/list` and digest-bound `resources/read` work with the SDK client; no real host tested ([support matrix](support-matrix.md))                                                                                                                                                     |
| 4   | Legacy tool-only host tested; fallback tool contract specified                                                                                   | **Partial**       | Compatibility tools exist and pass the smoke on the legacy era with the SDK client. No real tool-only host tested; the contract lives only in the README and tool schemas                                                                                                                      |
| 5   | AgentKit OAuth SSO on official and verified self-hosted domains; distinct audiences; safe registration; delegated SkillX access; trust-model ADR | **Not met**       | Resource-server side is in place (exact audience, no passthrough; [auth contract](auth-contract.md)). The staging authorization server cannot yet issue staging-audience tokens, so no real sign-in has happened. Self-host registration, delegated access and the trust-model ADR are missing |
| 6   | Paid kit install and read with real test accounts, revocation, cross-account refusal                                                             | **Not met**       | Blocked on entitlement leases and a signed SkillX release; no paid content is served                                                                                                                                                                                                           |
| 7   | SkillX manifests, signatures, release status, selectors, file availability and entitlement APIs verified                                         | **Partial**       | Verifier, digest checks and contract vectors are tested in-process ([`skillx/`](../packages/core/src/skillx/), [`test/skillx/`](../packages/core/test/skillx/)). The production key still needs checking against a production-signed manifest; not wired into the Worker                       |
| 8   | Threat model, data ownership map, compatibility matrix, measured baseline, dependency ADRs                                                       | **Partial**       | Threat model, ownership map, matrix and ADRs now exist. No measured performance baseline. The reuse check of existing AgentKit MCP and SkillX logic through public contracts is not recorded                                                                                                   |
| 9   | Go/no-go review                                                                                                                                  | **Pending owner** | See the recommendation above                                                                                                                                                                                                                                                                   |

## What would move each gate

- **Native host interoperability:** run Claude Code and VS Code (current versions) against staging
  and record each support-matrix column; add one tool-only host.
- **Safe self-hosted OAuth:** staging audience at the authorization server, then `AUTH_MODE=required`
  on staging with authenticated end-to-end tests; self-host registration design and its ADR.
- **Authoritative paid distribution:** a signed public SkillX release to pin, then signed
  entitlement leases and a paid-path test with free, paid and two isolated accounts.
- **Before production side effects:** the open gaps in the [threat model](threat-model.md),
  in particular argument validation, result bounds and rate limits. (Since this snapshot, per-owner
  limits on `mcp_call_tool` and management changes, audit retention with a purge, and opt-in payload
  recording have landed; a 15-minute Worker cron now runs the purge and a scheduled catalog
  refresh; discovery is still unthrottled. See the [threat model](threat-model.md).)

## MCP Tasks contract evidence

> **Stateful record**, observed 2026-12-04 (UTC) against the SDK pinned in `pnpm-lock.yaml` and the
> published extension. Re-check both before changing the Tasks wire shapes. The decision this
> evidence supports is [ADR 0014](adr/0014-durable-jobs-and-mcp-tasks.md).

### Sources

| Source                                                                                                                             | What it fixes                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [SEP-2663: Tasks Extension](https://modelcontextprotocol.io/seps/2663-tasks-extension.md) (Final)                                  | Extension id, methods, statuses, error codes, the removal of `tasks/list` and `tasks/result`   |
| [Tasks extension overview](https://modelcontextprotocol.io/extensions/tasks/overview.md)                                           | Capability negotiation per request, server-directed task creation, polling and cancellation    |
| [`ext-tasks` schema 2026-07-28](https://raw.githubusercontent.com/modelcontextprotocol/ext-tasks/main/schema/2026-07-28/schema.ts) | `Task`, `CreateTaskResult`, `DetailedTask`, `tasks/get`, `tasks/update`, `tasks/cancel` shapes |
| [2025-11-25 tasks utility](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks.md)                      | The experimental vocabulary the pinned SDK still names, not wire-compatible with the extension |
| `@modelcontextprotocol/server`, `client`, `core` 2.4.0 tarballs, integrity matching `pnpm-lock.yaml`                               | What the SDK serves, strips and refuses (below)                                                |

### The extension as implemented

| Element                 | Spec (2026-07-28)                                                                                                          | Gateway                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Negotiation             | Client declares `extensions["io.modelcontextprotocol/tasks"]` in the request's client capabilities; server advertises it   | Read from the request envelope; advertised through `server/discover` capabilities when enabled  |
| Task creation           | Only `tools/call`; the server alone decides; never to a client that did not declare the extension                          | `mcp_refresh_catalog` only; non-declaring clients get the synchronous result                    |
| `CreateTaskResult`      | `Result & Task & {resultType: "task"}`                                                                                     | Same, plus the SDK's `content: []` (see gaps)                                                   |
| `Task`                  | `taskId`, `status`, `statusMessage?`, `createdAt`, `lastUpdatedAt` (ISO 8601), `ttlMs` (number or null), `pollIntervalMs?` | Same; `pollIntervalMs` only while `working` or `input_required`                                 |
| `tasks/get`             | `{taskId}`, answers `DetailedTask`: `result` when completed, `error` when failed, `inputRequests` when input_required      | Same; a completed result is the tool result with `resultType: "complete"`                       |
| `tasks/update`          | `{taskId, inputResponses}`, empty acknowledgement; responses for keys not outstanding are ignored                          | Acknowledges; no job kind has outstanding input requests                                        |
| `tasks/cancel`          | `{taskId}`, empty acknowledgement; cooperative                                                                             | Same                                                                                            |
| Unknown or expired task | `-32602` `Failed to retrieve task: Task not found` (or `Task has expired`)                                                 | Same wording per method (`retrieve`, `update`, `cancel`); a foreign handle answers as not found |
| Undeclared client       | `-32021` (missing required client capability) on `tasks/*`                                                                 | Same, with `data.requiredCapabilities.extensions`                                               |
| `failed`                | Only for JSON-RPC errors; tool errors are `completed` with `isError`                                                       | Same; gateway faults are `-32603` with `data.reason`                                            |

### What the pinned SDK does

- Every task schema it exports (`TaskSchema` with `ttl` and `pollInterval`, `tasks/get`,
  `tasks/result`, `tasks/list`, `tasks/cancel`, `notifications/tasks/status`, the `task` request
  parameter, the `tasks` capability) is marked deprecated 2025-11-25 vocabulary with no SDK runtime.
  On the 2026 era it strips the `tasks` capability and the tool `execution` field from outbound
  results.
- `isExtensionReusedRequestMethod` ("The names SEP-2663 re-defines for the Tasks extension on the
  era that removed them from core") admits `tasks/get` and `tasks/cancel` on the 2026 era when they
  are registered with an explicit params schema; `tasks/update` is an ordinary custom method.
- `stampResultType` passes a `resultType` other than `complete` through on `tools/call`,
  `prompts/get` and `resources/read`.
- The client's result decoding refuses `resultType: "task"` with `SdkErrorCode.UnsupportedResultType`.

### Gaps and how they are handled

| Gap                                                                                                | Handling                                                                                             |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| No server Tasks runtime in the SDK                                                                 | The three methods are registered by hand on the low-level server, following the 2026-07-28 schema    |
| `normalizeContentlessToolResult` adds `content: []` to a `CreateTaskResult` (it has no `task` key) | Left as is: the result type allows extra fields; covered by a test of the task result shape          |
| The SDK client refuses `resultType: "task"`                                                        | Federated upstream tasks are not supported; upstream calls stay synchronous                          |
| `notifications/tasks` needs `subscriptions/listen` and listener state                              | Not served; the gateway is stateless and clients poll                                                |
| The 2025-11-25 experimental methods                                                                | Not served: no 2025 request carries the per-request capabilities, so `tasks/*` answer `-32021` there |
