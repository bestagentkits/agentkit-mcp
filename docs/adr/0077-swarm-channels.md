# ADR 0077. Link live sessions through a gateway mailbox

Status: proposed in [#479](https://github.com/bestagentkits/agentkit-mcp/issues/479).
Extends [ADR 0063](0063-messages-between-linked-tasks.md).

## Context

Two separately admitted Swarm runs sometimes need to agree on a detail while both are at work.
Recreating either run would lose its progress. A steering command would give a peer the authority
of the owner. The task mailbox is private to one run and stays that way.

## Decision

The gateway stores channels and text in D1. The owner chooses specific runs in the Console.
An app with `swarm:run` can link runs that it started under the same grant. Only the creating
grant and the owner can manage that channel. If the owner changes membership, the app loses
external access. A run's agent cannot add members. Membership is at session level, so every
working assignment of the receiving run can read that session's messages. A closing review
gets no channel tools.

Pi registers the tools when its harness opens. Before each provider call it checks for a
membership over the private service binding. The provider sees the tools only while the run is
linked. Only IDs and cursors enter the tool descriptions. This happens before reserving model
tokens. The runtime checks its attempt lease and derives the sender from its dispatch.
A public call always speaks as the connected app or the Console owner. Messages, including
those from the owner, are untrusted data. No text is sent through steering.

The database checks the membership generation and live run conditions in the statement that
writes the message. It records the original recipients and their membership generations.
Unlinking revokes access. Rejoining cannot reveal old messages. Retries have stable IDs scoped
to the sender and channel. Each recipient can answer a message once. Replies cannot be chained.
A session sees sent messages, messages addressed to it and broadcasts. The owner and an
authorized originating app can inspect the full channel. Leaving does not recall delivered text.
Once any participating run enters content deletion, the channel and all its messages are
deleted. This rule also covers former members.

## Constraints and consequences

- The gateway and runtime must share the private binding. A busy object running an older build
  picks up this capability only when it loads the new code. No automatic restart or new turn.
- Private runs, dedicated deployments and runs with connected tools stay isolated. This preserves
  the restrictions on data transfer in [ADR 0074](0074-swarm-runs-use-read-only-connected-tools.md)
  and [ADR 0075](0075-connected-coding-reads.md).
- There is no sharing of credentials, files, prompts or context by the transport. The gateway
  rejects recognized credential shapes in a channel name or message. An agent can still quote
  sensitive material or believe bad advice. Link only work allowed to exchange information.
- Work proceeds within each run's original budget and deadline. The hosted production gateway
  has two concurrent slots. Its attempt count, durations, limits and atomic spend checks stay
  unchanged. Unlinked sessions spend no model tokens on channel tool descriptions. Each eligible
  model request adds a membership lookup and a lease check.
- Limits and the rollout procedure are in [Operate Swarm](../swarm.md#swarm-channels).
