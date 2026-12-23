# ADR 0061: Linked tasks of a Swarm run share findings and decisions through the run

Status: accepted for [#251](https://github.com/bestagentkits/agentkit-mcp/issues/251) on 2026-12-23
by the owner-directed run that implemented it. It extends
[ADR 0049](0049-swarm-execution-contracts.md) and
[ADR 0060](0060-closing-review-of-a-swarm-run.md). An agent cannot ask another one and wait for the answer
yet.

## Context

Tasks of a run that depend on each other often need the same facts: how an interface looks, which format was
chosen, what does not work. Until now a task only saw the result of the work it waited for, and tasks that
work at the same time saw nothing of each other. They found out the same thing twice, or decided it
differently.

A channel between agents is also a risk. A message can carry an instruction, a false approval or a
credential from one agent to the next, and two agents that answer each other can spend money without end.

## Decision

`packages/swarm` owns the fields, limits and storage. This record owns the reasons.

1. **The run holds the messages.** Agents never reach each other directly. The run takes the sender from the
   attempt that calls, never from the text, and checks at every call that this attempt may still work. A
   message is stored before the agent hears that it was sent. The same id with the same content is stored once
   and gives its first outcome again, before any limit counts.
2. **Only linked tasks have the tools.** Tasks are linked when dependencies connect them, directly or through
   others. Independent tasks and a run with one task get no tool and no extra word in their prompt, so they
   cost what they did before. An agent is only told of linked tasks that still read messages. When none is left,
   it cannot send, and it can read only if there is something to read. A task outside the group answers the same
   as one that does not exist. The closing review reads results and is not part of any group.
3. **Three kinds are enough.** A finding is a fact. A correction names the message it corrects. A decision has a
   topic and a version. Only its author can replace it, and has to name the version it is based on, so an
   outdated view never overwrites a newer one: the refusal shows the current version, framed as data like
   any other message. Others send a correction.
4. **A message starts nothing.** The heartbeat brings an agent the sender, the kind and the first line. They join
   its next tool result, or the text that opens its work or a turn that is due anyway. They never begin a turn,
   wake work that waits, keep finished work open or reach work that has ended or only publishes its result. Work
   that starts later, or again after a loss, gets all of them at its start. An agent asks for the full text when it needs it.
5. **Counts bound the cost.** Each task has a fixed number of messages it can send, to everyone and in all, and a
   fixed number it can get. They count for the whole run, over all its attempts, so two agents cannot keep each
   other busy. The sender is refused at a limit, and no message is dropped. Reading is ordinary model input and
   is paid from the budget of the run.
6. **A named file can be read, and nothing more.** A sender can only name files it may read itself. The run
   decides again at every read, so a pause or a revoked grant ends that at once.
7. **The text is data.** Agents are told so with every message, imitations of the owner's mark are pointed out as
   in other text from elsewhere, and later lines are quoted so that they cannot pass for another message.
   Messages change no permission, limit or order. Credentials of known shape are removed before a message is
   stored, with the same patterns that guard pull requests.
8. **Messages belong to the run.** They are deleted with it, and nothing goes from one run to another. The owner
   sees in the timeline that a message was sent and to whom, not its text.

## Rejected alternatives

- **Direct calls between the agents' objects.** Each would have to know the other's rights, and a message would
  be lost with its receiver.
- **Tools for every task.** Independent tasks would pay for a description they cannot use.
- **A turn for each message.** It would let one agent spend the money of another.
- **Dropping the oldest message at a limit.** The receiver would not know what it misses.
- **Letting anyone replace a decision.** The last writer would win, whether it knew the current version or not.
- **Refusing a message that holds a credential.** The rest of it is still useful, and the agent would send it
  again with small changes.

## Consequences

- An agent without tool calls reads nothing new until its next turn. A message can arrive after the work it was
  meant for was done.
- A credential without a known shape is passed on, and a model may still believe a false finding. The fixed
  capabilities, the budget, the sandbox and the draft state of a pull request bound the damage.
- No field that the gateway reads has changed, so the runtime can be deployed alone.
