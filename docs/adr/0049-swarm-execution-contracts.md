# ADR 0049: Swarm runs execute in a separate runtime behind one portable contract

Status: accepted on 2026-12-22 by the owner-directed run that implemented issue
[#247](https://github.com/bestagentkits/agentkit-mcp/issues/247). The owner approved the direction
in the epic ([#246](https://github.com/bestagentkits/agentkit-mcp/issues/246)) and may revise any
decision below. [ADR 0059](0059-swarm-starts-within-limits.md) amends it: a run within the owner's limits
needs no approval, and connecting GitHub is the consent for its draft pull request.
[ADR 0060](0060-closing-review-of-a-swarm-run.md) adds the closing review of a run and the stop of one
assignment. [ADR 0063](0063-messages-between-linked-tasks.md) adds messages between linked tasks.

## Context

A person wants to hand over several coding issues or one research question, close the laptop and
review results the next morning. The gateway cannot do that work itself. It is stateless, runs on
Workers and Node ([ADR 0001](0001-portable-stateless-gateway.md)), and its durable jobs hold a
two-minute lease per attempt ([ADR 0014](0014-durable-jobs-and-mcp-tasks.md)). An agent run lasts
hours, spends money, changes repositories, and has to survive restarts of everything around it.

Four things must agree before the parts are built in parallel: who may do what, what a restart may
repeat, what an unknown result means, and which piece can be replaced.

## Decision

The contract is the `@agentkit-mcp/swarm` package (`packages/swarm`). Its schemas, coordinator and
tests own the details; this record owns the reasons.

1. **The gateway decides, a separate runtime executes.** The gateway authenticates the person,
   checks grants and approvals, and submits one complete, bounded request. A separately deployed
   runtime runs the agents. The package imports no hosting platform, agent framework, model provider
   or billing system, so the gateway builds for Workers and Node without them.
2. **Authority travels as data and only shrinks.** A run carries its principal, an explicit list of
   capabilities, the budget cap, the price version and the time its authority ends. It carries no
   user token, and the gateway authenticates to the runtime with a key that is valid for nothing
   else. An agent has no operation that adds a capability, answers an approval, changes a price or
   raises a cap; those need the owner, not the client that started the run. The contract also allows
   a run without a cap, written as an explicit null; a missing cap is refused, never read as "no
   limit". When a run starts without an
   approval is decided in [ADR 0059](0059-swarm-starts-within-limits.md).
3. **Research and coding are different profiles.** Research can only search and fetch the web and
   has no repository. A shell, packages, repository reads and draft pull requests exist only for
   coding, each as its own capability, and publishing stops at a draft.
4. **One gateway job per run, with job semantics unchanged.** The gateway records its own run row
   first, then one job of kind `swarm_run` that is not idempotent and has one attempt. It claims the
   job with a lease that outlasts the run and never works under that lease: here the lease is only
   a fence that keeps the reconciler from declaring the external run lost. Status reads and the cron
   pull the runtime's snapshot and settle the job under the stored lease id.
5. **A partial result is a completed job.** Job status says whether the gateway did its part. A
   snapshot that ended `completed`, `partial`, `failed` or `expired` settles the job as `completed`
   with that structured outcome; a job is `failed` only when the gateway or its connection to the
   runtime failed; a cancelled run is a cancelled job. Existing job readers keep working.
6. **Run lifetime is not job lifetime.** A run has a deadline for work and a later expiry for its
   records. The job's time to live covers both. When a grant expires during the run, the run pauses
   with `authority_lapsed`: running agents stop at a safe point and nothing new starts. The owner can
   renew it. A revoked grant ends the run immediately. After expiry the runtime deletes the content
   and keeps only the id, so a late replay cannot start the work again.
7. **Every request has a stable key.** Submitting the same run id with the same request returns the
   same run; another request is a conflict. Commands, model calls and external effects follow the
   same rule. A caller that got no answer repeats the call with the same ids.
8. **One writer per assignment.** Each attempt has an id, a lease and a fence. Every write renews
   the lease and is refused with `stale_writer` once another attempt holds the assignment. After a
   start or a wake the lease begins with the first message the runtime tries to deliver, so work that
   still waits in the runtime never counts as an agent's silence. A slow delivery to one attempt
   holds back only that attempt's next messages. Only lost infrastructure uses up an attempt; a
   denied approval or an agent that makes no progress ends the assignment instead of paying again.
   When the model provider refuses a request for now, with too many requests (429) or an empty
   account (402), the call is taken to have cost nothing: the reservation and the turn return, and
   the same attempt asks again after a wait that grows to ten minutes, until the deadline is near.
   The owner's words are read and a stop takes effect during that wait. Any other refusal ends the
   assignment. A call that may have been paid, because it timed out, broke off or failed at the
   provider, stays unknown and also ends it instead of being repeated. There are two exceptions. The first
   is a request that was cut off because the runtime restarted or the agent was lost. Ending all work there would
   lose a night's run to one restart, so the request is sent again, at most three times per assignment.
   The number is fixed, and the run counts, so neither a wait, another restart nor a replacement attempt
   starts it again. Each cut-off request keeps its full amount held as unknown, and the progress names
   that amount and which repeat it is. The fourth one ends the assignment as `outcome_unknown` with its
   last saved work. Ending at the first one was rejected for the lost nights. Restarts by a deployment
   are mostly avoided: Cloudflare can hold a new version back from an object at work, and the runtime
   asks for the longest run the gateway allows. It promises no more than its best effort, gives no sign
   before a restart, and does not hold back its own updates, so the limit stays necessary. The price is
   that a new version, an urgent fix too, reaches agents at work late unless the deployment says
   otherwise. The second is a request that was open when the run was paused, whether the agent stopped
   or was destroyed because it ignored the pause. It is sent again after the resume and does not count
   towards the three, since the owner decides about each pause and the cap still bounds the cost. Its
   amount is held and named in the progress in the same way. An agent sends no request while the run
   has not heard how an earlier one ended, because the run could not count it: it waits instead.
   Terminating is final for an attempt id: an executor refuses a start that arrives afterwards.
   A replacement starts from the last acknowledged checkpoint: the base commit and a patch, with a
   native snapshot as an optional shortcut. A checkpoint older than the stored one is refused, so a
   save that was overtaken cannot bring old work back.

   **The owner's words are open until read.** Messages and approval decisions have stable ids, and
   every start and every wake carries all of them. A decision made while the agent works reaches it
   the way a message does. Each word carries a mark with a random secret of that conversation, so
   that text in a file or on a page cannot pass for the owner. Taking a word in proves nothing: the
   executor reports it with `heard` only after the model answered a request that contained it, and
   an agent that ends its own work with words unread gets another turn. The agent's own end is
   stored with the answer that gave it and stands until the model answers again: a pause, a restart
   or a refused turn in between does not undo it. While the provider refuses only for now, the turn
   for unread words is still to come, and the end waits for it, but only for a few minutes and only
   while the deadline leaves time to publish. The agent keeps its worker slot for that wait, because a
   parked one might not get a slot again before the deadline, and its finished work would be lost.
   After that the end stands and the words are announced as undelivered. An end counts only when every
   call before it in that answer succeeded. Otherwise the agent reads what failed first, a command that
   exits with an error included, and an end in its next answer is accepted. An agent that lost
   unsaved work with its workspace cannot change the workspace or end the work before the model
   answered a request that shows the loss, because until then it counts on work that is gone. A loss
   after everything was saved is only reported to it. A command after which the workspace still
   equals the last checkpoint leaves nothing unsaved. An opening of the workspace is recorded before
   it starts. If its answer is lost, the runtime compares the workspace with the last checkpoint and
   takes unsaved work for lost when nothing else is there. If the comparison fails twice, the agent
   is told that unsaved work may be missing. Until the model answered a request that shows this, the
   agent may read and repair with commands, but neither write a file nor end the work. Each call
   compares again, until a command changed the workspace: from then on no comparison can prove that
   nothing was lost, so only the agent can check. A later loss never replaces a doubt the agent has
   not read: one that took nothing leaves it as it is, and one that took more work also says that
   earlier work may be missing. A workspace that stopped, by itself or for a wait, keeps its files.
   It comes back with all its work, so that is no loss; only what still ran in it has ended.

   **A stop never starts a container.** The agent saves its work, stops the container and only then
   reports that it waits, all within the grace of the stop. When the workspace is not running or does
   not answer, the agent waits all the same: the work stays marked as unsaved, the agent's own end
   stands, and the work is saved after the resume. A workspace that was still opening is stopped as
   soon as it is there, unless the agent was resumed by then. If the unsaved work turns out to be gone
   then, the attempt is replaced. Opening a workspace again, or saving from one that is not open,
   first asks the run whether the attempt still may. A command that the sandbox answered for, also
   with a refusal, has ended and holds nothing up. After a broken connection or without an answer it
   may still run, so the end of the work waits for its time limit. The time a workspace takes to open
   is not taken from the command that needed it.

   **Finished work is not lost to a short silence.** When the agent has ended its work and the
   workspace does not answer the last save, the save is repeated twice within seconds, without a model
   call. A stop, or a workspace known to be lost, ends that at once.

   One case is accepted as safe: after a write of the same content, which counts as unsaved until the
   next checkpoint, two resets in a row can cost an extra attempt although nothing was lost. An end
   belongs to the attempt, though: when the attempt is replaced, the new one starts again from the
   last checkpoint and has to end the work itself. A pause that overtakes a wake does not cause
   that, because the agent gets the wake first and then the stop, and parks. When the assignment
   ends with a word unread, `steer.undelivered` names each word that no agent read. A pause, a
   failure or a replacement therefore cannot swallow an owner's word in silence.
9. **Unknown is a state, not a guess.** Money is reserved at the worst case before a paid call, in
   integer micro-dollars, for all agents of a run in one transaction. If the answer is lost, the
   amount stays reserved as unknown and still counts against the cap until it is reconciled. A call
   that cost more than its reservation is recorded as it is and announced by an event; nothing more is
   granted once the cap is passed. Agents that wait for money are woken in the order in which they
   began to wait. What a woken agent waited for is kept for it until it reserves money, waits again or
   ends. A later one waits for an earlier one only while money that others hold could still be enough
   for the earlier one. The customer is never charged more than the approved cap, so the
   operator bears the excess. A run without a cap reserves every call in the same way and is charged
   all it cost. An external effect records its intent first; after an unclear result the
   next attempt has to look at the target before it may act again. Its key belongs to the run: while
   one agent performs it another has to wait, and only when that agent has ended may another report
   that nothing happened. The snapshot lists unknown effects next to the applied ones.
   Limits for a day follow the same rule. A run is created together with the hold of its cap, and only
   if every limit of the owner and the operator still has room in that same step, on the UTC day it
   starts. A run whose highest cost is not known leaves no room, rather than counting as nothing.

   **Workspace time is bought before it is used.** This applies to runs under a price list that counts it,
   which the gateway names for every new run; earlier runs stay as they were approved. A slice of 5
   minutes is one reservation in the same ledger, so agents compete for it like for a model call. What the
   sandbox counted is the only thing that settles it. Slices that are used up settle at once, and the last
   one only when the container is gone, so no amount is given back while a container may still run. Until
   then it stays reserved, also while the agent waits and after the run has ended or its content was
   deleted. A waiting agent's unused slices stay valid for its next start, so no other agent waits for that
   money. Time after the paid end is recorded as a cost above the reservation.

   The runtime buys enough for a start before it opens a workspace, and more while a container runs. It
   keeps no record of its own that could disagree: the sandbox knows what was paid, and a slice that was
   reserved but never paid is found because the run refuses to sell it twice. When a run cannot pay for
   more, the agent saves first and then waits, so no acknowledged work is lost when the money ends. A model
   answer that is already paid for is awaited, because cutting it off would lose both the answer and its
   cost. Before a workspace is destroyed, the sandbox is told of slices it never heard of. Otherwise it would
   have no record, and nobody could say that they were not used.

   What is already paid for may always be used to save finished work, whatever the reason for selling no more.
   A container that still runs is then only attached to, so nothing starts unpaid, and a stopped one starts
   only if the rest covers it. Work that goes on waits for money instead, because its setup could be cut off.
   It does so too when its container runs but no longer responds. Finished work that waits for one more model
   answer is saved before the paid time ends, and keeps waiting.
   In the review time of a run ([ADR 0060](0060-closing-review-of-a-swarm-run.md)) an agent can buy time only
   to save work it has ended, until the review starts at the latest and never from the review's money.

   The sandbox can say that a container may have run without being counted. Then the owner is charged only
   for slices that were counted in full. Every other slice becomes unknown instead of being given back,
   because nobody can say whether it was used. Charging it was rejected, as it would bill a guess, and so
   was giving it back, as it would claim that nothing ran. If all bought slices were counted in full, no
   amount is left to call unknown. Then the run's usage says that the time may be higher, and a pull
   request does not call its cost final. After the final meter an attempt cannot buy more time.

   A run can therefore end with an amount still reserved, so the gateway calls its spending settled only
   when nothing is held and nothing is unknown. If the runtime lost the run or deleted its record first, the
   gateway keeps the last amounts it knows. For a run that never reported an end, the rest of the cap is
   unknown, never zero.

   The gateway refuses a cap that cannot pay for the first two slices next to the smallest model limit,
   before anybody is asked. Otherwise the run would end up waiting for money without having done anything.

   **A price is simulated, never charged.** [`tariff.ts`](../../packages/swarm/src/tariff.ts) shows what a
   run would earn under a versioned tariff. It only reads the ledger, so it cannot reserve, settle or stop
   anything. Only whoever runs the gateway reads it, with
   [`swarm-tariff.mjs`](../../scripts/swarm-tariff.mjs): on an owner's page a price could be read as a bill. The factor of three times the useful cost is a hypothesis to test, not a decided price. Only
   settled cost earns: held and unknown amounts count as cost, never as revenue. The platform bears
   workspace time that failed on its side and what a run cost above its limit. Failed time is taken off
   first, because it can be the very cost that crossed the limit and must not count twice. Both still count
   toward the limit, which is about direct cost and has one meaning. Work that a replaced agent repeats is
   not called a failure, because the ledger cannot prove which part was repeated.

   The ledger does not say in which slice time failed. It is taken from settled cost first, so that no
   price includes time that may have failed. While a slice is held or unknown, the price can be too low.
   Taking it from the open slices first was rejected, as it could price failed time as useful.

   Network, storage, Workers and Durable Objects are not measured and are reported as that. A 0 would look
   like a fact. The margin is an estimate, not a limit: the missing parts would lower it, while workspace
   time is priced at full CPU, so its real cost can be lower than shown. Payment fees, operations and
   support have no default either: without all three there is no fully loaded margin. A tariff reads only
   ledgers of its own price list, since it cannot tell how amounts of another one were made. Wallets,
   payments, refunds and settlement with money stay in private infrastructure.
10. **Progress is a numbered log.** Each change appends an event with the next sequence number, and a
    reader continues from the last number it saw. References to results are ids, sizes and hashes;
    content stays in the artifact store. Notices for 50, 80 and 95 percent of the budget appear once.
11. **Failures are typed.** Each code says whether repeating the same call can help. No provider
    text, credential or stack trace crosses the boundary.
12. **Adapters are small and replaceable.** Executor, sandbox, artifact store, billing and SQL are
    ports. The in-memory adapters in `@agentkit-mcp/swarm/testing` run the complete lifecycle in
    tests. Self-hosting needs no commercial service: its budget is a local limit, not a charge.

13. **Files cross at two points and leave no copy behind unnoticed.** The gateway puts attached files
    into a run before it is submitted and fetches results by reference after it ended; the runtime
    never gets artifact credentials. `SwarmRuntime.files` is the whole port: put an input, read a
    file, purge a run. It is optional, and without it runs work on text alone. A purge answers with
    evidence for each area the runtime knows of (workspace, snapshots, files, history), so a deletion
    that failed or cannot be confirmed is reported as that and asked for again. The runtime deletes
    everything in the run's own object in one step, and from then on refuses whatever an old attempt
    still sends. Workspaces, snapshots and conversations belong to others, which confirm later: until
    all have, those areas count as `failed`, and asking again tells how it went. Repeating it is safe.
    Only a finished run can be deleted. Its id, state, times and ledger of amounts stay.
    The gateway asks until the runtime's own record ends, 24 hours after the run's deadline. That is
    also the runtime's backstop: by then it deletes the content without being asked. The last evidence
    stays with the run as it was, also when it confirms nothing.
    An attached file waits an hour at most for its run. An agent reads it with one tool that exists only
    in runs with files, in bounded parts and as data that gives no instructions. It reads UTF-8 text only and
    says so for any other file, such as a PDF. The run checks each
    reading like any other tool use, and events and logs name neither the file nor its content.
14. **Privacy is part of what is approved.** The profile and its retention are stored with the
    approval, so a later change of the operator's settings never extends or shortens a run, its records included. Content and records
    are deleted apart: the amounts, states and audit entries that outlive the content hold none.
    Neither profile claims anything about copies the gateway cannot see.
15. **A request is what the caller asked; an approval is what the person saw.** The key of a repeated
    call covers only the caller's own words and choices, so a new model, price list or preset
    neither breaks a repeat nor loses an open approval. The run uses the stored terms of the approval
    exactly; newer terms need a new request and a new approval. New runs use one version of the price
    list, owned by the shared package, and a runtime refuses versions it does not know. The gateway
    offers private runs only with a model approved for private work; none is yet. The cap covers model
    cost and workspace time. The model is DeepSeek's own for everyone, except for the one
    person named in `SWARM_OPENCODE_OWNER`, whose new requests use their own OpenCode Go subscription
    ([ADR 0029](0029-gateway-managed-opencode-go.md)). The person reads the model before they agree.

16. **A person lends their own access to a repository, never a name.** With `SWARM_GITHUB_ENABLED` a
    person proves once at GitHub who they are, and the gateway keeps the numeric user id. Each coding
    request is resolved for that person to an installation, a repository id and a commit, and their
    push permission is asked again when the run starts. The GitHub App's key and every GitHub token
    stay in `apps/swarm-github`; the gateway talks to it through a small port of its own. The
    installation id is kept with the approval and the run. The run request carries it beside the
    target, never in it, and only the sandbox and `apps/swarm-github` receive it: agents, events, logs
    and answers do not. The sandbox reads the repository with a token for exactly that installation and repository id. If it
    gets none, it refuses instead of looking for another installation or reading without a token. A run
    without an installation reads its repository without a token, so only a public one works, and it
    ends with the patch.

17. **The runtime publishes, not the agent.** The approval of a coding run includes one draft pull
    request and says so; there is no second question. Publishing is the last step of a successful
    assignment, after its final save, and no tool of the agent starts it. The limits of a pull request
    are checked when the agent wants to finish, also with a plain answer, so that it can still make the
    change smaller. It is sent back for that once, as a change may really need its size. When it then
    ends the work again, or can have no further turn, its work stands and GitHub's refusal is the reason.
    If it reaches a limit while it makes the change smaller, it ends like any unfinished work. A change
    that is too large to be saved at all would be lost, so the agent is sent back up to three times and
    the work fails if that does not help.

    Nobody reads the change before it is published. The preview and the approval therefore say what
    everyone who can read the repository will see: the change, the title of the issue or without one the
    start of the goal, and the agent's summary, checks, open points and what this assignment cost, not
    the whole run.

    The exact delivery is stored with the run before the effect begins, with a reference to the patch
    instead of its bytes. Every repeat, also one of a replacement attempt, sends that same delivery and
    needs no new model work. The effect counts as absent only after a definite refusal without an
    earlier unclear answer. After an unclear one the runtime first looks for the pull request at GitHub.
    `apps/swarm-github` asks for the person's push permission and for the state of the run again right
    before each write that others can see.

    A pause, a grant that ran out or a rate limit postpones the publishing. If the run then ends as
    cancelled or expired, that is its state, although its work was finished. A cancel, a deadline or a
    revoked grant starts nothing new. A write that already left cannot be called back, so the runtime
    then only looks, for a bounded time, whether a pull request was opened, and reports it. Without a
    pull request the run still succeeds: the patch stays, and the summary gives the reason. A branch that
    was already created stays too, because `apps/swarm-github` deletes nothing, and the summary names it.

    The gateway offers this only with an installation, and a runtime without its `GITHUB` binding refuses
    such a run before any model call. An approval given before this existed runs as it was shown,
    without a pull request. The stored delivery is deleted with the rest of the content.

### Authorized path

`person → gateway (login, grant, approval) → run row + job → signed call → runtime → attempt →
capability check → sandbox, model or repository adapter`. The runtime trusts nothing an agent says
about its own identity: an attempt is identified by its id and fence.

### Switching it off

`SWARM_GITHUB_ENABLED` is a switch of its own: off, the GitHub routes and the page's section are gone,
requests take the full repository target as before, and stored connections stay for later.

The gateway module is behind `SWARM_ENABLED`, off by default until released. Turning it off removes
the tools and routes, and existing gateway functions are unaffected. Turning it off does not end
runs that already started: revoke them first, or stop the runtime, which leaves nothing able to
spend or publish. The scheduled run deletes content only while the flag is on, so delete what must
go before turning it off for good.

## Alternatives rejected

- **Agents inside the gateway's Worker or Node process.** It would tie the gateway to one platform
  and make a deployment of the gateway interrupt paid work.
- **One gateway job per assignment.** The shared budget and dependencies would need a second
  coordinator above the jobs, and a client would have to poll up to fifty of them.
- **Project tasks as the run state.** They describe intent and are edited by people; execution state
  needs fences and money.
- **Letting the runtime write into the artifact store.** It would hold a credential for every
  owner's files; now it answers for one run at a time.
- **Dropping only the reference to a deleted file.** Nothing would notice bytes that stayed.
- **Retrying everything that failed.** It hides duplicate spending and duplicate pull requests.

## Consequences

- A run costs a second deployment. Self-hosted users who don't need Swarm never deploy it.
- The runtime's database is the truth for a run and the gateway's row is a projection. A gateway
  outage delays what people see, not the work.
- Unknown amounts can hold part of a budget until reconciled. That is deliberate: the cap is a hard
  limit.
- Model providers, sandboxes and payment are not verified by this decision. Each adapter records its
  own evidence.
