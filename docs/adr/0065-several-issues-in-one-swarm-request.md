# ADR 0065: One Swarm request takes up to ten issues

Status: accepted for [#250](https://github.com/bestagentkits/agentkit-mcp/issues/250) on 2026-12-23
by the owner-directed run that implemented it. It uses the closing review of
[ADR 0060](0060-closing-review-of-a-swarm-run.md) and keeps the start rules of
[ADR 0059](0059-swarm-starts-within-limits.md). A deployment takes one issue at a time until its operator
sets `SWARM_ISSUES_PER_RUN`.

## Context

An owner with ten open issues had to hand them over one by one, watch ten runs and read ten results. An
agent could split the work itself, but then a model decides what is worked on, and the owner sees it only
after the money is spent.

## Decision

[`team.ts`](../../packages/core/src/swarm/team.ts) and [`handover.ts`](../../packages/core/src/swarm/handover.ts)
own the checks, texts and plan, and [`limits.ts`](../../packages/core/src/swarm/limits.ts) the numbers. This
record owns the reasons.

1. **The caller names the issues, and code makes the plan.** Each issue becomes one agent with its own draft
   pull request, in the order given; `after` names issues whose results it needs. A closing review reads
   everything at the end. No model decides what a run works on. Research takes a list of `tasks` in the same way.
2. **The plan is free and comes first.** `swarm_preview`, an approval and the run show the same lines: issues,
   order, drafts, review, spending limit and time. While nothing may start, a
   preview that would look up a repository says so instead and asks GitHub nothing. The title of an issue is text of others: the person sees it
   in the plan, and an agent only inside the quoted issue, never as the name of its assignment.
3. **One refusal lists every problem.** Nothing is dropped, added or merged silently. The refusal names each
   problem and holds a corrected call, which the agent may send only after the person agreed. A
   problem only the person can solve, such as a limit that is too low, has no corrected call. Every named issue
   is checked before the list is cut to the allowed number, so no place goes to one that cannot be used, and
   an issue others wait for is kept before them.
4. **One issue is exactly the request it was before,** also as a list of one. Nothing changes for it, and it
   gets no closing review.
5. **All issues share one limit.** The owner's spending limits and the rules for starting count the run as one.
   A limit that cannot hold the review and a first step is refused before the start.
6. **A draft that is already there is reported before the start.** Otherwise a second request would pay for the
   same work again. The person can ask for a second draft. The preview and the approval then name the draft that
   exists, and an approval from before that draft does not cover a second one.
7. **The result needs no model.** The gateway composes from stored facts what came of each issue, the next step,
   and a call that continues what is unfinished. It is there also when the review failed or never ran. While
   the person stopped all agents or the app, it says that they have to allow them again first; the call stays,
   because it works once they did.
8. **Continuing repeats no finished work.** A finished issue is refused by name, and an unfinished one gets the
   last saved change as a file, also when a run in between was given that change and added none. Files and a spending limit are not carried over, because the person gave them
   for the earlier run.
9. **One issue can be stopped** without ending the others. What the person stopped is not part of the call that
   continues, also when they cancel the rest later. What the money, the time or a cancel of the whole run
   ended is part of it. What has not started can also be moved before other such work or to the end; it never
   passes work it depends on or that depends on it, and moving starts nothing.
10. **One setting opens it.** The presets allow ten issues, three agents at once and eight hours, but
    `SWARM_ISSUES_PER_RUN` stays at one until a supervised staging run with several issues has passed. The
    shipped staging and production configuration leaves it unset.

## Rejected alternatives

- **Correcting the list and starting.** The person would learn from the bill what was left out.
- **One question for each problem.** Ten issues could take ten rounds.
- **A model that plans or groups the issues.** It costs money before the person saw a plan, and text in an
  issue could steer it.
- **Ten separate runs.** Nobody would review them together, and each would need its own limit.

## Consequences

- Deploy a runtime that knows the closing review before raising the setting.
- Issues with `after` do not get the earlier change in their branch, only its result as a file. Their drafts may
  conflict; the run names files that several finished issues change.
- With several issues, each draft pull request is called "Issue #" and its number, not by the title of the
  issue, and so are the other issues in its note about shared files. The runtime uses one title for the agent's
  assignment and for the draft, and the words of others must not reach the agent as its owner's. The draft still
  closes its issue. A repository that squashes with the title of the pull request gets that name in its history
  unless the person changes it before merging. A separate title for the draft, which no agent reads, needs a
  change of the runtime.
- An issue that is still saving its work when the whole run is cancelled counts as cancelled with the run, even
  if the person had stopped it alone a moment before. The runtime keeps only one reason.
- The check for drafts knows only this gateway's runs whose content is not deleted yet. It does not search GitHub.
- A continued issue cannot read the results of issues that finished in the earlier run.
- Lowering the setting ends open approvals for more issues than it still allows.
