# 0080. The owner reads what the agents of a run said and did

Status: accepted. Issue [#540](https://github.com/bestagentkits/agentkit-mcp/issues/540).

## Context

Until now nothing of an agent's conversation left its object. The events of a run name the installed
tool and whether it succeeded, and the observer of the model deliberately forwards nothing
([`pi-progress.ts`](../../apps/swarm-runtime/src/pi-progress.ts)). That kept model text, arguments
and outputs away from every reader, including delegated apps that may read events. The price was that
the owner could not tell what an agent was doing, why it failed or what it had changed until the run
ended.

## Decision

A second, separate record, the transcript, holds what the owner may read about an attempt: the
replies of the agent with their token counts, each tool call with its input and output, one status
entry (model, context use, checklist, connected servers) and one entry with the changes of the last
saved patch, written only when the patch changes so that a long diff is not sent with every state. The
[contract](../../packages/swarm/src/transcript.ts) owns the fields and limits.

Events, their observer and what MCP clients read do not change.

- **Owner only.** `GET /swarm/runs/{runId}/transcript` takes the gate of live output: the owner's
  console token with `swarm:manage`. No agent token, delegated app or MCP tool reads it. The first read that
  hands out entries after somebody starts watching is audited, without the content.
- **Not progress of the run.** The run keeps the entries in their own tables with their own sequence.
  A write is fenced like any other write of an attempt, but renews no lease, schedules nothing,
  emits no event and changes no revision. An agent never waits for it, and a write that fails is
  dropped.
- **Same life as the content.** Purge and expiry delete it, and nothing is taken afterwards. A private
  run keeps it in the memory of the run object only, so a restart of that object loses it.
- **Redacted before it leaves the agent.** Private keys, credentials of known shapes, JSON Web Tokens,
  passwords in URLs and the marks that prove the owner's words are removed, also right after a JSON or
  percent escape. In a reply that is still being written, a last run of printable ASCII is held back.
- **Bounded.** Each field has a limit and each assignment a total; over it the oldest entries go and
  the answer says `trimmed`.
- **Partial text only while somebody reads.** It is written at most once a second, and only when the
  transcript was read within the last 15 seconds. Otherwise a reply is written once, when it ends.
- **Stable ids.** An entry written again after a restart replaces the earlier one.

The checklist comes from a new tool, `todo_write`, which uses none of the run's tool calls.

It is on by default. `SWARM_TRANSCRIPT_ENABLED=false` on the gateway removes the route and the
console section. The runtime is a Worker of its own with its own settings: the variable of the same
name there stops it recording. What was recorded before stays until the content of the run is deleted.

## Limits

- A secret without a known shape, or an encoded one, stays visible to the owner.
- Tool outputs hold what the agent was shown, including text of attached documents and of connected
  tools. It stays until the content of the run is deleted, also when the access to a document ends
  before that.
- The shares of the context are estimated from text lengths; only the total comes from the provider.
- Connected servers are named by the gateway from the pins of the run. The runtime knows aliases only.
- An entry of an attempt that was cut off is stored as unfinished. The console shows it as interrupted
  once its agent is not working or a later attempt took over.
- Token usage of compaction summaries has no entry of its own.
