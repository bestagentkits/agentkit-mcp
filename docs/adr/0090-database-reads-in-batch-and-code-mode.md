# 0090. Database reads work in a batch and in a waited code run

Status: accepted (2026-12-31, [#568](https://github.com/bestagentkits/agentkit-mcp/issues/568)).
Amends the foreground rule of [ADR 0078](0078-databases-over-mcp.md).

## Context

ADR 0078 allowed a database read through `mcp_call_tool` only, so that no database value is ever
stored. A batch and a code run that the caller waits for store nothing either, yet they refused the
read and cost the agent one round trip per lookup.

## Decision

A database read runs wherever the answer only passes through the request that asked for it:
`mcp_call_tool`, `api_call_batch`, and `mcp_run_code` while the caller waits. It is refused
(`foreground_required`, naming the `mcp_call_tool` call) wherever its arguments or answer would have
to be written down: workflows, saved functions, background runs and calls, replays and a call the
gateway finishes after an approval. A `mcp_run_code` run with an `idempotencyKey` or a long
`timeoutMs` may go to the background, so it is refused there too. The ways of calling that may read
a database are an allow-list in code: a new way is refused until it is classified as storing nothing.
A database read takes no `idempotencyKey`, since a key keeps the answer.

A code run can pass what it read into later calls, so after its first database call the rest of the
run keeps nothing: no arguments or answers in the audit trail or call history, no cached response,
no stored answer file, and a call that needs a person's approval is refused instead of held, since
holding it would seal its arguments. The source of such a run is not audited. The items of a batch
are all written before any is read, so they need no such rule.

A database read checks its authorization again as it is sent and costs a few more D1 queries than
other calls. A batch refuses, before reading, the database items its query budget has no room for.

## Consequences

The rule stays one sentence: database values are never stored. A run that read a database leaves a
thinner record than other runs: who called which tool, when and with what outcome. The limits of ADR
0078 on what the client and its model retain are unchanged.
