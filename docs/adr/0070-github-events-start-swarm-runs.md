# ADR 0070: Approved GitHub events start Swarm runs

Status: accepted for [#261](https://github.com/bestagentkits/agentkit-mcp/issues/261) on 2026-12-24. It
extends [ADR 0059](0059-swarm-starts-within-limits.md). `SWARM_GITHUB_TRIGGERS_ENABLED` is off everywhere:
the feature waits for a webhook set up on the GitHub App and for evidence against GitHub itself (G2).

## Context

An owner wants an assigned or labelled issue to be worked on without opening a chat. A webhook is a
request from the internet that can lead to spending, and the text around it is written by strangers.

## Decision

1. **The webhook arrives at the gateway**, `POST /webhooks/github/swarm`. The gateway holds the webhook
   secret. It only proves that GitHub sent a body; it can change nothing on GitHub, so the App private key
   stays with `apps/swarm-github`, which gets no public route.
2. **A person opts in one repository at a time**, on the console with `swarm:manage`, never an agent. The
   rule holds the owner, repository and installation ids, the owner's GitHub user id, the triggers, further
   actors, the assignee, limits for each run and day, an optional monthly limit, the model and coding profile,
   an expiry of at most 90 days and the state: active, paused or revoked. Only the state changes; other
   changes are a new rule. A request is a dry run with an estimate and a decision unless it says
   `activate`. One rule of a repository is live at a time, so two people never both pay for one label.
3. **A triggered run is the owner's run**, under the client `github-trigger:<ruleId>`, and goes through the
   start path of every other run: emergency stop, stopped apps, one running run, the owner's and the
   operator's limits, the current push permission of the owner, earlier drafts. It is not a new way around
   an approval: the rule is what the person agreed to, the run can cost at most the rule's limit, and a
   start that would need a question is refused. It never creates an approval request. The statement that
   stores the run also requires the rule to be active and its matching reservation to exist. A refused
   retry can release that reservation only if no parallel start has stored the run.
4. **Actors are checked twice over.** The sender must be the owner's GitHub account or a login the rule
   names, and GitHub must say at that moment that this user id may push through the rule's installation.
   The connected account of the owner must still be the one the rule was made with.
5. **Only the issue number is taken from the payload.** The run reads the issue through the App and quotes
   it as text of others. The command is `/agentkit run` as the first line of a new comment. Bot accounts,
   comments made through an App, pull requests (also from forks), closed issues and edits are ignored.
   Automation that acts with a person's own token looks like that person and is not told apart.
6. **Intent is the repository and the issue.** The first trigger starts a run; every later one links to it.
   Only the command, written after that run ended, is a new intent. A label or assignment never is, so
   retries and re-labelling link. Nothing links to a run whose content was deleted, or across rules. The run's idempotency key names repository, issue and intent, so
   simultaneous triggers start at most one run.
7. **Replay.** A body is remembered by digest for a day and refused when its signed event time is older
   than an hour. It is a duplicate once an outcome is stored with the digest; a request that died halfway
   is handled again, where the intent and the run's idempotency key prevent a second run. The delivery id
   header is not signed and decides nothing.
8. **A trigger reserves the full cap of each intent** against the UTC day and, if set, the UTC calendar
   month in one statement. Both limits follow the owner and repository ID across rule changes. The rule
   already allocated the whole amount, so even the owner cannot raise a triggered run's cap. Unused
   amounts stay reserved through the period. Reservation metadata survives deletion of the run through
   the end of the month, including for rules without a monthly limit in case a replacement adds one.
9. **Failures are closed.** A wrong signature, an unknown shape or an unreachable GitHub starts nothing.
   A passing failure answers 503 and forgets the digest, so a redelivery from GitHub is handled. Nothing is
   queued: a trigger refused because another run works has to be sent again. A failing App (suspended,
   missing permission, not configured) is named as such, not as a person without access.
10. **Pause stops new starts; revoke is final and also ends the rule's runs.** Neither is rate limited.
    A single run is cancelled on the Swarm page as any other.
11. **The status comment** is one comment per intent on the issue, edited in place: started, finished
    (with the link to the draft pull request), stopped, or not started with a fixed reason, and a link to
    the console. It holds no log, code, summary, amount or issue text. The gateway picks only a state and a
    reason from a closed list; `GitHubStatus` in `apps/swarm-github` owns the words and can do nothing but
    write them. A comment is found again by its id, or by a hidden marker on a comment the App itself wrote,
    so a lost answer or a redelivery edits it and never adds a second one. Comments made through an App do
    not trigger rules. Only runs a rule started or refused get one; a refusal is told only after GitHub
    confirmed the sender, so a stranger cannot make the App write. Posting happens beside the work: a
    failure is retried with a growing pause, at most 8 times, and never changes a run. After a rule was
    revoked or its account disconnected, an existing comment is still put right, and none is added.
    It needs **Issues: Read and write** on the App, which is optional: without it rules and runs work as
    before, no comment appears, and the console says so.
12. **A rule does not outlive its owner's account.** The gateway checks no token at a delivery, so it
    refuses `owner_not_allowed` where `GATEWAY_OWNER_SUBJECT` names another account, and
    `owner_sign_in_needed` when the owner was not seen on the console for 14 days. Only a token of the
    console's client with no authority of an agent counts, so an agent left running does not keep a rule
    alive. Signing in to the console and opening Swarm lets the rule go on. Disconnecting
    GitHub or connecting another account revokes the owner's rules. A new rule may replace one whose
    holder disconnected, or whom GitHub no longer lets push.
13. **What strangers can cause is bounded.** A request without a well-formed signature header is refused
    before its body is read. Somebody the rule does not name is not listed. Deliveries of named actors are
    limited per rule. Refusals before that limit (stranger, paused, expired, stale event, sign-in needed
    and the like) and rate limiting share one audit row per rule and hour.

## Activation by a person

The operator turns on the webhook of the GitHub App with the URL above, a random secret and the events
Issues and Issue comment, then sets `SWARM_GITHUB_WEBHOOK_SECRET` and `SWARM_GITHUB_TRIGGERS_ENABLED=true`.
For status comments the operator also sets the App's Issues permission to **Read and write** and the owner of
each installation accepts it. The owner connects GitHub and makes the rule on the console at
`/console/swarm/triggers` (Swarm, then **Work from GitHub**): a check shows what would happen, then **Turn on**.

The GitHub Worker is deployed before the gateway that binds its `GitHubStatus` entrypoint
(`pnpm deploy:swarm:staging`, before the merge, since CI deploys only the gateway).

**Roll back.** Removing `SWARM_GITHUB_TRIGGERS_ENABLED` stops issue starts and keeps the rules.
With the webhook secret configured, [losses of access](../swarm.md#when-github-access-ends) still apply.
To undo the code, roll back the gateway first, which drops the binding, then the GitHub
Worker. Migration `0079_swarm_trigger_comments` only adds a table and a column, so an earlier gateway runs
on it unchanged. Comments already on issues stay.

## Rejected alternatives

- **The webhook on the GitHub App Worker.** It would give the holder of the private key a public route.
- **Delivery ids for replay.** They are not part of the signature.
- **Asking the person when a trigger passes a limit.** Third parties could then fill their approval list.
- **A new run for each re-label.** A retry would be paid twice.

## Consequences

- Whoever may trigger can spend the owner's money up to the daily and optional monthly limits.
- A disabled account or an ended grant stops a rule only after up to 14 days, not within a token lifetime:
  the gateway has no way to ask the authorization server about an account. Revoking the rule or
  disconnecting GitHub stops it at once.
- A refused trigger is visible only in the rule's last 20 outcomes (`GET /swarm/triggers`), which holds
  no text of an issue, and, where the App may write issues, in the comment.
- Granting Issues write lets the holder of the App key edit issues and comments of the installed
  repositories. The only code that uses the grant is `GitHubStatus`, with a token narrowed to Issues write
  on one repository.
- A person with push access can hold the one rule of a shared repository until it expires, they revoke it,
  or they lose access and somebody else asks for the rule.
- Logins of further actors can change hands on GitHub; the push check still applies.
