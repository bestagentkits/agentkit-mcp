# Swarm runtime

A Cloudflare Worker that runs the agents of a Swarm run. The gateway decides and submits; this Worker
executes. [ADR 0049](../../docs/adr/0049-swarm-execution-contracts.md) explains the split, and
[`packages/swarm`](../../packages/swarm/src) owns the contract. You need it only to use Swarm.

See the [Swarm Pi trial guide](../../docs/swarm-pi-trial.md) for opt-in runtime flags, rollback,
the offline trial harness and measurement definitions.

A submitted run is stored before the call returns. From then on no open connection is needed: closing
the client, an eviction, a crash or a deployment does not end the run.

| Object       | One per | Holds                                                                        |
| ------------ | ------- | ---------------------------------------------------------------------------- |
| `SwarmRun`   | run     | Coordinator, budget, events, messages between tasks, commands and files      |
| `SwarmAgent` | attempt | The agent's conversation ([Pi](https://pi.dev) on SQLite) and its open calls |

For AgentKit's hosted deployment follow [Swarm on production](../../docs/release-and-deploy.md#swarm-on-production).
Its production profile binds three other Workers, including the existing gateway.

On hosted runs the Pi agent includes an AgentKit MCP client. For the same skill access on a
self-hosted deployment, bind `GATEWAY` to your gateway Worker entrypoint `SwarmGatewayTools`,
enable `SWARM_SKILLS_ENABLED` and file storage on the gateway, and enable `SKILL_LIBRARY_ENABLED`
for the public Store. [Run eligibility and opt-out](../../docs/swarm.md) are enforced by the gateway.

## Set it up yourself

You need a Cloudflare account with Durable Objects and a model provider. Run these from
`apps/swarm-runtime`, after `pnpm install` in the repository root. Wrangler asks for each secret; type
it there, never into a file or a command line.

1. Use your own Worker names. Remove bindings for services you do not run and deploy dependencies
   before this Worker. Deploy with `npx wrangler deploy --env production`. Until the signing key
   exists every request is answered with 503.
2. Set the secrets:

   | Name                | Value                                                                |
   | ------------------- | -------------------------------------------------------------------- |
   | `SWARM_RUNTIME_KEY` | At least 32 random bytes, for example from `openssl rand -base64 48` |
   | `DEEPSEEK_API_KEY`  | Your own DeepSeek key if offering DeepSeek as the gateway default    |

   `npx wrangler secret put SWARM_RUNTIME_KEY --env production`, then the same for the other.
3. Give the gateway the same `SWARM_RUNTIME_KEY` and a way to reach this Worker. A gateway in the same
   Cloudflare account should use a service binding, so the runtime has no public address. Any other
   gateway needs a route: add your own to `wrangler.jsonc`.
4. Coding runs also need the sandbox Worker in the same Cloudflare account. Deploy
   [`apps/swarm-sandbox`](../swarm-sandbox/README.md), then bind its `SandboxService` entrypoint as
   `SANDBOX` in the environment you deploy here:

   ```jsonc
   "services": [
     { "binding": "SANDBOX", "service": "agentkit-swarm-sandbox-production", "entrypoint": "SandboxService" }
   ]
   ```

   Without it coding runs are refused and research runs still work.
5. Coding runs through a connected GitHub account end with a draft pull request. Deploy
   [`apps/swarm-github`](../swarm-github/README.md) in the same account and add its `GitHubDelivery`
   entrypoint to the same list:

   ```jsonc
   { "binding": "GITHUB", "service": "agentkit-swarm-github-production", "entrypoint": "GitHubDelivery" }
   ```

   Without it a run that may open a pull request is refused before it costs anything. Deploy this
   runtime with the binding before a gateway version that offers pull requests.

`wrangler.jsonc` holds no account id or route on purpose. It sets `keep_vars`, so a deploy keeps variables
that you set in the Cloudflare dashboard.

