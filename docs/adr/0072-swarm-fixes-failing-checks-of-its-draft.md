# ADR 0072: A run fixes failing checks of its own draft

Status: accepted on 2026-12-25. It extends [ADR 0049](0049-swarm-execution-contracts.md).
`SWARM_CI_FIX_ENABLED` is off everywhere until the runtime and the GitHub Worker that understand it are
deployed and the loop is proven against GitHub itself.

## Context

A run ended once its draft pull request was open. The repository's CI then often failed, and the owner had
to fix a change they had not written or start another paid run.

## Decision

1. **It is a right of the run, in its terms.** `repo.update_draft` is shown with the terms before anything
   starts: what CI reports goes to the agent, and further commits may be pushed to the draft. The page that
   connects GitHub and the dialog of a trigger rule say so too while the flag is set. A run that nobody
   approved gets the right only when what allowed it said so: the connection records it from a sign-in that
   began on a page saying so, and a trigger rule when it was saved while its dialog did. An older connection
   or rule opens drafts as before until it is made again. A run a person approves after reading terms that
   name the right keeps it. A run without the right ends as before.
2. **The run follows the checks.** It looks once a minute. No check after two minutes means the repository
   has none. Checks of one push are waited for 30 minutes at most. Work that other work depends on is not
   followed, so that the other work does not wait for CI.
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
   as cancelled. The result says what is left. Such work gets to look at its checks also when other work holds
   every worker's place, so more agents than the run's limit may be at
   work. That is not only a moment: a follower woken because its checks failed runs a whole fix turn above
   `maxConcurrent`. Only the cap on concurrent attempts and the spending limit bound it. Half a fix is never
   pushed.
6. **One push once.** The run stores what it is about to push before the request leaves, and the GitHub
   Worker recognises its own commit on the branch. A head that the run did not put there is left alone. After
   a push whose answer was lost, the result never says that nothing was pushed.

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
