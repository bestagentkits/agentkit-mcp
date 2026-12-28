# ADR 0072: A run fixes failing checks of its own draft

Status: accepted on 2026-12-25. It extends [ADR 0049](0049-swarm-execution-contracts.md).
`SWARM_CI_FIX_ENABLED` is on in staging and off in production. The loop ran against GitHub on staging on
2026-12-26: the first commit failed its check, the run pushed one fix and the check passed
([#246](https://github.com/bestagentkits/agentkit-mcp/issues/246)). On 2026-12-26 the owner asked for the right to be on by default, so no one has to connect GitHub
again or save a rule again to get it.

## Context

A run ended once its draft pull request was open. The repository's CI then often failed, and the owner had
to fix a change they had not written or start another paid run.

## Decision

1. **It is a right of the run, in its terms.** `repo.update_draft` is shown with the terms before anything
   starts: what CI reports goes to the agent, and further commits may be pushed to the draft. The page that
   connects GitHub and the dialog of a trigger rule say so too while the flag is set. A run that nobody
   approved gets the right too, unless the connection or its trigger rule was saved with
   `updatesDraft: false`. Connections and rules made before this default have it. A run a person approves after reading terms that
   name the right keeps it. A run without the right ends as before.
2. **The run follows the checks.** It polls once a minute when a worker is available. If no checks
   appear after two minutes, the run assumes the repository has none. After 30 minutes, a poll that
   still finds pending checks ends the wait. Work that other work depends on is not followed, so that
   the other work does not wait for CI.
3. **The same agent gets the failures** as data from outside, with the workspace it left. It cannot push.
   The run adds its change as one commit on the head it pushed itself, never by force, while the pull request
   is still an open draft. Nothing is merged or marked ready, and CI files stay closed to it as for the
   first delivery. A check that was cancelled, is stale, waits for an approval or fails on the base commit too
   gets no fix. Before a report is read, GitHub is asked again whether the person may still push.
4. **Bounds.** Two pushes at most, within the run's spending limit, turns and time. In a run with a closing
   review, waiting and fixing end when the review time begins. Nothing is asked of the agent and nothing is
   pushed while the run is paused. Cancel, revoke and stop everything (which revokes the runs) end the loop
   for good; a push that already left cannot be called back.
5. **The finished work stands.** From the moment the draft is open the run keeps the summary and the link,
   and the work succeeds also when a cancel, a stop, the time or a lost agent ends it; only a revoke ends it
   as cancelled. The result says what is left. While waiting for checks the agent releases its worker slot.
   Looking again can lead straight to a CI or review fix, so the agent must reacquire a slot first.
   A due poll waits behind active work and ahead of new assignments, up to the review or run deadline.
   Waiting does not extend either deadline. Half a fix is never pushed.
6. **One push once.** The run stores what it is about to push before the request leaves, and the GitHub
   Worker recognises its own commit on the branch. A head that the run did not put there is left alone. After
   a push whose answer was lost, the result never says that nothing was pushed.

## Review requests on active drafts

A run following CI can also act on a change request under [#257](https://github.com/bestagentkits/agentkit-mcp/issues/257).
The runtime advertises support in its existing capability response. The GitHub connection page
explains the additional use of review text and sends `reviewFeedback: true` when connecting.
This permission requires draft updates. The connection records it separately from existing
CI consent. Only new runs whose terms show the permission receive it. Trigger rules, old
connections and stored approvals do not acquire it. Reconnecting without this permission
withdraws it for new runs. Cancel an active run to end its existing authority.

The GitHub Worker reads a current change request and inline comments from a reviewer with push
access, on the exact commit the agent pushed to its own open draft. It sends up to 4,000 characters
of untrusted feedback to the model. It rechecks access, draft identity, commit, review ID and
a digest of the full feedback before another handoff and before pushing. Edits or a dismissal
invalidate the pending fix. Incomplete review lists give the agent no review to act on.

CI and review fixes share the same two attempts, deadline and budget. A review received after
the run stops following checks cannot wake it or start a new run. Deploy the GitHub Worker
before the runtime. For rollback, stop new runs and drain or cancel work with review access
before downgrading either Worker. An older runtime advertises no review support.

## Consequences

The loop spends more of the limit the owner set. Logs of CI are not read, because that needs another
permission of the GitHub App: the agent gets the names, summaries and annotations of failed checks. The text
and the cost in the pull request stay as they were when it opened. Steering does not reach an agent while it
fixes its draft. A run of a repository without CI ends as before, two minutes later.

Deploy the GitHub Worker and the runtime before the gateway gets the flag. In any other order of the code
alone, nothing changes, because no run holds the right while the flag is unset. With the flag set, an earlier
runtime refuses coding runs, and an earlier GitHub Worker cannot push a fix: the run retries, then says that it is unclear whether the fix was pushed.
Roll back by unsetting the flag, then letting started runs end.

A rolled-back gateway reads stored terms and runs that name `repo.update_draft` without checking them
against its list of rights, and it refuses to start an approval that names it. It does refuse the runtime's
answer about work whose checks are being followed, because it does not know the field `checks`; such a run
reads as not reachable until that work ends. So end started runs before rolling the gateway back. A rolled-back
runtime refuses new runs with the right.