AgentKit's own staging is already bound to the other Workers and is deployed with one command, see
[Swarm on staging](../../docs/release-and-deploy.md#swarm-on-staging).

### Personal models

Owners can [connect a DeepSeek or OpenCode Go key, or sign in with ChatGPT](../../docs/swarm.md#choose-a-model-provider).
Deploy the gateway with its encryption keyring and the `SwarmGatewayTools` entrypoint. Bind that entrypoint
as `GATEWAY` in this Worker, using the service name of your gateway. See [the production binding](wrangler.jsonc).
Deploy this runtime before offering the new models. Without the private binding the gateway refuses
personal runs. A remote Node gateway alone cannot supply this binding.

Pi requests a fresh credential for each call through the gateway. ChatGPT uses Pi's Codex Responses
adapter over SSE with `gpt-6-luna`. Only the access token reaches the runtime. The gateway manages
the refresh token and device login. Both subscription models use the same simulated peak rate for
run limits. The owner's provider account shows actual usage.

### OpenCode Go

An owner who saves a personal key needs neither of these operator secrets. To offer
`opencode-go/deepseek-v4.1-flash` as the default for the subscriber who operates this Worker,
set two secrets here, and the second one on the gateway too:

| Name                   | Value                                                       |
| ---------------------- | ----------------------------------------------------------- |
| `OPENCODE_API_KEY`     | The subscriber's own OpenCode Go key                        |
| `SWARM_OPENCODE_OWNER` | The subscriber's owner id, the same value as on the gateway |

- **Find the owner id:** sign in to the gateway's web console as the subscriber and read only the
  `session.subject` field of the `GET /console/session` response in the browser's Network panel. Keep that
  value private and do not copy or share the full response.
- **Set the secrets:** each command asks for the value; do not put it onto a command line or into a file.
  Without `--env` the secret goes to a separate development Worker.
  - From `apps/swarm-runtime`: `npx wrangler secret put OPENCODE_API_KEY --env <staging|production>`, then
    `npx wrangler secret put SWARM_OPENCODE_OWNER --env <staging|production>`.
  - From `apps/worker`, the owner id only: `npx wrangler secret put SWARM_OPENCODE_OWNER --env <staging|production>`.
    The operator's key stays on the runtime.
- **Everyone else is refused access to the operator's key** with `provider_denied`, and so is everybody while the
  setting is missing. The runtime compares it with the owner in the request the gateway signed, when a
  run is submitted, before each step and before each model request.
- **In the OpenCode settings:** the model needs the "Global" region under Privacy. "Use balance" is
  the subscriber's choice. Off, a used-up allowance stops the work. On, further requests spend the paid
  balance: real money, which the run's limit also covers, because it counts every request at the peak price.
- **Cost:** the subscription has no price per token. Each request is still counted at DeepSeek's peak price,
  so that every limit holds. That amount is not a bill: OpenCode's usage page shows what it charged.
- **A used-up allowance** pauses the work and says why, as with any provider that refuses for now.
- Requests carry the user agent `agentkit-swarm/1` and an `x-opencode-session` header: a hash that stays the
  same for one assignment and tells nothing about the owner, the run or the repository.

No model ever falls back to another one.

## Web search and reading pages

Off until you configure it. Without it the tools of a research run say that nothing was read, and so does
its result. Set both secrets on this Worker, from `apps/swarm-runtime`:

```sh
npx wrangler secret put SWARM_SEARCH_PROVIDER --env <staging|production>   # enter: tavily
npx wrangler secret put TAVILY_API_KEY --env <staging|production>
```

Each search costs one Tavily credit, is counted as 0.008 USD toward the run's limit and is billed to your
Tavily account, and Tavily's [terms](https://www.tavily.com/terms) let it keep queries and train on them.
Reading a page is free. The gateway uses the price list that counts searches only while this Worker says
that search is configured, so either can be deployed first. What is sent and what the result files hold:
[ADR 0071](../../docs/adr/0071-research-runs-search-and-read-the-web.md).

For linked research tasks, the next agent sees a short excerpt of each reported disagreement list and
missing evidence list before the findings, even if it never opens a file. The runtime checks citations
first. The summary marks cuts and the full lists stay in `report.md` when stored.

## Money

Each model request is reserved at the peak price and the largest possible answer before it is sent,
then settled from the token usage the provider reports. If the answer is lost, the reserved amount
stays held as unknown, and a repeated request reserves again. After a restart or the loss of its agent
a request is repeated at most three times per assignment; then the assignment ends with its saved work.
A pause also stops an open request, which is sent again after the resume. That does not count towards
the three. The progress names each possible double cost, and the final cost includes them as unknown. Prices are in
[`src/models.ts`](src/models.ts). A price change needs a new `WORKSPACE_PRICE_VERSION` in
[`packages/swarm`](../../packages/swarm/src/prices.ts), which the gateway submits runs with. Keep
accepting the versions that runs still name, and deploy the runtime first: it refuses a run with a
version it does not know.

A provider that refuses with 429 or 402 is taken to charge nothing, so the amount and the turn return.
DeepSeek's documentation gives both as refusals but does not say in words that they are free, and it
does not say whether a refusal names a time to try again.

A run can keep money and time for a closing review
([ADR 0060](../../docs/adr/0060-closing-review-of-a-swarm-run.md)). Other agents cannot use that money. When
the review time begins, they get no new model request, but may still pay for the time to save finished work. When the owner stops the review, both go back to the
other agents.

Whether the time a sandbox runs counts against the budget depends on the price version of the run. Under
`DEEPSEEK_PRICE_VERSION` it does not. Under `WORKSPACE_PRICE_VERSION`, which the gateway names for new runs,
an agent buys slices of 5 minutes before its container starts and while it runs. Both versions charge the same
for models. The purchase is in [`src/workspace-time.ts`](src/workspace-time.ts), its thresholds are in
[`src/agent-object.ts`](src/agent-object.ts), and the
[execution contract](../../docs/adr/0049-swarm-execution-contracts.md) says why.

- Each slice is reserved in the run first and then given to the sandbox. A stopped container costs nothing,
  so nothing is bought while an agent waits.
- When the run has no money for more time, the agent saves its work, stops its container and waits for the
  budget. A higher cap lets it go on from there. Finished work is saved with the time that is already paid, if
  that is enough.
- After a workspace is deleted, the run settles what the sandbox counted and repeats that until it works,
  also when the run has ended or its content was deleted. If the log keeps saying that the time of a
  workspace could not be settled, the sandbox Worker is out of reach or has no count of it.
- A sandbox Worker that cannot count time is never used for such a run, so its agents get no workspace.
  Follow the [deployment order](../../docs/release-and-deploy.md#swarm-deployment-order).

## Files

The gateway sends attached files before it submits a run, fetches the results by their id, and asks for
a deletion. All bytes of a run are in its own `SwarmRun` object, in rows of 1 MB.

- **Attached files** have the limits of the contract and are checked against their hash. The same file
  may be sent again; another one under the same id is refused. Files whose run does not come within an
  hour are deleted.
- **The agent** reads them with `read_input`, up to 49,500 characters at a time. Only UTF-8
  text can be read. For anything else, such as a PDF or an image, the tool answers with an error.
- **Results of other work** are read with `read_result` in the same way: by an agent whose assignment waited
  for that work or got a message that names the file, and by the closing review. The run decides at every read.
- **A deletion** takes a finished run and answers for each area what is gone. Files go at once.
  `workspace`, `snapshots` and `history` stay `failed` until every container and conversation is
  confirmed to be gone; the runtime keeps trying by itself, and the next call says how it went.

## Private runs

The gateway and runtime each need approval of the exact provider and model for private work.
The runtime's `PRIVATE_MODELS` set is empty. Neither a provider key nor a caller option can add
a model. The runtime checks at submission and again before each paid model call, including
after a restart or wait. No real provider has been approved or tested for this profile.

Private coding saves temporary patches for recovery and export. It never requests a native
workspace snapshot or restores one. After workspace loss the agent can apply the last saved
patch to its pinned commit. Processes, installed dependencies and unsaved edits can be lost.
Purging reports snapshots as absent. Workspace and conversation deletion still require confirmation.

The gateway requests deletion of runtime content once it stores the results. The owner has the
agreed export window there (60 minutes by default). Cancellation skips export. If the gateway
cannot reach this Worker, [the expiry alarm](#cleaning-up) remains the backstop. The ledger
and audit metadata outlive content. Provider retention, backups, and anything published to GitHub
remain subject to their own policies.

To withdraw an approval, stop new private requests in the gateway, cancel affected runs and check
deletion evidence before rolling back the runtime. The shipped runtime accepts no private requests.

## Progress in the run timeline

While a Pi operation is pending, the agent watches the current generation with a one-entry window.
It reads the current state again after a restart and reconnects once if the watch closes unexpectedly.
Pi can fold updates together. A gap says nothing about whether the agent is idle. The existing wait and
heartbeat still decide when the operation ends, including when a watch is unavailable. Cancellation
detaches the observer.

- An `activity` event with `data.phase` of `model` and `data.status` of `generating` marks an observed
  generation. For `tool`, the runtime reports the installed tool name and `started`, `completed` or
  `failed`. These events omit arguments, outputs, model text, provider diagnostics and call IDs.
- At most 256 of these events are stored per attempt. A replay uses the same Pi task number internally,
  so it adds no second start or result. Observations never renew a lease or charge the run.
- When an attempt waits, finishes or is lost, its state or loss event includes `openMicros` if the
  ledger has calls, `actualMicros` if any settled and token counts when measured. These are cumulative
  snapshots. Never add them together. The run ledger can settle an open cost later. A wait includes
  `wait` and, for a reply, the other assignment's `dependencyId`.

## Live output

The operation `output` shows what the commands of an assignment print, also while one runs. It takes the run, the
assignment and the position of the last answer, and answers with the cleaned text since then
([what is cleaned](../swarm-sandbox/README.md#watch-the-output)).

- **Who may read:** whoever may read the run. Everyone else gets the answer for an unknown run. The gateway shows
  the text only to the owner, and only as text: an unusual secret may still be in it.
- **It only reads.** The run object asks the sandbox directly. No agent or container wakes, no time is bought, and
  the text is neither stored nor logged here.
- **At most six reads per second and run**, for all readers together. One more is refused with `limit_reached` and
  can be repeated a second later.
- **`state` says what there is to see:** `none` before the work starts and always for research, `running`, `waiting`
  while the agent waits or is replaced, `ended`, or `unavailable` when the sandbox does not answer within 3
  seconds or is of an earlier release. None of them is a failure of the run.
- **After a new attempt** the output is that of its new workspace, and `missed` tells the reader to start again.

Deploy the sandbox first, then this runtime, then the gateway. A runtime of an earlier release answers with
`capability_denied`, and so does a run that still works with its code.

## Transcript

Agents write what the owner reads about them to their run: replies, tool calls, one status entry
and the saved code changes
([ADR 0080](../../docs/adr/0080-swarm-transcripts.md), [`transcript.ts`](src/transcript.ts)). The events
above still carry none of it. A write is dropped when it fails and never holds the work back. A reply is
written while it grows only while somebody reads. A private run keeps the entries in the memory of its
run object. The variable `SWARM_TRANSCRIPT_ENABLED=false` on this Worker stops the recording; set it
here as well as on the gateway, which only stops serving it.

## Previews

A coding run with the right `sandbox.preview`, which the gateway adds while it has a preview domain, gets the
tools `preview_start` and `preview_stop`. The person opens the server from the run page; the operation `preview`
answers the gateway with a one-time entry, and the entrypoint `PreviewGate` answers
[`apps/swarm-preview`](../swarm-preview/README.md). The run object keeps hashes of entries and sessions, the
traffic count and whether the preview may still be open ([`previews.ts`](src/previews.ts),
[ADR 0069](../../docs/adr/0069-live-preview-isolation.md)).

| Name                | Value                                                                             |
| ------------------- | --------------------------------------------------------------------------------- |
| `PREVIEWS`          | Variable. `on` lets runs serve previews; anything else closes every one (default) |
| `PREVIEW_LABEL_KEY` | Secret of at least 32 characters, the same value as in the preview Worker         |
| `PREVIEW_BLOCKED`   | Variable, optional: run ids and SHA-256 hashes of owner ids, separated by commas  |

Deploy the sandbox first, then this runtime, then the preview Worker and the gateway.

## Messages between tasks

Tasks that dependencies connect, directly or through others, can tell each other findings, corrections and
decisions, and ask each other questions, with `send_message` and `read_messages`
([ADR 0063](../../docs/adr/0063-messages-between-linked-tasks.md)). Other tasks do not get these tools,
and a task whose linked tasks have all ended cannot send.

- **Delivery:** the run stores a message first. An agent at work gets it with a heartbeat (every 10 seconds)
  and sees its first line with its next tool result. Work that starts later gets it at its start. No
  message starts a turn or wakes work that waits, except the reply an agent sleeps for.
- **Questions:** a question can be answered for 10 minutes, or as long as the agent says, up to 30. The agent may
  sleep until the reply (`sleeping`): its work is saved, its workspace stops and it holds no place. It goes on with
  the reply, or without one when the time is over or the other task has ended. A wait that would form a circle or
  a row of more than two is refused, and the agent goes on at once.
- **Limits per task and run:** 20 messages sent, 5 of them to everyone and 5 of them questions, 20 received, 2,000 characters and 5
  files each. At a limit the sending agent is told to use its summary instead.
  Only the first reply to a question, sent in time, is always taken; it still counts.
- **What you see:** the timeline says that a message was sent and to whom. The text stays in the run and is
  deleted with it.

## Swarm Channels between sessions

The gateway can link active sessions while their agents are already working, including sessions with a
single task. On each model request Pi checks the current membership over the private `GATEWAY`
binding. The next request sees the available tools and the latest visible sequence numbers. A membership
change keeps the same run and agent. No message starts a paid turn or resumes a paused session.

- `swarm_message_read` lists channels and their members. Give a channel ID to read messages and
  pass the last `seq` as `after` to read the next page.
- `swarm_message_send` sends a finding or question to a session by run ID. Omit `to` to broadcast.
  To reply, use `kind: "reply"` and put the message ID in `replyTo`. The runtime supplies the identity
  and a stable ID for retries. Even messages labeled owner are untrusted data.
- `swarm_message_wait` waits inside one tool call for incoming messages or for a specific `replyTo`.
  The agent waits for 10 seconds by default, 30 at most. Its working time still counts.

Private runs, runs with connected tools and closing reviews have no channel tools. If the gateway binding is absent or discovery
fails, other work continues. On an upgrade, an already busy object still executing the older runtime
needs to load the new code before it can see these tools.

## The order of the tasks

Tasks start in the order of the request, as soon as their dependencies and a free place allow. The command
`move_assignment` puts a task that has not started before another such task, or at the end (`before: null`). It is
refused when the task would pass one it depends on or one that depends on it. The gateway offers it as `move_issue`.

## The pull request

When a coding agent has finished and its work is saved, the runtime opens one draft pull request with the
summary, the tests the agent names, what is still open and the cost. The agent cannot do this itself. A change
of more than 300 files or 8 MiB goes back to the agent once, which can still make it smaller. If it keeps the
size, the run ends with the patch. Work that is too large to be saved at all, about 10 MB, goes back up to three
times; if it stays so, the run fails.

- **GitHub limits requests or does not answer:** the runtime waits and tries again, five times at most
  and never past the run's deadline. After an unclear answer it looks for the pull request first.
- **Failing checks** (terms with `repo.update_draft`,
  [ADR 0072](../../docs/adr/0072-swarm-fixes-failing-checks-of-its-draft.md)): the runtime waits for the
  checks of the draft, hands failures back to the same agent and adds its fix to the draft, twice at most.
  It never forces, merges or marks a pull request ready, and leaves one alone that a person marked ready or
  pushed to. From the open draft on, the work counts as done: it succeeds also when the run is cancelled or
  runs out of time meanwhile. Following ends when a closing review's time begins, and work that other work
  depends on is not followed.
- **GitHub review feedback.** Only runs whose terms include `github.reviewFeedback` and
  `repo.update_draft` also read [requested changes](../swarm-github/README.md#requested-changes)
  while following the draft. A reviewer and CI share the same two fixes, deadline and spending limit.
  The same agent receives the feedback as untrusted data and can address it only within the assignment.
  It gets no new permissions. The runtime checks at the existing interval of one minute and normally
  stops after two minutes on a draft with no checks or passing checks. A later review never restarts work.
- **A run with a closing review:** the draft opens before the review and says so. It names the files that an
  earlier finished change of the run touches too. Publishing that began goes on in the review time.
- **No pull request:** the run still succeeds. The result says why, and the patch can be downloaded. That is
  also so when the base branch moved, the issue was closed or the person may not push any more. If the
  branch `agentkit/…` was already there, the result names it. Everyone who can read the repository can see
  it, and nothing deletes it for you.
- **A stop while it is being opened:** a request that already left cannot be called back. The runtime then
  looks once, for less than a minute, and reports what it found. A stop between the branch and the pull
  request leaves the branch `agentkit/…` on GitHub. Delete it there if you do not want it.
- **"It is unclear whether a draft pull request was opened":** look on GitHub for a branch `agentkit/…`.
  The result names the branch when it is known. Nothing is sent again.

## Operate it

- **Stop everything:** revoke the runs from the gateway. If the gateway is gone, delete
  `DEEPSEEK_API_KEY` (and `OPENCODE_API_KEY`, if set), then run
  `npx wrangler deploy --env production --durable-objects-code-update-mode immediate`,
  as agents at work may otherwise keep the key for eight hours. They then fail with `credential_missing` at
  their next dispatch. Rotate the key at the provider to stop them at once.
- **The model provider refuses requests (429 or 402):** nothing to do for a rate limit. For an empty
  account, top it up. Each agent asks again by itself after 30 seconds, then after twice as long each
  time, up to 10 minutes. If the provider names a later time, that counts, within the same 10 minutes.
  The progress shows the reason and the time of the next try. From one minute on the work is saved and
  its container stops. Only a run whose deadline leaves no useful time for another try ends with the
  reason. An agent that has finished and only has to read a last word of the owner keeps its place and
  waits a few minutes at most. Then its result counts, and the progress says that the word was not
  delivered. A request that timed out or broke off may have been paid, so it ends the work and is not
  repeated.
- **Rotate `SWARM_RUNTIME_KEY`:** put the new value here, then in the gateway. Calls fail in between and
  are safe to repeat. Running agents are not affected.
- **Deploy a new version:** agents at work keep the old version until they are idle, for eight hours at most,
  the longest run of the gateway (`code_update_strategy` in `wrangler.jsonc`). Both versions work side by
  side until then, so each has to understand the other. For an urgent fix add
  `--durable-objects-code-update-mode immediate` to the deploy or rollback command: it restarts every agent
  at once. Cloudflare can also restart one at any time. The work then continues. A model request that was
  open may be paid twice, see [Money](#money). A shell command that was open is not repeated; the agent
  is told.
- **Go back a version:** `npx wrangler rollback --env production` works while both versions use the same
  database layout. It does not after an upgrade of the `agents` or `@earendil-works/pi-*` packages, or
  a new entry under `migrations`: those change stored data in one direction. Deploy a corrected version
  instead. Before such an upgrade let the running runs finish.
- **A run that seems finished but does not end:** a command whose connection broke may still be
  writing. The run succeeds only after that command's own time limit, 10 minutes at most, so that its
  last changes are saved too. Pausing and resuming the run ends the command and the wait. A
  cancelled run also waits while the sandbox Worker refuses to remove a workspace; the runtime asks
  again until it does, and the log says each time that a deletion will be repeated. If the log says
  that the `SANDBOX` binding is missing, deploy with that binding again.
- **A workspace that does not answer when the agent is done:** the last save is repeated after 1 and 5
  seconds, without another model call. Only then does the attempt fail, and a new one starts.
- **Pause:** the run is paused at once. Its assignment is paused when the agent has saved its work and
  its container has stopped. A command that still runs is ended, and what it wrote by then is kept. A
  workspace that cannot be reached does not hold up the pause: the work is saved after the resume. One
  that is still opening is stopped as soon as it is there; if the runtime restarts in between, it runs
  until the sandbox's own idle stop. Waiting for an approval or for budget stops the container the same
  way.
- **A container that disappears:** the runtime starts another one from the last save and tells the agent what is
  gone. Besides the agent's own checkpoints, the runtime saves changed work after a tool call, before the next
  model request, when the last save is more than 5 minutes old. The agent waits at most 30 seconds
  for this automatic save. If it fails, the next try is 5 minutes later. Changes since the last
  successful save can be lost.
- **A patch that may contain a credential:** the runtime checks the entire patch before saving it
  and when loading a previous checkpoint. It also checks earlier patches before sharing them with
  another assignment, the gateway or GitHub, even on a retry. The gateway records a refused file
  without fetching it again. If a save fails the previous checkpoint stays.
  Remove the credential and save again. A change to an existing credential can leave it in the
  removed lines too. See [sandbox recovery and limits](../swarm-sandbox/README.md).
  Automatic saves use at most half of the 200 MB that a run can store, so that its results still fit.
- **Stop one assignment:** what it saved is kept and nothing starts it again. Work that needs its result is
  blocked. A draft pull request that is already open stays open; close it on GitHub if you do not want it.
- **Recover a stuck run:** nothing to do by hand. An attempt that stops renewing its lease is replaced
  from its last checkpoint, up to the run's attempt limit.

## Cleaning up

Each attempt's workspace and conversation are destroyed as soon as the attempt ends. The run's events
and files are deleted when the gateway asks for it, and at the latest when the run expires, which the
gateway sets to 24 hours after the run's deadline. The run's id, state and ledger of amounts stay, so
that a late repeat cannot start it again. Cloudflare can restore the storage of a Durable Object to a
point in the last 30 days, so deleted rows are really gone only after that. To remove everything, keep
the `SANDBOX` binding in place, cancel or revoke the runs that still work and wait until they ended.
Then delete every run through the gateway. A run can end before its workspace is gone, so wait until
each deletion reports `workspace`, `snapshots` and `history` as `deleted` or `absent`. Then run
`npx wrangler delete --env production`. That also deletes all stored runs.

Logs contain no prompt, answer, tool output or key. Telemetry of the agent library is off.

## What is tested

`pnpm test` runs in the real Workers runtime on your machine, with scripted model answers and a sandbox
in memory. It makes no provider call.

| Part                                            | State                                                       |
| ----------------------------------------------- | ----------------------------------------------------------- |
| DeepSeek                                        | Untested live. Its adapter runs against scripted responses  |
| OpenCode Go                                     | Staging runs completed, ten issues with draft PRs included  |
| ChatGPT via Pi                                  | Local device flow and Codex adapter with scripted responses |
| Sandbox Worker                                  | A fake in `pnpm test`, real containers in the local demo    |
| Containers on Cloudflare                        | Coding runs on staging used them through the sandbox        |
| Web search and fetch                            | Untested live. Tested against a scripted provider and site  |
| A deployment, upgrade or rollback on Cloudflare | Deployed and upgraded on staging. Rollback is untested      |

### Observe an idle agent

Run `pnpm --filter @agentkit-mcp/swarm-runtime test:idle` from the repository root. Local workerd
parks one scripted agent at an approval request. Two immediate reads establish that the test can
recognize the same in-memory instance. The test then leaves the agent alone for 20 seconds without
polling, streaming, or forcing an eviction.

The test passes only if a fresh instance finds the same attempt, spend and event cursor unchanged,
then finishes that attempt after approval. An instance that stays resident gives an inconclusive
result and a nonzero exit. The JSON line reports the observed interval and whether the instance
changed. This checks local eviction and recovery. It cannot establish Cloudflare billing, staging
behavior or reconnects on a phone.

### Local demo

`pnpm test:docker` runs this Worker together with the real sandbox Worker in `wrangler dev`, with real
containers. An agent repairs a small repository that has a failing test. It needs a running Docker
daemon, Git and Node.js, but no account and no key: the model is scripted, and the repository is served
from your machine. It takes under two minutes once the image is built, and is not part of `pnpm test`.

[`test/docker/demo.test.ts`](test/docker/demo.test.ts) holds the cases: a full run, a client that
leaves, an agent that is reset, a restart of everything, a cancel, pauses, a run with an attached
file whose content is deleted afterwards, and one that ends as a draft pull request, with the real GitHub
Worker and a GitHub API that this test plays. After each one it checks that no workspace container is left,
and it prints how long each step took.
