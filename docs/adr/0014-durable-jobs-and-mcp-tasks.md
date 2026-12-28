# ADR 0014: Durable jobs and the MCP Tasks extension

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

Some gateway operations outlive a comfortable request: a catalog refresh reads every page of an
upstream's tools, resources and prompts and may renew an OAuth grant first. Callers need a handle
they can poll, a way to cancel, and an answer that survives the runtime stopping. The gateway is
stateless per request ([ADR 0001](0001-portable-stateless-gateway.md)): no Durable Objects and no
session state, and every durable fact lives in D1 (Workers) or SQLite (Node).

MCP standardizes this as the Tasks extension (`io.modelcontextprotocol/tasks`, SEP-2663,
protocol revision 2026-07-28). The pinned SDK (`@modelcontextprotocol/*` 2.4.0) ships no Tasks
runtime: it keeps only the deprecated 2025-11-25 task vocabulary, strips the 2025 `tasks`
capability on the 2026 era, and its client refuses `resultType: "task"`. It does let a server
register `tasks/get` and `tasks/cancel` on the 2026 era with an explicit schema, pass a
non-`complete` `resultType` through on `tools/call`, and read the per-request client capabilities.
The contract evidence is recorded in the [Phase 0 evidence report](../phase-0-evidence.md#mcp-tasks-contract-evidence).

## Decision

1. **One durable job store, two front doors.** A `jobs` table (migration `0010_durable_jobs`) holds
   every job with its principal binding, status, result or error, attempts, lease, poll hint and
   expiry ([`job-store.ts`](../../packages/core/src/tasks/job-store.ts)). The MCP Tasks extension
   and the management API (`/api/v1/jobs`) are two views of the same rows; a job's id is its
   `taskId`. The row is written before the request answers, so the extension's "durably created
   before responding" holds on both runtimes. D1 is durable on Workers, so the extension may be
   advertised there too; a runtime without a database has no gateway module and advertises nothing.
2. **Statuses follow the extension**: `working`, `input_required`, `completed`, `failed`,
   `cancelled`, plus expiry. `failed` is only for gateway faults, as a JSON-RPC error `-32603`
   with `data.reason` (`expired`, `timeout`, `outcome_unknown`, `attempts_exhausted`, `internal`).
   An upstream failure is the tool's own answer, so the job is `completed` with `isError: true`,
   as the extension specifies for tool errors. No job kind asks for input yet, so
   `input_required` is never produced and `tasks/update` only acknowledges.
3. **Handles are opaque and bound.** A job id is 32 random bytes (base64url). Over MCP a job is the
   caller's only when owner, client and grant all match the token, the token still holds the scope
   the creating tool needed, and the resource the job acted on still exists
   (`JobKind.visible`); anything else, including an unknown id, answers `-32602 Task not found`,
   so a handle never confirms another principal's task. Losing the scope, revoking the grant
   (a new grant is a different binding) or deleting the connection makes the result unreadable.
   The management API, under `mcp:manage`, sees every job of the token subject, as it does every
   other owner resource.
4. **Idempotent creation and quotas in one statement.** An optional idempotency key (1 to 128
   visible ASCII characters) is unique per owner, client and grant; a replay with the same request
   returns the first job, a different request under the same key is refused
   (`idempotency_conflict`). The insert carries the per-owner limit of 5 active jobs in its
   `WHERE`, so concurrent creations cannot exceed it.
5. **Crash-safe leases, never a blind retry.** An attempt claims the job under a fenced two-minute
   lease and counts the attempt before running; settlement is fenced by the lease id. A stopped
   runtime leaves the lease to run out; the next `tasks/get` or `GET /jobs/{id}` poll, or the
   scheduled run, resumes the job. A kind declares whether it is idempotent: an idempotent kind is
   re-run up to its attempt limit, and a kind that is not is settled `failed` with
   `outcome_unknown` instead of running again after an interrupted attempt. Each attempt has a
   deadline within half the lease. Catalog refresh is idempotent (it replaces the catalog as a
   whole), with three attempts and a one-minute deadline, and re-checks on every attempt that the
   connection still exists and is enabled.
6. **Cooperative cancellation that widens nothing.** Cancelling needs the same binding as a read
   and changes only the job: a job no runtime holds is cancelled at once, a running attempt is
   aborted when it runs in this runtime, and otherwise the request is recorded and honoured when
   the attempt stops. If that runtime stops first, the next status poll after its lease runs out
   (or the scheduled run) settles the job as cancelled without resuming it. Work that already finished is reported as finished.
7. **TTL, retention and polling.** A job and its result are kept one hour (`ttlMs`), then read as
   expired; rows are purged a day later. Each statement of the upkeep batch touches at most 200
   rows, so on `free` the 15-minute cron purges at most about 19,200 job rows a day; a larger
   backlog only costs storage, since expired rows already read as expired. On a `paid` (or Node's
   unbounded) run budget the purge deletes up to 2,000 rows a run (about 192,000 a day on the same
   cron) in the same single statement, so the budget charge is unchanged. The poll hint is two
   seconds while a job runs. The scheduled run expires, settles and purges in one batch and resumes at most one abandoned job,
   whatever `SCHEDULED_REFRESH_LIMIT` says, both through the run budget it shares with the purge,
   the idle service tenant purge and the catalog refresh (`run-budget.ts`; `SCHEDULED_RUN_BUDGET`
   `free`, the default, allows 45 D1 queries and 50 fetches, each batched statement counted). The
   job steps come last and run only while their worst case still fits: the batch costs 3 queries,
   a resumed job 21 queries and 24 fetches (the recoverable-job query, claim, connection read and
   settlement on top of a scheduled connection's worst case). On `free` a run that refreshed a
   catalog leaves recovery for a later run, and one that deleted an idle tenant leaves the batch
   too. So on `free`, an instance busy enough that some catalog is due on every run never resumes
   a job from the cron: only a status poll resumes it, and a job nobody polls expires at its TTL.
   That is an accepted Workers Free limitation; the remedy is `SCHEDULED_RUN_BUDGET=paid` (Workers
   Paid), whose 900 queries and 900 fetches leave room for both job steps in every run while
   `SCHEDULED_REFRESH_LIMIT` stays at 36 or below. Fetches bind first: idle tenant work (12),
   36 connections (36 × 24) and a resumed job (24) make 900 fetches, against 11 + 17 + 36 × 17 +
   3 + 21 = 664 queries; a 37th connection would leave the resumed job no fetches. With MCP
   Events on ([ADR 0015](0015-mcp-events-webhook-gateway.md)), whose retention and delivery steps
   run after the job steps, a connection and a resumed job each cost 2 more queries for the event
   they may record, and 35 is the largest limit that also leaves 5 webhook deliveries their fetches.
   A job resumed
   by the cron runs bounded by the scheduled refresh's request,
   redirect and byte limits; when they stop it, the job is paused, not failed: its lease ends at
   once and the attempt counts, so the next poll resumes it without those scheduled caps. A
   poll-started attempt is not unbounded, though: on Workers it runs in the poll request's
   `waitUntil` and shares that invocation's subrequest limit (50 on Workers Free, the poll's own
   requests included), so an upstream that needs more than remains is refused by the platform and
   the attempt ends with that failure instead of pausing; the Node runtime has no such limit. The
   cron never takes a job's last attempt (it skips a job whose attempts already reach its limit
   less one), so a pause can never stop a job; that attempt is left to a poll.
