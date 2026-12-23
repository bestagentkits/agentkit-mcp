# ADR 0058: A run is checked before it starts, and everything missing is one link

Status: accepted for [#291](https://github.com/bestagentkits/agentkit-mcp/issues/291) on 2026-12-23
by the owner-directed run that implemented it.

## Context

A long run found its problems one at a time and in the middle: an ended sign-in at one step, a missing
key at the next, a changed tool an hour later. Each stopped it until a person came back, with one link
for each problem.

## Decision

1. **`mcp_diagnose` answers "can this run start?".** Without `server` it takes the `tools` the run will
   call, a saved `workflow`, or neither, which checks every enabled server. It answers `ready`, what is
   `missing`, `warnings` that do not stop the run, and one `setupUrl`. With `server` it answers that
   server's health as before. A new tool would have cost every agent room in its tool list for the same
   question.
2. **It asks the same questions a call asks.** The server is there and enabled, its sign-in or key works,
   its device is online, the tool exists, is approved as it is now, is allowed by the policy and does not
   wait for a person, and calls are left for today
   ([`run-setup.ts`](../../packages/core/src/modules/gateway/run-setup.ts)). A problem of a workflow step
   that runs only on a condition is a warning. The check reserves nothing: something can still change
   after it.
3. **A sign-in that ends within 10 minutes is renewed.** At most 5 in one check, each counted as one call
   of the owner's budget, and only for a caller that may call tools, whose next call would renew it anyway.
   One that cannot be renewed and ends within 24 hours is a warning.
4. **A saved workflow is checked before its first step.** A run that would stop is refused with
   `setup_required`, the same report and the same link, so no step has run and nothing is half done. A
   resumed run is not checked again: its earlier steps already ran, and its next call answers for itself.
   A Swarm run uses none of the owner's connected servers, and its own preview already checks its limits.
5. **One link, and nothing is stored for it.** `/console/setup/{server}/{server}` names only the servers.
   The page reads what is missing now (`GET /api/v1/setup`, `mcp:manage`), so an old link is never wrong,
   cannot expire and says nothing to anyone but the signed-in owner. Each problem has its action in
   place: sign in, type a key, turn the server on, or open the page that holds the setting. The page checks
   again when the person comes back to it, and says when to return to the agent.
6. **The link is for people who can use it.** It is given when the console is served and the caller acts
   for a person. A service or enterprise caller gets the same list without it. Servers of a shared
   collection are not the caller's to set up; they are reported as `not_checked`.

## Rejected alternatives

- **A stored setup request with an id.** It needs a table, an expiry and a cleanup, and shows what was
  missing then, not now.
- **Contacting every server.** Slow, counted against its limits, and a server that answers now can still
  fail later. What the gateway already knows finds the problems a person has to solve.
- **Letting the check approve or enable anything.** Only the owner does, on the page.

## Consequences

- A server that broke since its last call or scheduled refresh is found by the first call, not by the check.
- The page needs a console session; without the console the report names the management routes.
