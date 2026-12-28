# ADR 0067: Code and functions go on in the background, in one attempt

Status: accepted for [#289](https://github.com/bestagentkits/agentkit-mcp/issues/289) on 2026-12-24
by the owner-directed run that implemented it. It gives Code Mode ([ADR 0042](0042-api-vault-code-mode.md))
and reusable functions ([ADR 0043](0043-api-vault-functions.md)) the background of
[ADR 0064](0064-long-calls-go-on-in-the-background.md), as
[ADR 0066](0066-workflow-runs-go-on-in-the-background.md) did for workflows, and raises their time limits of
30 and 120 seconds there.

## Context

`mcp_run_code` had 30 seconds and a function 120, both within one MCP request. Code that waits for a slow
tool, or works through a list, did not fit, and a client that disconnected lost the answer of what had
already run.

## Decision

1. **The time asked for decides.** A run that asks for more than 30 seconds, with `timeoutMs` or in the
   function's own definition, goes to the background, for up to 10 minutes. The request waits up to 20
   seconds for it. Past that the agent gets `{status: "running", callId}` and collects the answer with
   `mcp_get_call_result`. Anything shorter runs in its request, as before. There is no other switch.
2. **One attempt.** What code did lives in its interpreter, which cannot be stored, so a run that is cut off
   is never made again. It ends as `outcome_unknown`, and one that was cancelled as `cancelled`. Both answers
   name the calls the run had made, whether each could change something and how it ended, read from their audit
   records. The calls that were on their way at that moment, up to 4 of code and one of a function, may have
   no record; the answer says how many. An MCP task tells the same.
3. **The same calls.** Every call of the code passes the same checks as in a request, at that moment. The
   job names the client that asked and carries no token; the source and the input are sealed. A call that
   needs a person still ends the run, and a function called again with its continuation goes on after the
   calls it had made.
4. **The version called is the version run**, even when a newer one is saved before the run starts. One that
   was withdrawn meanwhile does not run.
5. **A repeat finds the run.** With an `idempotencyKey` the same code, or the same function and input, gives
   the same run for 24 hours, also after the person signed in again with the same client; the `callId` works only for the sign-in
   that started the run. A run whose code never started, or that was cancelled before it made a call, frees its key,
   so a repeat starts it. A key
   always goes to the background; where there is none, the tools do not offer one.
6. **No half runs.** When the background has no room, a run that needs it is refused before it starts. In
   its request it would be cut off after some of its writes.
7. **Its own sandboxes.** Long runs have a share of their own next to the owner's share for requests, and in
   a Node process they leave one thread to requests. A long run that finds no free sandbox waits for one:
   up to 15 minutes in a process, 2 on Workers, where runs seldom meet. The owner whose run waited longest
   goes first.

## Rejected alternatives

- **Storing each call's answer and replaying the code after an interruption.** The continuation of a
  function does this when a person has to approve a call, where the run stopped at a known point. After a
  crash the call in flight is unknown, so any run that writes would have to stop anyway, and every call
  would cost a stored answer. Work that has to survive a restart is what a workflow is for.
- **Everything in the background.** Most code ends in seconds, and a job costs it a place and queries.

## Limits

- On Workers Free code stays in its request, with the limits it had: the upkeep of a long job takes more of
  an invocation's 50 database queries than it leaves to the code. A function there has 120 seconds, whatever
  it declares.
- An organization's client keeps its code in the request, like its single calls: its grant is checked live
  when a request comes in.
- The number of calls, the computation and the memory a run may use stay as they were.
- A revoked token of a person does not end their run: it ends within 10 minutes of its start, and at once when
  it is cancelled or every agent is stopped.
- On Workers a run that finds the sandboxes of its isolate taken for 2 minutes ends as `runtime_busy`;
  nothing of it ran.

## Consequences

- No migration: `code_run` is a new kind of job. An older build does not run it, and ends it as failed.
- `mcp_get_call_result` serves these runs like every other call.