8. **Opt-in advertisement.** `MCP_TASKS_ENABLED` (default off; staging turns it on) gates the extension capability, the
   `tasks/*` handlers and the `mcp_refresh_catalog` tool. A client that declares the extension on
   the request gets a task; any other client, including every 2025-era client, gets the same
   refresh synchronously. The job store and `/api/v1/jobs` run whenever the gateway does. The
   extension is attached through the extension registry
   ([ADR 0016](0016-extension-registry-and-protocol-era-bridge.md)), on the 2026 era only.
9. **Refreshes from MCP have their own rate limit.** `mcp_refresh_catalog` spends a per-owner
   `catalog_refresh` bucket (10 a minute, 300 a UTC day) before it answers in either mode, and the
   first refusal per window is audited. It never spends `api_mutation`: an agent token holds
   `mcp:discover`, and a looping agent could otherwise exhaust the daily change budget and keep a
   person from disabling the connection or adding a `deny` policy, which the management API's
   separation of duties exists to prevent. The REST refresh and job routes stay on `api_mutation`
   only and do not also spend `catalog_refresh`, so agent traffic can never refuse a management
   token; they need `mcp:manage` without `mcp:invoke`, and `api_mutation` already bounds them.
10. **One upstream is not refreshed in a loop.** The rate limit alone would let an agent spend
    all 10 refreshes a minute on one connection, about 70 upstream requests a minute to the same
    server. So in task mode a call for a connection whose refresh task (same caller, same scope) is
    still pending or running, and not being cancelled, returns that task instead of creating
    another; the kind is idempotent, so the running refresh answers both. And within 30 seconds (`REFRESH_COOLDOWN_MS`) of the
    connection's last successful refresh, a synchronous call, or the first attempt of a new task,
    answers `refreshedRecently: true` with the current connection, `catalog: null` and a
    `retryAfter`, without contacting the upstream; the catalog is current. A resumed attempt, the
    scheduled refresh and the management API's refresh and jobs (operator actions, bounded by
    `api_mutation`) are not held by the cooldown. Nor is a connection that changed after its last
    refresh (a new credential, a recorded failure, any status other than `connected`): its catalog
    may no longer be current, so the refresh reads the upstream.

