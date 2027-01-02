# Operate AgentKit Swarm

For the person who runs a gateway. What Swarm does is in the [features reference](features.md), what its
users see in the [console guide](console-guide.md#follow-swarm-runs), and why it is built this way in
[ADR 0049](adr/0049-swarm-execution-contracts.md).

## Who can run it

| Gateway                     | Swarm                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| Hosted, production          | On after protected deploy. Starts require a model. GitHub work requires a production App.         |
| Hosted, staging             | On for testing; only the operator can start runs (`SWARM_OWNER_ONLY`)                             |
| Self-hosted on Workers      | Research runs, and coding runs with the sandbox and GitHub Workers                                |
| Self-hosted on Node, Docker | Research runs only. The runtime is still a Cloudflare Worker, reached through `SWARM_RUNTIME_URL` |

- **Gateway:** the gateway module, the web console with its OAuth client, and `SWARM_RUNTIME_KEY`. Startup
  refuses `SWARM_ENABLED` and names what is missing ([configuration](configuration.md)).
- **Runtime:** your own Cloudflare account and a configured model
  ([set it up](../apps/swarm-runtime/README.md#set-it-up-yourself)). Coding runs add the
  [sandbox](../apps/swarm-sandbox/README.md) and [GitHub](../apps/swarm-github/README.md#set-up) Workers.
  Live previews also need a [domain of their own](../apps/swarm-preview/README.md).
- **Models:** owners can [connect their own provider](#choose-a-model-provider). The runtime's optional
  OpenCode Go key is reserved for its [configured subscriber](../apps/swarm-runtime/README.md#opencode-go).
  No model is approved for private work, so private runs are refused.
- **Cost:** AgentKit charges nothing and its ledger is simulated, but the model provider, search and
  Cloudflare bill you. Set the daily limits (`SWARM_MAX_USD_PER_OWNER_DAY`, `SWARM_MAX_USD_PER_DAY`) before
  others can sign in.

Deploy in the [deployment order](release-and-deploy.md#swarm-deployment-order). What has and has not been
tried on Cloudflare is listed in each Worker's README.

For coding assignments, see [Verify a Swarm patch](swarm-verification.md) for supported stacks,
verification outcomes, troubleshooting in English and Vietnamese, and rollback.

## Choose a model provider

Open **Console → Swarm → Model providers** with the console's own `swarm:manage` grant.
Sign in again if the session predates Swarm. A successful connection selects the provider
for new runs, including automated runs. Use an account you own and check its usage terms.

| Personal connection | Model                 | How to connect                                                                                                                                   |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| DeepSeek            | `deepseek-flash`      | Enter your API key and choose **Verify and use DeepSeek**.                                                                                       |
| OpenCode Go         | `deepseek-v4.1-flash` | Enter your own `OPENCODE_API_KEY` and choose **Verify and use OpenCode Go**. The operator's owner setting applies only to the runtime key.       |
| ChatGPT             | `gpt-6-luna`          | Choose **Sign in with ChatGPT** and enter the one-time code on OpenAI's device login page. Keep the Swarm tab open until it shows **Connected**. |

The ChatGPT device code expires after 15 minutes. If the code is refused, check
[device code login in ChatGPT security settings or workspace permissions](https://developers.openai.com/codex/auth/).
Swarm refreshes access as needed. Choose **Reconnect ChatGPT** if access expires or is revoked.
**Disconnect ChatGPT** deletes the saved tokens and cancels any pending sign-in on the gateway.

Key verification reads the model list or usage without generating text. A connection check
cannot guarantee model availability or sufficient credit. Runs consume the selected account's
allowance and may incur charges. Swarm counts both subscriptions at DeepSeek's peak rate for
its simulated spending limits. Check the provider's usage page for actual charges.

Choose **Use gateway default** to restore the deployment preset for new work. Stop active runs
before replacing or deleting credentials, since they lose access on the next call. The gateway
encrypts keys and tokens and never displays them. Personal runs require the
[private gateway binding](../apps/swarm-runtime/README.md#personal-models).
See [ADR 0076](adr/0076-personal-swarm-models.md).

## When GitHub access ends

With `SWARM_GITHUB_ENABLED`, [configure the App webhook](../apps/swarm-github/README.md#set-up) to
receive signed notices of suspension, uninstallation and repository removal. This works even with
issue triggers off. Without the webhook, a running agent can keep working until its next access check.

The gateway asks the runtime to stop affected runs, denies their open spending requests and revokes
their trigger rules. It retries a missed stop on the next status check or scheduled pass. Existing drafts
stay on GitHub. If GitHub switches from all repositories to a selection without listing removals, only
grants GitHub confirms survive. A reinstatement never reopens a rule or restarts a run.

Check **Recent deliveries** on the App and redeliver failures. A signed notice gets a 202 even when no
work is affected. The audit event `swarm.github.access_lost` gives the reason without repository names.
This path has been tested with simulated deliveries only.

## Limit spending on a GitHub repository

On the account page, enter the GitHub name, for example `acme/shop`. The page can verify the
repository when `GET /swarm/limits` returns `repositoryLookup: true`. With that page's token,
`POST /swarm/limits/resolve` accepts `{"repository":"acme/shop"}` and returns the canonical name
and numeric `repositoryId`. Connect GitHub on the console first if prompted. The check reads no
issue and starts no run. Verify the name again before saving and check that the ID still matches.
For a project, verify each of the 2–20 repositories and send the distinct IDs as `projectRepositoryIds`.

Use the numeric `terms.repository.repositoryId` from a preview. The owner's console can send
`POST /swarm/limits/lower` with, for example, `{"repositoryId":7001,"perDayMicros":2000000}`
for 2 USD per UTC day. Add `perRunMicros` or `perMonthMicros` for the other periods. Only the trusted
account page can raise or remove these limits. See the [authorization rules](auth-contract.md).

The same limit follows a rename and covers all apps and issue triggers of that owner. While any
repository limit is set, coding requires GitHub to verify the target. A single
approval cannot lift it. A smaller limit leaves existing holds in place, so cancel an active run
if it must stop now. The ledger keeps the repository ID on the first hold after records expire.
Migration 0084 adds that ID for runs still on file. Earlier deleted records cannot be attributed.

Before rolling back to a gateway without repository limits, stop new starts for affected owners and
cancel work that must stop. Leave the added table and ledger column in place. The older gateway
ignores them, so keep starts stopped until a gateway that enforces the limits is back.

## Limit automatic starts from GitHub

When [GitHub issue triggers](adr/0070-github-events-start-swarm-runs.md) are enabled, open **Swarm →
Work from GitHub** on the owner's console. Set a limit for each run and each day. Optionally add a
monthly limit. With that limit, **Check what it would do** shows this month's reservations. Only the
owner can turn the rule on. The same dry run through `POST /swarm/triggers` accepts, for example,
`{"repository":"acme/app","perRunMicros":1000000,"perDayMicros":3000000,"perMonthMicros":10000000}`.
Omit `perMonthMicros` to leave the rule without its own monthly limit. Account, app, repository and
operator limits still apply.

Each accepted start counts its full cap against the UTC day and calendar month of the reservation.
Cancelling, spending less, removing the run or replacing the rule for the same owner and repository ID
does not restore this allowance. A triggered run's cap cannot be raised. The console records
`month_limit` if another full run would exceed the rule's monthly limit. The issue comment, if enabled,
only says that a spending limit prevented the start. Amounts are simulated.

Migration 0085 leaves existing rules without a monthly limit. Earlier reservations already deleted
cannot be reconstructed. Before rolling back to an older gateway, disable issue starts and end active
triggered runs. Keep starts disabled until the gateway enforces both limits again.

## Review after reconnecting

Ask `swarm_status` for a single run or `swarm_result` for the finished work. Hosts with MCP Apps can
show a read-only view. Open the details to compare metered usage with the simulated charge, which
stops at the run limit. Reserved and unconfirmed amounts are separate. Older results without a charge
show an estimate based on metered usage. AgentKit charges nothing.

Both tools return the same JSON as text and structured data. When the gateway has a trusted Console
origin, a successful read of one run includes `runUrl`. Open it and sign in as the owner to review that
run. The link carries no token or approval. A recent-runs list or failed read omits it.

The Console run inbox uses the signed-in owner's stored runs. Check decisions and blocked work first,
then open the final results. The updates filter hides a result only after this tab has displayed the
current revision. A changed cost or another device brings it back. This tab keeps no run details in
browser storage. The inbox does not send a push notification.

### Download a report for AK Render

Open a finished run in the Console. Under **Result**, choose **Download report (JSON)**.
The Console checks access and availability again, then saves `swarm-report.json` on your device.
It includes assignment counts by status, draft PRs opened and outputs available at download time.
The closing review counts as an assignment when present. Expired or deleted results cannot be exported.

The Console sends nothing to AK Render. To create a visual report, import the JSON as a Page Spec in
AK Render, validate it and choose whether to render it. The export omits names, links, run content
and costs. Keep the original Markdown, patches and test evidence for review. Downloaded copies remain
on your device when the run is deleted.

## Swarm Channels

To link two running sessions, open **Swarm → Session channels** on a session, select the other
one and choose **Link sessions**. The Console can link sessions from different apps of the same
owner. It can also show the history, send a message and unlink a session. Use the same existing
session IDs. Files, logs, steering and the task graph remain separate.

For MCP, use the same app and grant that started both sessions. Choose sessions with
`swarm_status`. The five tools also have one REST route, `POST /api/v1/swarm/channels`.
For REST include the action below. For MCP omit `action`.

| MCP tool               | Action   | Arguments                                                                                                                                                                                                |
| ---------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `swarm_channel_create` | `create` | `name`, two or more distinct `runIds` and a fresh `requestId`. Keep the returned `channels[0].channelId`.                                                                                                |
| `swarm_channel_link`   | `link`   | `channelId` and `runId`. Add `unlink: true` to remove a session.                                                                                                                                         |
| `swarm_message_send`   | `send`   | `runId`, `channelId`, `requestId` and `text`. Set `to` to one session ID or omit it for broadcast. Use `kind` of `finding`, `question` or `reply`. Use the original message ID in `replyTo` for a reply. |
| `swarm_message_read`   | `read`   | `runId` lists channels. Add `channelId` to read up to 100 messages and pass the last `seq` as `after` to continue.                                                                                       |
| `swarm_message_wait`   | `wait`   | `runId` and `channelId`, optionally `after`, `replyTo` and `timeoutMs`. Default 5 seconds, maximum 10. A timeout means no matching message was seen.                                                     |

The owner or app can inspect the channel, including direct messages. A public send is labeled
`owner` or `client`. Only the runtime speaks as an agent. To broadcast, omit both `to` and
`replyTo`. Empty addresses are rejected. For a lost response, repeat the same
request ID and content. Each sender in each channel can send 20 messages including 5 questions
and 5 broadcasts, at most 2,000 characters each. A channel has up to 8 members and 32 distinct
sessions over its lifetime. Each owner can retain 100 channels. A new membership sees future
messages only. The first participant's content purge deletes the entire channel, even after unlink.

Check `replyAllowed` on each message before offering a reply. The gateway checks again when
you send. A reply cannot reach a previous membership after the sender leaves and rejoins.
Changing membership in the Console disconnects the originating app, so new replies to that app
are refused. A retry with the same request ID can still recover an existing receipt while the
sender retains access. Pausing a session from the app or the Console suspends live messaging
for that session. The owner can still read retained history.

Use standard hosted runs on the same gateway without connected tools. Private runs and dedicated
Cloudflare deployments remain isolated. The hosted gateways allow two concurrent sessions per
owner. The self-hosted default is one. Check headroom in `swarm_preview`. For a two-session smoke
test, choose explicit small per-run caps within the available allowance. Without one, the first
run can reserve the whole daily allowance. Linking does not change a reservation.

Deploy the gateway and migration 0092, then the runtime with its private `GATEWAY` binding.
Respect the runtime deployer's active-run check. Verify both builds before testing. Link two
already active single-task runs and have one send a question and the other reply. Verify the
original IDs, a single reply on retry and loss of access after unlink. An older busy runtime
object must load the new code before it can discover a channel. Messages do not wake sleeping,
paused or finished work. To roll back, drain the runtime and roll back the runtime then gateway.
Leave the additive tables and cleanup triggers in place. See [ADR 0077](adr/0077-swarm-channels.md).

## Optional G2 operating limits

The owner-only staging gateway opts in with `SWARM_G2_LIMITS_ENABLED=true`. It requires Swarm and the staging
issuer and resource URL. Leaving the flag unset preserves today's defaults. Check a fresh preview before
starting work.

| Limit                                                                           | Default | G2 trial |
| ------------------------------------------------------------------------------- | ------: | -------: |
| Simultaneous runs per owner (self-hosted default, hosted production allows two) |       1 |        2 |
| One assignment                                                                  | 2 hours |  2 hours |
| Team deadline                                                                   | 8 hours | 12 hours |
| Attempts per assignment, including the first                                    |       2 |        4 |

The trial keeps the existing issue limit, three active workers per team and all spending checks. It does
not extend a two-hour tool grant or authorize an automatic paid rerun. Previous approvals keep the agreed
limits. Turning it off blocks admission on larger terms. Cancel active work separately if it must stop.
The sandbox has a [separate setting for snapshot expiry](../apps/swarm-sandbox/README.md#native-snapshots).
Private work still cannot create native snapshots. Runtime records and owner file retention are unchanged.
Enabling the trial does not change evaluation deadlines or authorize promotion.

## Several issues in one run

`SWARM_ISSUES_PER_RUN` ([configuration](configuration.md)) opens it; why it works this way is in
[ADR 0065](adr/0065-several-issues-in-one-swarm-request.md).

- **Exact or at most:** a list runs whole or is refused. With `maxAssignments` the gateway takes what that
  number, the setting and the spending limit allow, and the plan, the approval and the start answer name the
  rest.
- **Smallest limit:** the closing review, a first model call and, for coding, one start of a workspace for
  each issue. A request below it is refused before anything is spent.
- **Agents at once:** at most three, and at most the number of pieces minus the longest chain of `after`, plus
  one. This is an upper bound: fewer may be able to work side by side. A single chain gets one.
- **Warnings:** the plan names issues whose quoted text mentions the same file, or a file and its test. The
  text is other people's and may be wrong or silent about files, so nothing is reordered.
  During delivery the runtime compares actual patches on the same repository and base. Check overlapping
  lines and insertions at the same position first. These are review warnings. Only a merge check
  can establish whether the changes conflict.
- **Loops:** when the newest calls go round (up to six in a round) with the same answers, the agent is told at
  the sixth round and its work ends with `no_progress` at the twelfth. A change in the workspace, a command that
  only sleeps, words of the owner and going on after a wait start the count again.
- **Long waits:** after 30 minutes ready to start, or waiting for money, the activity of the run says once
  what an assignment waits for. Nothing else changes.

The runtime and the gateway can be updated in either order for these.

## Cost, simulated price and margin

`node scripts/swarm-tariff.mjs --env staging` lists, for each run started in the last 7 days (`--days`), what
it cost, the [simulated price](adr/0049-swarm-execution-contracts.md) in USD and credits (100 credits for one
dollar) and the gross margin. Use `--local` for the database of `wrangler dev` (`--persist-to` names
its state directory). For staging the script needs a Cloudflare token. It only reads. Nobody is charged.
Only the operator sees this simulation.

The report compares the runtime's final cost with the simulated ledger. It checks that every entry belongs
to the run's owner and price version, the sequence has no gaps and the hold balances after corrections.
Retries of a hold must use the original price version. A runtime may report more than the cap or accept
less than a raised hold. The excess above the cap falls to the platform and unused funds are released.

Only reconciled runs with a known simulated price contribute to the total. The report explains exclusions.
For an unfinished settlement, let the scheduled pass run and check again. If amounts still disagree, check
the runtime result and ledger before drawing conclusions. A missing final report leaves the remaining
budget uncertain. The report makes no corrections. It omits runs started before the selected days and
records already deleted under [retention](configuration.md).

Model tokens include a separate cached input count. Measured workspace failures and costs over the cap
do not earn simulated revenue. Cancelling a run keeps its useful cost. By default network, storage and
Worker costs are unknown, so gross margin is an estimate. Fully loaded margin stays unknown until all
direct and allocated costs are measured for every priced run.

### Include infrastructure and allocated costs

Add `--costs` to read one JSON object from standard input. This only changes the operator report.
The local database accepts `fixture` data. Staging accepts only a `reconciled-export` supplied by the
operator. Keep each export in a private file. Never include owner names, prompts or payment details.

```sh
node scripts/swarm-tariff.mjs --local --costs < fixture.json
node scripts/swarm-tariff.mjs --env staging --costs < reconciled.json
```

This synthetic example matches a local run named `r1` with $0.01 of metered runtime cost.

```json
{
  "source": "fixture",
  "runs": [
    {
      "runId": "r1",
      "priceVersion": "2026-12-23",
      "meteredMicros": 10000,
      "infrastructure": { "network": 3000, "storage": 1000, "workers": 1000 },
      "allocated": { "paymentFeesMicros": 1000, "operationsMicros": 0, "supportMicros": 2000 }
    }
  ]
}
```

- Supply one row per covered run. The ID, price version and `meteredMicros` must match a finished,
  reconciled run in the selected period. Use the runtime’s settled cost before any cap. This figure
  checks the match and never adds to the cost. Duplicates and unmatched entries stop the report.
- Measure all amounts in whole millionths of a US dollar. Attribute each expense once. Keep model,
  workspace and tool costs in the ledger. Exclude Worker storage already counted under storage.
  Infrastructure reduces gross margin. Payment fees, operations and support reduce fully loaded
  contribution. Neither changes the simulated selling price or the user’s cap.
- Use null for an unknown expense and zero only when measured. The report lists unmeasured resources
  and the number of priced runs covered. Missing rows leave the aggregate fully loaded margin unknown.
  The operator verifies that each amount came from the declared source and covers the right run.
- Omit `--costs` to return to the default report. To roll back, use the previous script and matching
  package version. No database change is needed.

### Observed price range for delivered coding tasks

Operators can run `node scripts/swarm-cost-range.mjs < observations.json` offline. It reports the lowest
and highest simulated prices among delivered tasks, including all their attempts, in USD and credits.
Fewer than two deliveries give a null range. The counts include undelivered tasks separately. Delivery
does not establish acceptance. Keep these observations out of customer quotes and release decisions.

Use a [redacted export](../packages/swarm/src/cost-range.ts) of one independently checked coding series
with the same workload and configuration. Supply the Swarm arm only, with modeled charges already
calculated at the current workspace tariff factor. Include every task and attempt. Give the full
configuration one opaque `configurationId` and replace run and task IDs with stable aliases unique across
the series. Omit links, prompts, account details and review text. See the
[fixture](../packages/swarm/test/cost-range.test.ts) for the exact fields. The operator verifies the
export is complete. The script checks the model, price version, attempt sequence and both ledger totals.
It refuses mixed fixtures and observations, missing amounts, open costs and unverified or nonzero incidents.
Only aggregate results leave the script. To roll back, stop using it.

## Skills

With `SWARM_SKILLS_ENABLED`, `swarm_preview` and `swarm_start` take `skills`, at most three skill URIs from the
general skills that come with the gateway (not the `swarm` skill) or the caller's library (installed or uploaded, never one an agent wrote). Left out, up to three
skills the request names by their full name, and does not negate, are added and shown in the plan; `[]` adds
none. Paid kit content stays outside Swarm.

Omit `skills` on a hosted Pi run with `skills:read` to use AgentKit MCP automatically. Pi can
search and read built-in and installed library skills. It can also send short public keywords to
SkillX and read verified public Store guidance without installing it. The model sees the returned
guidance. A skill grants no extra permissions. Live access ends on expiry or stop and is unavailable
for triggers, delegated callers, connected-tool runs and dedicated Cloudflare deployments. Supply a
list of URIs for snapshots only or `[]` to turn off both paths
([ADR 0073](adr/0073-skills-go-into-a-swarm-run-as-a-snapshot.md)).

## Experimental coding features

Check the [trial guide](swarm-pi-trial.md) before enabling new features. A compatible deployment can
offer a signed `workspace` size and `fileReading: "text-v1"` for offline text extraction from approved uploads.
Preview the terms before starting. Both options require a matching runtime. Neither grants further network
or publication access. Omit them to use the existing defaults.

## Connected tools

With `SWARM_TOOLS_ENABLED`, `swarm_preview` and `swarm_start` take `tools`, by default at most ten `{connection, tool}`
of the caller's own connected servers that only read, for example "check the open pull requests with the
`search_pull_requests` tool of my GitHub connection". The caller also needs `mcp:discover` and `mcp:invoke`.

- With [expanded reads](swarm-pi-trial.md#connected-reads-and-drafts) enabled at both ends, a run that
  names 11–20 tools can make up to 300 connected calls. Lower overall tool limits still apply.
- A run with tools starts like any other: the owner is asked only where their spending limits require it.
  The plan names the tools and says that what they answer goes to the model provider and is kept with the run.
- A coding run with tools returns a patch for the owner to inspect. Each read must accept empty arguments.
  Preview the same work on a fresh checkout and send every returned `grantRef` at start. The grant binds the
  work, installation, repository and revision. A different goal, new commit or changed tool needs a new preview.
  No package downloads, live preview, automatic continuation or draft publication are available in this mode.
  See [ADR 0075](adr/0075-connected-coding-reads.md).
- Agents using connected tools have no web tools. A connected server itself may reach outside.
  a tool of an MCP server that says it reaches the open world (`openWorldHint`) is refused.
- For an API Vault REST operation, preview and start check the active environment. If it requires approval
  or denies the call, the gateway returns `tool_not_usable` before spending. The gateway checks again
  on every call, including calls made after a policy change.
- Preview returns a `grantRef` and `grantExpiresAt` for each eligible cloud API Vault operation and each coding read. Copy
  `connection`, `tool` and `grantRef` into `tools` at start and on retries. This pins the operation and its
  environment to the preview. The grant expires with the preview's access token or after two hours, whichever
  comes first. A pending spending request expires with it. A running agent can still use its other tools.
  A reference gives no extra access and never contains a credential. Research calls by name alone still
  resolve the current operation at start. Device leases and `akvault://` references cannot be used.
- No file is stored for an answer: one that is binary or too large is left out or refused.
- The gateway makes every call itself, with the owner's credential, by default at most 100 for a run. It stops with
  **Stop everything**, a revoked client, a disabled connection, a changed tool, or the run's end. Revoking the
  client's sign-in or key at your account does not reach a run that already started.
- Tools that can write, shared connections, device routes, built-in modules and trigger rules are refused,
  and a self-hosted Node gateway takes no `tools`.

[ADR 0074](adr/0074-swarm-runs-use-read-only-connected-tools.md) holds the decision.

## Watch what the agents say and do

The run page shows the replies of each agent, its tool calls with what went in and came out, its
checklist, how full its context is and what it changed. A reply appears as it is written while the page
is open. Only the owner reads it, never an app or an MCP tool. It is on by default;
`SWARM_TRANSCRIPT_ENABLED=false` on the gateway hides it, and on the Swarm runtime stops recording it.
Very long entries are cut and the oldest ones are dropped
when a task writes a lot. A private run keeps it in memory only, so it can be gone before the run ends.
Known kinds of secrets are removed, but an unusual one may show
([ADR 0080](adr/0080-swarm-transcripts.md)).

## What is kept, and how long

The transcript of a run is deleted with its other content, and nothing is added to it afterwards.

- The gateway keeps goal, results, files and logs of an ended run for a limited time, then state, cost and
  approval without content. The `SWARM_*_RETENTION_DAYS` settings and their presets are in the
  [configuration reference](configuration.md); a run keeps the terms it started with. The owner can delete the
  content of an ended run earlier.
- The runtime deletes its copies when the gateway asks, and on its own after the run expires; the run's id,
  state and amounts stay ([cleaning up](../apps/swarm-runtime/README.md#cleaning-up)). The sandbox removes its
  workspaces ([cleanup](../apps/swarm-sandbox/README.md#cleanup)).
- [Private runs](../apps/swarm-runtime/README.md#private-runs) take no native workspace snapshots.
  Recovery uses the last temporary patch. Completed results have the agreed export window and
  cancelled runs keep no results. No private model has been approved yet.
- The [internal operator stop](adr/0059-swarm-starts-within-limits.md#operator-stop-for-one-owner)
  has an optional [staging-only verifier](adr/0059-swarm-starts-within-limits.md#staging-operator-verification)
  and no production caller. Its receipts have no automatic expiry so a retry cannot restore
  an old stop. They contain only owner, operator and request IDs, version, reason code and timestamps.
  Security audit entries follow the gateway's usual retention. Neither record stores the proof.
- No setting promises zero retention. Database backups, the model and search providers, visited sites and
  GitHub keep what their terms allow, and draft pull requests and branches stay on GitHub
  ([threat model, B26](threat-model.md#b26-agent-to-swarm-and-gateway-to-the-swarm-runtime)).

## Turn it off or roll back

| To stop                          | Do                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Your own runs, at once           | **Stop everything** on the console's Swarm page                                                                     |
| Previews                         | Set `PREVIEWS` on the runtime to anything but `on` ([previews](release-and-deploy.md#previews-on-staging))          |
| Publishing to GitHub             | Suspend the App installation ([GitHub roll back](../apps/swarm-github/README.md#roll-back))                         |
| Swarm on the gateway             | Cancel running runs first, then [remove all dependent settings](release-and-deploy.md#swarm-on-staging) and restart |
| Agents, when the gateway is gone | [Operate the runtime](../apps/swarm-runtime/README.md#operate-it): remove the model keys and deploy                 |

Turning Swarm off only hides runs: the runtime works on until their deadline or cap. Previews, GitHub rules
and the order for removing each are in [release and deploy](release-and-deploy.md#swarm-on-staging), written
for staging; use your own environment name.

Roll back in the reverse of the deployment order, and the runtime and sandbox only after the runs under a new
price version have ended. Each Worker has its own limits:
[runtime](../apps/swarm-runtime/README.md#operate-it) (a change of stored data cannot be rolled back),
[sandbox](../apps/swarm-sandbox/README.md#roll-back), [GitHub](../apps/swarm-github/README.md#roll-back).

Gateways before migration 0087 ignore operator stops. If any are active, block new Swarm starts
for those owners separately before rolling back and keep them blocked until enforcement returns.
Preserve the receipts and security audit records.

## When to stop or review the price

The signals come from [#255](https://github.com/bestagentkits/agentkit-mcp/issues/255) and
[#262](https://github.com/bestagentkits/agentkit-mcp/issues/262):

| Signal                                                                                                                                                                | Do                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Cross-owner leakage or another isolation failure, duplicate dispatch, budget bypass or overspend, duplicate charge, out-of-scope action, lost acknowledged checkpoint | Stop the rollout or expansion until it is resolved: steps below |
| Gross margin below 50%, sustained (#262 names no period)                                                                                                              | Review pricing and model fit                                    |
| A release gate is missed                                                                                                                                              | Do not roll out; attach the failure analysis to #255            |

The margins the gates ask for are higher than 50% and are written in the two issues. **Nothing charges money
yet:** the price is simulated, so there is no payment, refund or settlement to stop. The money at risk is what
the model provider, search and Cloudflare bill you, and a doubled model request can be billed twice
([Money](../apps/swarm-runtime/README.md#money)). Real settlement needs its own steps before it is turned on.

1. **See what runs and what it costs.** `node scripts/swarm-tariff.mjs --env staging` ([above](#cost-simulated-price-and-margin);
   `--days` widens it) lists working runs and the simulated margin. It reads only staging or `--local`.
   Compare the cost with the provider's usage page.
2. **Hold back new work.** Set `SWARM_OWNER_ONLY=true` (needs `SWARM_OPENCODE_OWNER`) so that only you can
   start runs, and lower `SWARM_MAX_USD_PER_DAY` and `SWARM_MAX_USD_PER_OWNER_DAY` (whole dollars, at least 1;
   runs that already started keep their limit). On AgentKit's gateways these are `vars` in
   `apps/worker/wrangler.jsonc`, changed by a reviewed merge and deploy; see [production readiness](release-and-deploy.md#swarm-on-production) for hosted dependencies.
3. **Turn off the part at fault**, if it is one. Unset the flag and deploy or restart the gateway
   ([configuration](configuration.md); order in [release and deploy](release-and-deploy.md#swarm-deployment-order)):

   | Flag                            | Runs that already started                                |
   | ------------------------------- | -------------------------------------------------------- |
   | `SWARM_TOOLS_ENABLED`           | Their further tool calls are refused                     |
   | `SWARM_SKILLS_ENABLED`          | Keep the skills they copied                              |
   | `SWARM_CI_FIX_ENABLED`          | Keep the right to fix their draft; cancel them to end it |
   | `SWARM_GITHUB_TRIGGERS_ENABLED` | Go on; GitHub events start nothing new                   |

   `SWARM_ISSUES_PER_RUN=1` limits new runs to one assignment. An adaptive request can still list several and start one.
4. **Let running runs end, or stop them.** A run works at most 2 hours, or 8 with several issues or research tasks. Their owners
   can cancel them in the console. For an isolation failure or runaway cost do not wait: see
   [turn it off](#turn-it-off-or-roll-back), and remove the model keys on the runtime
   ([Operate it](../apps/swarm-runtime/README.md#operate-it)) to stop everyone's agents. On staging, use
   `--env staging` for every command, including those in the runtime guide.
5. **Turn Swarm off last**, after the runs ended, because doing so hides them.

A new price or model is a code change: a price change needs a new price version and the runtime deployed first
([Money](../apps/swarm-runtime/README.md#money)).

## Troubleshooting

| You see                                                  | Cause and next step                                                                                                         |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| The gateway does not start                               | The message names the missing setting ([configuration](configuration.md))                                                   |
| Nobody gets `swarm:manage`                               | The authorization server's console client id must equal `CONSOLE_OAUTH_CLIENT_ID`                                           |
| `principal_not_allowed` when starting                    | With `SWARM_OWNER_ONLY`, only the person in `SWARM_OPENCODE_OWNER` can start runs                                           |
| `coding_unavailable`                                     | Coding is not set up: the gateway needs `SWARM_GITHUB_ENABLED` and its GitHub binding. Node gateways run research only      |
| `credential_missing` or `provider_denied`                | Check the selected key, reconnect ChatGPT or verify the owner setting for the runtime's OpenCode Go key                     |
| A run ends at once: the service does not know the prices | The gateway was deployed first. Update the sandbox and runtime, then ask again with a new `idempotencyKey`                  |
| `run_limit`, `emergency_stopped`, `app_stopped`          | Check concurrent slots in the preview. Only the owner can lift their stop on the console.                                   |
| A run waits, or seems finished but does not end          | Rate limit, empty provider account or a command still writing ([operate it](../apps/swarm-runtime/README.md#operate-it))    |
| A run ends without a pull request                        | The result says why, and the patch can be downloaded ([the pull request](../apps/swarm-runtime/README.md#the-pull-request)) |
| No preview button, or the preview closes                 | Previews need the domain, `PREVIEWS=on` and the label key; a preview closes when the agent finishes or waits                |

On AgentKit's staging, `pnpm check:swarm:staging` reads what exists and names what is missing.

## Measure paid beta cohorts

Use an approved observation window and a reconciled export when available. To check the calculation
locally, pipe a synthetic snapshot to the operator script.

```sh
echo '{"source":"fixture","start":0,"asOf":2678400000,"people":[]}' | node scripts/swarm-cohorts.mjs
```

The script reads one JSON object from standard input, writes aggregates only and makes no network calls.
The [input schema](../packages/swarm/src/cohort-report.ts) and [examples](../packages/swarm/test/cohort-report.test.ts)
use opaque IDs and UTC milliseconds. Never include contact details, prompts, payment credentials or
repository names. Use one row per person, task and purchase, including history before the window.
Task and purchase IDs must each be unique across the export. Resolve duplicates and reversals at the
source. A fixture demonstrates the calculation and cannot count toward a launch gate.

- Set `source` to `fixture` or `settled-export`. The first 30 days begin at `start`. Set `days` explicitly
  for an extended observation window. `asOf` is the exclusive end of known data. Report incomplete
  windows as provisional. A fraction with no eligible denominator is null.
- Exclude staff and bots. Activation is the first useful completed task. A paying customer has a settled
  customer purchase within the window with a positive amount left after reversals. Ignore promotional
  funding. Conversion counts activated people who also paid, divided by everyone activated.
- Time to first useful result starts at the first task attempt, including unsuccessful attempts.
  Report the median and p95 by nearest rank. Activations by channel use fixed categories. Omitted
  channels count as unknown.
- Among payers, count two distinct paid sessions for repeat usage and two distinct retained purchases for
  repeat funding. Count only customer-funded tasks marked paid by settlement. The task completion
  denominator includes unfinished paid tasks started in the window. A task must finish within the
  window to count as completed.
- D7 and D30 count an activated person who started work in that 24-hour interval after activation.
  Include the person only once the full interval has elapsed. Supply later follow-up even when the
  acquisition window has ended.
- Supply settled and reversed amounts in millionths of a US dollar as of the snapshot date. Deposits
  measure funding. Keep the technical gates and owner sign-off in
  [#262](https://github.com/bestagentkits/agentkit-mcp/issues/262) separate from these numbers.
  Extend observation if the sample is too small.

### Reconcile costs and outcomes offline

Use the same command with the optional task fields in the [schema](../packages/swarm/src/cohort-outcomes.ts).
An older snapshot still works. Each finished task may carry one `observations` object. Its `source`
must match the snapshot. Use `fixture` for any simulation. Only a reconciled managed export can supply
observations for a paid cohort. The operator verifies its completeness and allocates each cost once,
including retries and shared review work. The script cannot verify the origin of the figures.

- `outcomes.tasks` counts all customer tasks started in the window, including failed and unpaid work.
  `reported` counts rows with observations for work that also ended in that window. Use null for an
  unknown figure and zero only for a measured zero. Missing observations or work still open at the end
  leave affected totals and margins null.
- `earnedMicros` counts settled customer usage net of reversals. Exclude holds, funding and promotion
  credits. `directMicros` splits the cost of the model, sandbox, tools, network, storage and Workers.
  Include platform losses there and disclose their share in `platformPaidMicros`. Gross profit
  subtracts direct cost once. Fully loaded contribution also subtracts allocated payment fees, operations
  and support. Both percentages divide by earned usage revenue and are null without revenue.
- Count human `interventions` on each task. Record a cancelled task’s `cancellationReason` as
  `owner`, `budget`, `permission`, `timeout`, `other` or `unknown`. Omitted reasons count as unknown.
  Never include free text.
- Set `pullRequest` to `accepted` only for a confirmed useful completion. Use `not_accepted` for other
  work targeting a PR, `none` for unrelated work and null for an unknown outcome. Cost per accepted PR
  divides direct cost across all PR work by confirmed acceptances. It stays null when classification or
  PR costs are incomplete, or when no PR was accepted. See the [worked examples](../packages/swarm/test/cohort-report.test.ts).

The simulated tariff helper also accepts measured network, storage and Worker costs separately.
They affect estimated margins only. The staging ledger does not measure them. This workflow has no
payment, collection or deployment step. To roll back, remove the optional task fields and use the
previous script and its matching package.

## Check status questions in Vietnamese and English

The local surface tests build both prompts from the shipped Swarm skill and the actual tool
listing. They include all Swarm tools, even the ones that change a run. They check the
decision rule and never call a live provider by default.

For a supervised model check, use an approved OpenCode Go environment with `OPENCODE_API_KEY`
already configured and budget available. Run this single test outside CI.

```sh
SWARM_STATUS_PROBE=opencode-go pnpm --filter @agentkit-mcp/core exec vitest run test/swarm/swarm-surface.test.ts -t 'checks both languages with OpenCode Go' --reporter=default
```

Check that the live test actually ran. Each language gets one question and the same question
with a fixed empty result from a local gateway. The first reply must request only the recent
run list. After the empty list the model must answer without any tool call. The test closes its
client before querying the model and never dispatches a model's request. It reports token counts
only. It sends at most four requests to `deepseek-v4.1-flash` with a 1,024-token output ceiling
each. The first failure stops the check. Check provider usage before repeating it. This measures
tool selection, leaving answer quality and other client behavior for separate review.
