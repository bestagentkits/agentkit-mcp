# ADR 0064: A tool call that takes long goes on in the background

Status: accepted for [#288](https://github.com/bestagentkits/agentkit-mcp/issues/288) on 2026-12-23
by the owner-directed run that implemented it. It extends the durable jobs of
[ADR 0014](0014-durable-jobs-and-mcp-tasks.md) and gives the approved call of
[ADR 0053](0053-gateway-runs-the-approved-call.md) the same time.

## Context

An upstream call had 30 seconds and lived as long as the agent's request. An import, a render or a deep
search takes minutes: the agent got a timeout, the upstream often finished the work anyway, and nobody
ever saw the result. Many clients also give up on a request after a minute, and a laptop that closes ends
the request at once.

## Decision

1. **The call outlives the request.** A call expected to take long is stored as a durable job, sealed, and
   runs outside the request for up to 12 minutes. The request waits for it up to 20 seconds and passes its
   progress on. When the call ends in that time the agent gets the plain answer and notices nothing.
   Otherwise it gets `{status: "running", callId}` and collects the answer with `mcp_get_call_result`, from
   any later connection of the same client, for 24 hours. A client that declares MCP Tasks gets a task
   ([`background-calls.ts`](../../packages/core/src/modules/gateway/background-calls.ts)).
2. **The gateway decides when.** A tool goes to the background when one of its calls in the last 30 days
   took 15 seconds or ran out of time, and when nobody has seen it answer yet, so its first call is not lost
   either. An agent that knows better says `background: true`; it then waits 2 seconds only. Every other call
   stays in its request, with nothing stored.
3. **Nothing is decided by going there.** All checks run before the call is handed over and all of them run
   again where it is sent: the policy, the approval, the tool's definition, the connection, the owner's
   stop. The job acts for the client that asked, with `mcp:invoke` only. An organization's client is checked
   live with its own token, so its calls stay in the request; so do calls of a shared collection, of an
   upstream's view, and those made by a workflow, a batch or code.
4. **Where it runs.** On Workers each call has a Durable Object of its own and runs in the object's alarm:
   15 minutes of wall time, delivered again when the platform stops it, reachable by the call's id for
   progress and for a cancellation, and nothing to provision
   ([`durable-calls.ts`](../../apps/worker/src/durable-calls.ts)). The object stores the id and nothing else.
   A deploy waits up to 15 minutes for the calls in progress (`code_update_strategy`). On Node the call runs
   in the process.
5. **A write is never sent twice.** An interrupted write ends as `outcome_unknown`, for the agent and in the
   audit log. An interrupted read is made once more. A call that could not start within 15 minutes is not
   sent. When storing or starting a call fails, the gateway runs it in the request only once it is sure
   that the stored call cannot start any more. On Workers the object's alarm settles an interrupted call; on
   Node the process does, two minutes after it started and in every scheduled run. Cancelling an interrupted
   write, or stopping every agent, records its unknown outcome too.
6. **Coming back.** An agent that left before it had the `callId` makes its call again: under the same
   `idempotencyKey` it is given the call that still runs. Without a key it is another call: a write may be
   meant twice, and a read may look for what changed since. An upstream that ends its event stream early is
   asked for the rest, up to 12 times for a call in the background.
7. **Stopping.** `mcp_get_call_result` with `cancel` aborts the request to the upstream. Closing the
   agent's own request no longer does. The owner's stop ([ADR 0061](0061-stop-every-agent.md)) ends
   background calls with everything else.
8. **Bounds.** 20 calls of an owner run in the background at once, counted apart from other jobs and
   without those whose runtime stopped; one more runs in its request as before, and so does a call that
   cannot be stored or started. An answer over 1 MB reaches the agent that still waits
   for it; it is not kept, and an agent that comes back later is told that the call ran.
9. **On, with a kill switch.** `GATEWAY_BACKGROUND_CALLS_ENABLED=false` returns to the old behaviour, and so
   does a Worker without the `BACKGROUND_CALLS` binding.

## Rejected alternatives

- **`waitUntil`.** It ends about 30 seconds after the request.
- **Queues.** A queue must be provisioned per environment and cannot tell one running call to stop.
- **Workflows.** Their steps are retried and stored by design; a tool call must be sent once and its
  arguments must not lie in another store.
- **Raising the limit of the request.** The client's own timeout and its connection stay in the way.
- **Tasks of an upstream.** The gateway keeps the upstream's connection open instead of taking a task
  from it: the pinned SDK client refuses them, and an upstream that offers Tasks must also answer
  without them.

## Limits

- A call that needs more than 12 minutes ends with an unknown outcome.
- A tool that was always quick runs in the request, so its first slow call still ends after 30 seconds. Its
  next calls go to the background; `background: true` avoids that first loss.
- On Node a restart interrupts the calls in progress; the shutdown waits a few seconds only.
- A deploy's wait is best effort. A call it cuts off is treated like any interrupted one.
- An upstream's progress messages are relayed while the agent waits but not stored; a later look shows the
  numbers only.
- REST operations keep their own, shorter deadlines.

## Consequences

- One more meta-tool when the feature is on, and one more column: `catalog_tools.slow_at` (migration
  `0074_background_calls`, which also adds `call_keys.invocation_id`: the call a key was sent for). An older
  build ignores them.
- The first call of every tool writes a job row, sealed, purged a day after it expired.
- Cloudflare does not roll a Worker back across the migration that creates an object class. To go back
  further, turn the switch off or deploy the older code with the class kept
  ([release and deploy](../release-and-deploy.md)).