## Swarm runs

The owner chose negotiated Tasks for `swarm_start` in [#249](https://github.com/bestagentkits/agentkit-mcp/issues/249).
With Tasks enabled, the 2026 client must declare the extension on this call and hold both
`swarm:run` and `swarm:read`. The gateway returns the run's own job as a task. Its initial
`statusMessage` includes the run ID and the immediate start message so the person can see
the cost and how to stop work before the first poll. A retry with the same key reuses that job.

Approval requests still return immediately because there is no job to poll. Clients without
negotiation or read access, and runs without a visible job, receive the ordinary receipt.
`tasks/get` reads stored progress. A Swarm status read or the scheduled pass moves the job
forward. `tasks/cancel` also checks the run scope. REST clients keep the same receipt.

## Not supported

- **The 2025-11-25 experimental tasks** (`tasks/list`, `tasks/result`, the `task` request
  parameter, the `tasks` capability): the SDK keeps them only as deprecated vocabulary, the 2026
  extension is not wire-compatible with them, and SEP-2663 removed them.
- **Federated upstream tasks**: the SDK client refuses `resultType: "task"`, so the gateway cannot
  hold an upstream task handle cleanly. A long upstream call runs as a job of the gateway instead
  ([ADR 0064](0064-long-calls-go-on-in-the-background.md)).
- **`notifications/tasks`** over `subscriptions/listen`: the gateway keeps no listener state; clients
  poll.
- **Input requests** (`input_required` with `inputRequests`): no job kind asks for input until the
  shared approval service can carry a continuation.

## Consequences

- One more table, and two more D1 calls per scheduled run: the maintenance batch and the query
  for an abandoned job.
- The SDK adds `content: []` to a `CreateTaskResult` on `tools/call` (its contentless-result
  normalization); the extension's result type allows extra fields, so declaring clients are not
  affected. Should the SDK gain a Tasks runtime, the handlers in
  [`mcp-tasks.ts`](../../packages/core/src/tasks/mcp-tasks.ts) are the single place to switch.
- On Workers an attempt runs in `waitUntil`, under the subrequest limit of the request that
  started it; one that outlives it is resumed by a poll or the cron after its lease. On Node a REST-started attempt is not tracked by the graceful shutdown, and the
  same recovery covers it.
- A new job kind must state whether it is idempotent, re-validate its target on every attempt, and
  define its visibility rule, or its results could outlive their source.
