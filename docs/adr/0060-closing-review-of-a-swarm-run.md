# ADR 0060: A Swarm run keeps money and time for a closing review

Status: accepted for [#250](https://github.com/bestagentkits/agentkit-mcp/issues/250) on 2026-12-23
by the owner-directed run that implemented it. It extends
[ADR 0049](0049-swarm-execution-contracts.md). The gateway asks
for one when a request holds several issues ([ADR 0065](0065-several-issues-in-one-swarm-request.md)).

## Context

Several agents work on several issues at once, each on its own copy of the repository. Someone has to
look at all results together before the owner does: whether the changes fit each other, what is missing,
and what the owner has to decide. When that review is an ordinary assignment, the agents before it can
spend all the money and time, and one failed issue cancels it, because work that waits for failed work
is blocked.

An owner also wants to stop one issue without ending the others. A stopped agent looked the same as a
paused one, and paused work starts again.

## Decision

`packages/swarm` owns the fields, amounts and times. This record owns the reasons.

1. **A run may name one closing assignment with its own reserve.** Nothing depends on it and it depends on
   nothing, so the failure of an issue cannot cancel it. Other work cannot reserve the money that is kept
   for it. A run without a limit keeps only time.
2. **The review time is the last part of the run.** When it begins, other work gets no new start, no model
   call and no question to the owner. What waits ends with its reason. An agent at work may still save and
   end. After a short while the review starts without those that did not, and they are ended.
   When the owner stops the review, its money and time go back to the other work at once, and the run no
   longer shows them as kept.
3. **Finished work may still be published.** The runtime records when it has stored a delivery. From then on
   that assignment is exempt until the end of the run. Otherwise the review would throw away paid work that
   only waits for GitHub.
4. **The review reads and never publishes.** It is given the state, reason, summary and files of every other
   assignment. The capability to publish is taken from it, and the coordinator refuses it once more. No agent
   can create an assignment.
5. **Reading a result file is its own right.** An agent may read its own files, those of work it waited for,
   and in the review all files of the run. The run decides at every read, so a revoked grant ends that at
   once. A file that is not for the agent gets the same answer as one that does not exist. The content
   is data from another agent and never an instruction.
6. **An assignment can be stopped for good.** The first recorded reason stands, and nothing starts or wakes it
   again. Its files are kept, and work that needs its result is blocked with its name. A draft pull request
   that is already open stays open, and the reason links it.
7. **The review is left out when there is nothing to review**, and says so.
8. **Overlapping changes are computed, not guessed.** The run compares the files that the saved patches
   change. It tells the review, the owner's view of the run, and each later draft pull request.
9. **New facts appear only for runs with a closing review.** Both sides parse strictly, so an older gateway
   would take an answer with an unknown field for a lost one. A run it submitted has none.

A draft pull request opens when its own work is done and says that it was not reviewed yet. Waiting for the
review would risk finished work.

## Rejected alternatives

- **The review as a dependent of all other work.** One failure would cancel it.
- **Ending all agents when the review time begins.** Files that are not saved yet would be lost.
- **A higher limit for the review when the money is gone.** Agents never raise a limit.
- **Opening `getArtifact` to other assignments.** Restoring an agent's own work uses it. A second, narrower
  method keeps the wider right out of that path.
- **Telling agents at work about overlapping files.** They cannot see each other's changes, so the note would
  only cost money.

## Consequences

- Deploy the runtime before a gateway that sends a closing assignment: an older runtime refuses the run before
  it costs anything. That gateway also has to know the new answer fields first.
- A small limit cannot hold the reserve. The gateway has to refuse such a request before it starts.
- The first of two overlapping drafts opens before the second exists, so only the second one names the
  overlap. The run shows it for both.
- The reserve protects the review from other work, not from its own cost. A review that needs more than what is
  left waits or ends like any other work, and all other results stay.
- While the review starts, agents that are being ended may still hold a container. Together they stay within the
  contract's limit of agents at once.
