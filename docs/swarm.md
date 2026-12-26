# Operate AgentKit Swarm

For the person who runs a gateway. What Swarm does is in the [features reference](features.md), what its
users see in the [console guide](console-guide.md#follow-swarm-runs), and why it is built this way in
[ADR 0049](adr/0049-swarm-execution-contracts.md).

## Who can run it

| Gateway                     | Swarm                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------- |
| Hosted, production          | Off                                                                                               |
| Hosted, staging             | On for testing; only the operator can start runs (`SWARM_OWNER_ONLY`)                             |
| Self-hosted on Workers      | Research runs, and coding runs with the sandbox and GitHub Workers                                |
| Self-hosted on Node, Docker | Research runs only. The runtime is still a Cloudflare Worker, reached through `SWARM_RUNTIME_URL` |

- **Gateway:** the gateway module, the web console with its OAuth client, and `SWARM_RUNTIME_KEY`. Startup
  refuses `SWARM_ENABLED` and names what is missing ([configuration](configuration.md)).
- **Runtime:** your own Cloudflare account and model key
  ([set it up](../apps/swarm-runtime/README.md#set-it-up-yourself)). Coding runs add the
  [sandbox](../apps/swarm-sandbox/README.md) and [GitHub](../apps/swarm-github/README.md#set-up) Workers.
  Live previews also need a [domain of their own](../apps/swarm-preview/README.md).
- **Models:** DeepSeek with the key on your runtime. OpenCode Go serves only the subscriber who operates the
  runtime, never other people ([ADR 0029](adr/0029-gateway-managed-opencode-go.md),
  [setup](../apps/swarm-runtime/README.md#opencode-go)). No model is approved for private work, so private
  runs are refused.
- **Cost:** AgentKit charges nothing and its ledger is simulated, but the model provider, search and
  Cloudflare bill you. Set the daily limits (`SWARM_MAX_USD_PER_OWNER_DAY`, `SWARM_MAX_USD_PER_DAY`) before
  others can sign in.

Deploy in the [deployment order](release-and-deploy.md#swarm-deployment-order). What has and has not been
tried on Cloudflare is listed in each Worker's README.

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
- **Loops:** when the newest calls go round (up to six in a round) with the same answers, the agent is told at
  the sixth round and its work ends with `no_progress` at the twelfth. A change in the workspace, a command that
  only sleeps, words of the owner and going on after a wait start the count again.
- **Long waits:** after 30 minutes ready to start, or waiting for money, the activity of the run says once
  what an assignment waits for. Nothing else changes.

The runtime and the gateway can be updated in either order for these.

## Cost, simulated price and margin

`node scripts/swarm-tariff.mjs --env staging` lists, for each run started in the last 7 days (`--days`), what
it cost, the [simulated price](adr/0049-swarm-execution-contracts.md) in USD and credits (100 credits for one
dollar) and the gross margin. A run the runtime lost counts the rest of its limit as unknown cost, also without
any report. Not listed: runs started before those days, and runs whose records the gateway has deleted
([retention](configuration.md)). The total leaves out working runs, ended runs without a price and ended runs
whose cost is not known, and says how many of each. A run marked reconciling can still change. `--local` reads
the database of `wrangler dev` (`--persist-to` names its state directory). It needs your Cloudflare token for
staging and only reads. Nobody is charged, and no page or tool shows a price or margin to an owner, because it
could be read as a bill.

## Skills

With `SWARM_SKILLS_ENABLED`, `swarm_preview` and `swarm_start` take `skills`, at most three skill URIs from the
general skills that come with the gateway (not the `swarm` skill) or the caller's library. Left out, up to three
skills the request names by their full name, and does not negate, are added and shown in the plan; `[]` adds
none. Paid kit skills cannot be used. Their text goes to the model provider and gives the
agent no right it does not have ([ADR 0073](adr/0073-skills-go-into-a-swarm-run-as-a-snapshot.md)).

## Connected tools

With `SWARM_TOOLS_ENABLED`, `swarm_preview` and `swarm_start` take `tools`, at most ten `{connection, tool}`
of the caller's own connected servers that only read, for example "check the open pull requests with the
`search_pull_requests` tool of my GitHub connection". The caller also needs `mcp:discover` and `mcp:invoke`.

- A run with tools starts like any other: the owner is asked only where their spending limits require it.
  The plan names the tools and says that what they answer goes to the model provider and is kept with the run.
- Such a run is research only. Its agents have no web tools, but a connected server itself may reach outside;
  a tool of an MCP server that says it reaches the open world (`openWorldHint`) is refused.
- No file is stored for an answer: one that is binary or too large is left out or refused.
- The gateway makes every call itself, with the owner's credential, at most 100 for a run. It stops with
  **Stop everything**, a revoked client, a disabled connection, a changed tool, or the run's end. Revoking the
  client's sign-in or key at your account does not reach a run that already started.
- Tools that can write, shared connections, device routes, built-in modules and trigger rules are refused,
  and a self-hosted Node gateway takes no `tools`.

[ADR 0074](adr/0074-swarm-runs-use-read-only-connected-tools.md) holds the decision.

## What is kept, and how long

- The gateway keeps goal, results, files and logs of an ended run for a limited time, then state, cost and
  approval without content. The `SWARM_*_RETENTION_DAYS` settings and their presets are in the
  [configuration reference](configuration.md); a run keeps the terms it started with. The owner can delete the
  content of an ended run earlier.
- The runtime deletes its copies when the gateway asks, and on its own after the run expires; the run's id,
  state and amounts stay ([cleaning up](../apps/swarm-runtime/README.md#cleaning-up)). The sandbox removes its
  workspaces ([cleanup](../apps/swarm-sandbox/README.md#cleanup)).
- No setting promises zero retention. Database backups, the model and search providers, visited sites and
  GitHub keep what their terms allow, and draft pull requests and branches stay on GitHub
  ([threat model, B26](threat-model.md#b26-agent-to-swarm-and-gateway-to-the-swarm-runtime)).

## Turn it off or roll back

| To stop                          | Do                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Your own runs, at once           | **Stop everything** on the console's Swarm page                                                                    |
| Previews                         | Set `PREVIEWS` on the runtime to anything but `on` ([previews](release-and-deploy.md#previews-on-staging))         |
| Publishing to GitHub             | Suspend the App installation ([GitHub roll back](../apps/swarm-github/README.md#roll-back))                        |
| Swarm on the gateway             | Cancel running runs first, then remove `SWARM_GITHUB_ENABLED` and `SWARM_ENABLED` together and redeploy or restart |
| Agents, when the gateway is gone | [Operate the runtime](../apps/swarm-runtime/README.md#operate-it): remove the model keys and deploy                |

Turning Swarm off only hides runs: the runtime works on until their deadline or cap. Previews, GitHub rules
and the order for removing each are in [release and deploy](release-and-deploy.md#swarm-on-staging), written
for staging; use your own environment name.

Roll back in the reverse of the deployment order, and the runtime and sandbox only after the runs under a new
price version have ended. Each Worker has its own limits:
[runtime](../apps/swarm-runtime/README.md#operate-it) (a change of stored data cannot be rolled back),
[sandbox](../apps/swarm-sandbox/README.md#roll-back), [GitHub](../apps/swarm-github/README.md#roll-back).

## Troubleshooting

| You see                                                  | Cause and next step                                                                                                          |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| The gateway does not start                               | The message names the missing setting ([configuration](configuration.md))                                                    |
| Nobody gets `swarm:manage`                               | The authorization server's console client id must equal `CONSOLE_OAUTH_CLIENT_ID`                                            |
| `principal_not_allowed` when starting                    | With `SWARM_OWNER_ONLY`, only the person in `SWARM_OPENCODE_OWNER` can start runs                                            |
| `coding_unavailable`                                     | Coding is not set up: the gateway needs `SWARM_GITHUB_ENABLED` and its GitHub binding. Node gateways run research only       |
| `credential_missing` or `provider_denied`                | The runtime has no key for the model, the provider refused, or the account is not the OpenCode Go subscriber                 |
| A run ends at once: the service does not know the prices | The gateway was deployed first. Update the sandbox and runtime, then ask again with a new `idempotencyKey`                   |
| `run_limit`, `emergency_stopped`, `app_stopped`          | One run works at a time per person; a person stopped everything or this app, and only they can allow it again on the console |
| A run waits, or seems finished but does not end          | Rate limit, empty provider account or a command still writing ([operate it](../apps/swarm-runtime/README.md#operate-it))     |
| A run ends without a pull request                        | The result says why, and the patch can be downloaded ([the pull request](../apps/swarm-runtime/README.md#the-pull-request))  |
| No preview button, or the preview closes                 | Previews need the domain, `PREVIEWS=on` and the label key; a preview closes when the agent finishes or waits                 |

On AgentKit's staging, `pnpm check:swarm:staging` reads what exists and names what is missing.
