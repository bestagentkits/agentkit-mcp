# ADR 0062: What agents did, run by run

Status: accepted for [#294](https://github.com/bestagentkits/agentkit-mcp/issues/294) on 2026-12-23
by the owner-directed run that implemented it. The stop of the same issue is
[ADR 0061](0061-stop-every-agent.md).

## Context

Agents work for hours without asking, which is the intended default
([ADR 0050](0050-automatic-permission-preset.md)). The person then needs to see in one place what was
done. The audit log, the inbox and the webhooks hold the facts, one call at a time and by id.

## Decision

1. **A run is worked out, not recorded.** MCP has no message that says a piece of work begins or ends, and
   an app that must report it would forget. A run is the calls of one app with no pause longer than 30
   minutes, computed on read from the audit log
   ([`run-summary.ts`](../../packages/core/src/observability/run-summary.ts)). It needs no table, no
   scheduled work and no change in any client. How a saved workflow ended is in the log too, so it is
   listed in the run where it ended, even when it began the day before. One that is at work, waits, or lost
   its process has no such record and is listed from its own row, where it was last taken up. A Swarm run, which has a real beginning
   and end, is a run of its own, and its last activity is that of its work, not of a look at it.
2. **What it says.** One plain sentence per run, how many calls succeeded, failed, were refused or may or
   may not have been done, which tools changed something, the workflows and the simulated cost of Swarm. A
   workflow, function or code run that was refused or failed is a problem of its own, even when it called no
   tool.
   Above the runs stands what waits for the person now: approvals, sign-ins, and Swarm requests and limits,
   each with its page. A Swarm run with several issues counts as working while any of its agents works, so
   both the need and the sentence of the run name the ones that wait, by number (`#12`, `task 2`, the
   closing review), never by title. The `state` of the run in the summary says that it waits too, while
   `swarm_status` keeps `active`. A run that is being ended waits for nobody. A piece without enough money counts as waiting only when no other work of
   the run goes on or sleeps until a set time, because that work may still leave enough.
3. **Changed, or may have.** The audit record of a call now names its `effect`: `read`, `write`,
   `destructive` or `unknown`, from the tool's stored risk and what its server declares. A server that
   declares nothing leaves `unknown`, and the summary then says that the call may have changed something. The
   effect describes a call; the permission rules never read it. The summary says that nothing was changed
   only when every call was a read or was refused, and no workflow is at work or lost its process; otherwise
   it says that no change was confirmed. A read without an answer is a plain failure, since repeating it is safe.
4. **Same boundary as every diagnostic.** It needs `observability:read` and covers only the token subject's
   own records. Swarm runs follow Swarm's own rule: all of them for the person on the console, those of its
   own client and session for an app with `swarm:read`, none otherwise, and the answer says which. It never
   carries arguments, results, the goal of a Swarm run or a client id that is not a readable name.
5. **Where.** `observability_get_run_summary` for a chat, `GET /api/v1/observability/runs`, and "What your
   agents did" on the console's Overview, readable on a phone.
6. **A notice only at an end or a standstill.** Two webhook events ([ADR 0015](0015-mcp-events-webhook-gateway.md)):
   `run.finished` (`kind`, `runId`, `workflowId`, `status`, `errorCode`) when a saved workflow or Swarm run
   ended, and `run.stuck` (`kind`, `runId`, `workflowId`, `reason`) when one waits for an approval or reached
   its limit. In a Swarm run with several issues, `run.stuck` is sent once for each one that begins to wait,
   with its number in `task`, and not again when the whole run stops for it, is paused and resumed, or other
   work goes on for a while: the run remembers whom it told about until that one stops waiting. Each
   commits in the same batch as the change it reports and is sent once per change.

## Limits

- An app's own work has no end the gateway could see, so it causes no notice. Its approvals and lost
  sign-ins already do.
- A workflow run whose process died is marked `interrupted` by the scheduled pass, and one whose approval
  came too late `resume_expired`. The summary shows both, the second as an entry of its own when the app was
  not at work; no notice is sent, because that cleanup has no room
  for further queries on Workers Free. The notices of Swarm runs do come from the scheduled pass, within its
  declared cost.
- A Swarm run that waits for the person's approval before it starts is no run yet: the console and the chat
  show the request, and no notice is sent.
- A service client is a tenant of its own ([ADR 0011](0011-service-principals-and-machine-identity.md)). Only
  the person who owns it sees its runs, on the console ([ADR 0068](0068-a-person-sees-their-service-clients-work.md)).
- A window reads at most the newest 20,000 records, and a run that began before the window is counted from
  the window's start. The answer says when something was left out.
- One answer reads about ten D1 rows for each audit record in the window: about 60,000 for a day of 5,760
  calls and 200,000 at the limit, measured on local D1. The console therefore reads it when the page opens
  and on **Refresh**, and does not poll.

## Rejected alternatives

- **Start and end calls for agents.** Every client would have to learn them, and a run that crashed would
  never end.
- **A table of runs written with each call.** It adds a write to every call to save a read that happens a few
  times a day.
- **A notice after each quiet period.** It needs a scheduled query per owner, and a pause is not an end.
