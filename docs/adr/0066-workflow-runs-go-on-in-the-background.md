# ADR 0066: A workflow run goes on in the background, from step to step

Status: accepted for [#289](https://github.com/bestagentkits/agentkit-mcp/issues/289) on 2026-12-24
by the owner-directed run that implemented it. It gives the saved workflows of
[ADR 0030](0030-gateway-workflows.md) the background of
[ADR 0064](0064-long-calls-go-on-in-the-background.md), and replaces their limits of 120 and 300 seconds
there.

## Context

A run lived inside one MCP request: 30 seconds a step, five minutes at most in all, and nothing left once
the client disconnected or the runtime stopped. On Workers Free it also shared the 50 database queries of
one invocation, enough for three steps. Work that takes a while is what a workflow is for.

## Decision

1. **A run outlives its request.** `mcp_run_workflow` stores the run and hands it to the background as a
   durable job. The request waits up to 20 seconds and passes the progress on; a run that ends in that time
   answers as before. Otherwise the agent gets `{status: "running", callId, runId}` and collects the answer
   with `mcp_get_call_result`. Resuming a run after an approval works the same way. There is nothing to turn
   on or to choose.
2. **It works in attempts.** Between two entries (a step, or a parallel group) the run stores where it
   stands, in the same transaction as the records of the steps: the next entry, and sealed, the inputs, the
   outputs and the approvals it waits for. An attempt gives the run back when the next entry might not fit in
   what its runtime has left, which is 13 minutes, and on Workers the database queries of the plan. The next
   attempt goes on from there at once, after a second when it could not begin.
3. **More time.** A step has 5 minutes and may ask for 10; a run has 30 minutes and may ask for 60. In a
   request (see 7) the earlier limits hold, whatever the workflow asks for.
4. **Nothing that changes something is sent twice.** One attempt at a time holds a run. The holder is the
   run's latest job with the number of its attempt, which only goes up, and every record of a step, every
   checkpoint and the ending name it, so an attempt that lost the run can store nothing, and stops. It takes
   the run only from exactly where it read it to be. When a runtime stops in the middle of an entry, the
   next attempt repeats it only if every step of it that has not ended reads, or was never sent because its
   approval is still open or denied. Otherwise the run ends as `interrupted` with `outcomeUnknown`, naming
   the step to check.
5. **Whose authority.** The job names the client that asked and carries no token. The run may call tools and
   nothing else, and only until its deadline. Before each entry the grant of an organization's client is
   checked live, which is why its runs may go to the background although its single calls may not. Every step
   passes the policy, the approval, the owner's stop and the connection's state as they are at that moment.
6. **A repeat finds the run.** With an `idempotencyKey`, the same workflow, revision and inputs give the
   same run for 24 hours, running or ended, also after the person signed in again; other inputs are refused.
   An organization's sign-in finds only its own runs, and only it can resume one that waited for an approval.
   Nor can it resume a run of the person's own.
   A run cancelled before it started frees its key. A key that could protect nothing is refused before
   anything runs. The key is looked up before any check of a new run, so a repeat finds its
   run also when a new one could not start. The run's latest job has its answer: a resume whose reply got
   lost can be repeated, and gives the same answer.
7. **When there is no background** (turned off, 20 calls and runs of the owner in it already, or inputs too
   large to store) the run stays in its request, as before.
8. **Stopping.** `mcp_get_call_result` with `cancel`, and the owner's stop, end a run also between two
   attempts: it is recorded, reported to webhooks, and its open approval requests are withdrawn. A run
   whose job fails for good ends the same way, as `internal_error`.

## Rejected alternatives

- **One long attempt.** It ends with its runtime, and a write in it could never be told from the reads.
- **One job per step.** The same checks and records, with a queue in between that has to be made safe too.
- **Cloudflare Workflows.** It stores arguments and results outside the owner's sealed data, repeats steps
  by design, and does not exist on Node.

## Limits

- The stored state holds up to 512 KiB. Outputs no later step reads are left out first and named in
  `omittedOutputs`. When what later steps need is too large, the run goes on as long as its attempt lasts,
  and then ends with `resume_state_too_large`.
- On Workers Free every step gets an attempt of its own: a step of an organization's client may take half of
  an invocation's database queries.
- A step that needs more than 10 minutes does not fit. Neither does a group that needs more database
  queries than an invocation of the plan has; a group is never split.
- A revoked token of a person does not end their run: the gateway holds no state to ask. The run ends with
  its deadline at the latest, and at once when it is cancelled or every agent is stopped.
- A service client's agent access, too, is the one it had when the run started, until the run's deadline.
- Whether a step may be repeated goes by what the tool is said to be then, as for every other call. A tool
  that was declared to only read since the step was sent is repeated.
- An interrupted write of an entry that was about to start counts as sent: the gateway cannot tell.
- Functions and Code Mode have an attempt and a time limit of their own
  ([ADR 0067](0067-code-and-functions-go-on-in-the-background.md)).

## Consequences

- Migration `0076_background_runs` adds five columns to `gateway_workflow_runs`. An older build ignores
  them; a run in progress then is ended by its scheduled purge.
- `mcp_get_call_result` is listed for an organization's client too when workflows are on.
