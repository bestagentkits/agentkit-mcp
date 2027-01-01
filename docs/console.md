# Web console

The web console is the gateway's browser UI for the people who run it: it reads the gateway's state
and makes the management changes listed below. It is off unless
`CONSOLE_ENABLED=true`. Why it is built this way is in
[ADR 0023](adr/0023-web-console-framework-and-session.md). Who may sign in and what each route
answers is in the [auth contract](auth-contract.md#web-console-console-console_enabled). The
threats and mitigations are under [B15](threat-model.md#b15-browser-to-the-web-console).
For operator workflows, start with the [English user guide](console-guide.md) or
[Vietnamese user guide](console-guide.vi.md); this page remains the source-navigation and page
matrix reference.

## Where things live

| Concern                                | Source                                                                                                                                                                  |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Routes, CSP, session cookie, API proxy | [`packages/core/src/console/`](../packages/core/src/console/)                                                                                                           |
| Single-page app (Preact)               | [`packages/console/src/app/`](../packages/console/src/app/)                                                                                                             |
| Build into embedded assets             | [`packages/console/build.mjs`](../packages/console/build.mjs), output `packages/console/generated/console-assets.js` (not committed)                                    |
| Typed API routes the app calls         | [`packages/console/src/app/api.ts`](../packages/console/src/app/api.ts), checked against [`openapi.yaml`](openapi.yaml) by `packages/console/test/api-contract.test.ts` |
| Adapter wiring                         | `apps/worker/src/index.ts` (wrangler `build` runs the console build), `apps/node/src/gateway.ts` and `apps/node/build.mjs`                                              |
| Browser smoke test                     | [`scripts/console-smoke.mjs`](../scripts/console-smoke.mjs)                                                                                                             |

## Pages

Every page is a deep link under `/console`; filters are kept in the query string. The sidebar groups
them as Home, Needs you (`/console/approvals`), Sessions, Skills, Servers, Databases, API Vault, Activity and
Settings; `NAV` in `packages/console/src/app/app.tsx` owns that map. `/console/settings/permission`
holds the permission mode and the "Show all tools" switch.

| Path                                                       | Needs                                                 | Shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/console`                                                 | any console session                                   | Three first-run steps (connect an AI app, add a source, try it), status, version and environment, connection health, capabilities, pending approvals, recent audit, incidents                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/console/swarm` and `/swarm/{runId}`                      | `swarm:manage` from the console (`SWARM_ENABLED`)     | Sessions with conversation and steering, Cloudflare, model providers, the day's Swarm spend and the owner's limits, to set or lower (raising links to the account page); Swarm requests near a limit to approve or decline with their exact terms, approved ones not started yet, runs by need, one run with its tasks (plan of several issues, state, what each waits for, stopping one, cost, draft link), budget, polled timeline, output, the agents' replies and tool calls (unless `SWARM_TRANSCRIPT_ENABLED` is off), live output of a coding agent at work (unless `SWARM_LIVE_OUTPUT_ENABLED` is off), diffs and result; the files of a finished run (open text and diffs, download any), until when they stay, and deleting its content; older runs on request; pause, resume, stop, raise the limit of a run, stop one app and allow it again, stop everything; with `SWARM_GITHUB_ENABLED` connect, see and disconnect GitHub (`/swarm/github` is where GitHub and the agent's link lead). Absent, not locked, while the module is off |
| `/console/discover`                                        | `mcp:manage`                                          | Active official MCP Registry entries, transport filters and a detail view that can seed a custom connection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/console/skills/store`                                    | `mcp:manage`                                          | Public SkillX search and verified release details; install or update when `SKILL_LIBRARY_ENABLED` is on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `/console/skills/library`                                  | `mcp:manage`                                          | Skills, including purchased kits, shared Core skills and installed SkillX releases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/console/observability/audit`                             | `observability:read`                                  | Audit and log explorer with a record detail panel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `/console/observability/traces` and `/traces/{traceId}`    | `observability:read`                                  | Stored requests, and one trace as a waterfall with related audit records                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `/console/observability/telemetry`                         | `observability:read`                                  | OTLP collector and per-signal exporter health, local trace storage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/console/observability/health`                            | `observability:read`                                  | Health snapshot, Attention Inbox (acknowledge and resolve with `mcp:manage`), rule settings, recording counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/console/observability/diagnostics`                       | `observability:read`                                  | Shares naming you; with `mcp:manage` too, export audit records or traces (inline or as an artifact) and share a snapshot or revoke it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/console/connections`                                     | `mcp:manage`                                          | Connections, and the exposure profile: mode, hybrid limit and pinned tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/console/databases`, `/console/databases/new`             | `mcp:manage`                                          | One page per database: its tools with Try, the connection's actions, and schema, permissions and activity under Advanced ([setup and runner connections](databases.md)). Running a tool in the browser uses a separate MCP access token; `?engine=&name=` fills the add form without submitting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `/console/connections/new`                                 | `mcp:manage`                                          | Add one server with a review step, or import a client configuration with the server's preview                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/console/connections/{id}`                                | `mcp:manage`                                          | Health, test, refresh, quarantine, enable or disable, OAuth and renewal; tools with review, approve, quarantine, enable, disable, pin; resources and prompts; policies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `/console/tools`                                           | `mcp:manage`                                          | All tools across servers, with filters and schema/access preview                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/console/api-vault` and `/console/api-vault/{id}`         | `mcp:manage` (`API_VAULT_ENABLED`)                    | Add an API from its base URL or document with an optional key, edit, import and delete collections, manage endpoints and preview requests. Review operations and approve eligible changes, environments with set or remove credential (never shown), versions with diff and a previewed rollback, recent calls                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/console/approvals`                                       | `mcp:manage`                                          | Approvals by status with target, impact, expiry and bound definition; links to the trusted approval page                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `/console/subscriptions` and `/accounts/{id}`              | `subscriptions:manage` without quota scopes (flag on) | Open access requests (an interrupted disconnect stays listed until finished), pending and active device pairings (active ones revocable); accounts with alias, plan, groups, devices, remaining percentage (meter plus text), reset in local time and freshness; devices with link and reconnect; client grants with revoke; open quota alerts and the history and alert settings (both off by default) with delete-all-history; one account with refresh, unlink and delete, its provider-reported history (with the period and step it shows), the cost you entered (prefilled for editing) and the (unavailable) local estimate, each apart; on an OpenCode Go account, with `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`, store, read, replace or delete a gateway-managed key (ADR 0029)                                                                                                                                                                                                                                                       |
| `/console/subscriptions/intents/{id}` and `/pairings/{id}` | `subscriptions:manage` without quota scopes (flag on) | The consent page clients link to: grant, connect or disconnect request (or a device pairing that waits for the owner: an account choice, a device the owner unlinked, another client's device, or past the connect caps; other pairings connect on their own) in words, Approve or Deny (with several accounts, one must be chosen first); an approved disconnect whose account remains offers Finish disconnect; expired or unknown links say so                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Anything that lies over a page (a dialog, a menu, the phone's **More** sheet, search and a question
asked in place) closes on a press outside it, on Escape and on a navigation, and gives the focus back.
Only a write in flight holds it open, and closing a question about a credential forgets the typed
secret. [`dismiss.tsx`](../packages/console/src/app/dismiss.tsx) owns that behaviour; use it for
anything new that lies over a page. The answer to a change takes the focus when the pressed button
lost it, and a refusal is brought into view ([`reveal.ts`](../packages/console/src/app/reveal.ts)). A session's open tab is part of its
address (`?tab=`), and `/console/settings`, `/console/observability` and `/console/skills` open the
first page of their area.

A page the session may not open is shown as locked with the scope it needs. A feature the instance
does not serve is shown as off or unavailable. Data that could not be read is shown as unknown,
offline or stale, with when it was last read, and is never filled in.

## Set up the Swarm GitHub App

Open **Swarm → GitHub App** at `/console/swarm/github`. The setup panel is visible
with the console's Swarm management grant even if GitHub work is off.

- **Gateway operators** can open the prefilled registration form, copy the callback
  and webhook URLs for this gateway and check the repository permissions.
  Follow the [isolated Worker setup](../apps/swarm-github/README.md#set-up).
  Configure credentials in the correct Worker and redeploy the gateway. Never
  reuse a staging App in production.
- **Repository owners** can use **Install GitHub App** when GitHub returns the
  verified installation link. Select only the repositories needed. Use **Manage
  repository access** to change an existing installation.
- **Contributors** choose **Connect GitHub** to authorize an account with push
  access. Installation and sign-in are separate. The gateway checks access
  again when starting work. If installation is unavailable, ask the operator
  which App to install.

## Accounts and personal skills

After AgentKit OAuth, the header uses the account name or email only when the Account API
confirms the signed-in subject. The delegated read needs `account:read`. Without a profile,
the console keeps the account menu usable and hides UUIDs. Sign in again to refresh an old grant.

**Skills** uses `skills:read` and the gateway's kit lease to offer all purchased skills,
one kit, or an individual skill. Built-in skills are Core commands available through the
owner's entitled kits. A purchase link leads to AgentKit pricing when no eligible kit is found.
Selecting a skill does not copy commercial files into the open-source gateway.

## Session workspace and Cloudflare

**Swarm** opens the session list. Search for a goal, choose a session and follow the
conversation. To steer, choose an active task when several are running, type directions,
and press **Send** or Ctrl/Command+Enter. The agent picks them up on its next step.
The run controls, files, task graph, live output and retention controls remain below it.

Open **Session channels** beside **Conversation**. Pick another active session, name the channel and
choose **Link sessions**. Both agents can now exchange messages on their next steps. Use **Send to**
to choose one session or all linked sessions. **Reply** addresses the author. The sender label
distinguishes a session, you and a connected app. Messages are untrusted text. **Refresh channels**
reloads messages and session status. If a refresh fails temporarily, refresh again to recover
your draft. Use **Show older sessions** to find long-running peers. Open **Linked sessions** and
choose **Unlink** to end access. Changing an app's channel membership from the Console transfers
control to you and stops replies to that app. See [eligibility and
retention](swarm.md#swarm-channels).
**Model providers** supports encrypted personal credentials and ChatGPT device sign-in
for Pi. See [Swarm model providers](swarm.md#choose-a-model-provider).

**Swarm → Cloudflare** (`/console/swarm/cloudflare`) checks an existing deployment with
an account ID and an API token that can read Workers scripts, Durable Objects, and Containers.
It verifies the run and agent namespaces, the runtime's sandbox service binding and its
linked Container. If the account has multiple deployments, choose the runtime Worker and
verify again. The first check saves nothing until you choose. **Test connection** checks
the saved deployment even if others have since appeared. With the signing key blank, new
sessions still use the gateway runtime. No infrastructure is provisioned or removed.

To send sessions to that deployment, expand **Run sessions on my infrastructure** and supply
its dedicated `SWARM_RUNTIME_KEY`. The runtime needs a workers.dev endpoint and a direct
model. For repository work, bind GitHubDelivery and the sandbox's RepositoryCredentials
to the same GitHub App used by the gateway. New tasks, files and directions go there. Gateway model credentials, connected tools
and gateway skills stay on the gateway. The management token is encrypted and used only
with the Cloudflare API. Stop active sessions and delete retained content or let it expire
before switching deployments. Each run and its cleanup stay on the deployment that started it.

**API Vault** groups operations by collection. Import a public HTTPS OpenAPI JSON document,
review the changes, then apply. Manage environments and replace or remove their credentials
from the collection. See [API Vault operations](api-vault-operations.md).

A REST operation can be sent from its page ([ADR 0085](adr/0085-send-from-the-console.md)). An agent
that hits a waiting operation hands the owner `/console/api-vault/{id}/enable/{names}` (or `_waiting`),
which lists what waits and switches it on with one button.

## Changes the console makes

The gateway's proxy replays reads and exactly the changes the pages use, listed in `CONSOLE_CHANGES`
in [`console/routes.ts`](../packages/core/src/console/routes.ts) and explained in the
[ADR 0023 addendum](adr/0023-web-console-framework-and-session.md#addendum-management-workflows).
Any other change sent through `/console/api/v1` answers `405 method_not_allowed`, and a body field a
change does not allow answers `403 field_not_allowed`, without reaching the API. The artifact
download target is replayed only for a diagnostics artifact (`403 artifact_not_allowed` otherwise),
so a page script cannot fetch the owner's uploads or pulls. A new write
workflow adds its route (and, where the route accepts more than the page needs, its fields) to that
list and to the client's `Endpoints`; `packages/console/test/api-contract.test.ts` keeps the two in
step and checks every route against [`openapi.yaml`](openapi.yaml).

| Workflow                   | What the console does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | What stays elsewhere                                                                                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First-run onboarding       | Home shows three steps until a first agent call arrives, then says so: connect an AI app, add a source, try it; every state comes from an answer                                                                                                                                                                                                                                                                                                                                                                                              | Signing in inside the AI app happens in that app                                                                                                                                                   |
| Add or import connections  | One server from its address (name from the host, optional key sealed and never shown again), prefilled by `?url=&name=` without submitting, or a client configuration through the import preview and apply                                                                                                                                                                                                                                                                                                                                    | The import form refuses local commands; connection deletion and credential replacement are separate actions on the connection page                                                                 |
| Discover and manage skills | Public SkillX search, signed-release review, owner-scoped install/update, enable/disable, rollback and removal when `SKILL_LIBRARY_ENABLED` is on                                                                                                                                                                                                                                                                                                                                                                                             | Paid or reserved kit releases still require an entitlement; SkillX is not a command runner                                                                                                         |
| Connection state           | Enable or disable, test, refresh; turn MCP Apps views off (`appsFederation: false`, which refreshes the catalog while the instance flag is on; the console never turns them on); quarantine the connection, which holds every tool and item it lists now, and tools it first lists while any tool stays held, until each is approved again                                                                                                                                                                                                    | Vouching for annotations or content (`trustAnnotations`, `autoApproveContent`); releasing a whole connection at once (each definition is approved after review)                                    |
| OAuth                      | Starts the existing flow, links the authorization page (opened by the person in a new tab), redeems the one-time confirmation code, renews a refreshable grant on request (`POST /connections/{id}/oauth/renew`) and, when it cannot, points back to reconnecting                                                                                                                                                                                                                                                                             | Grants without a refresh token are renewed by reconnecting                                                                                                                                         |
| Catalog review             | Shows current and approved fingerprints, the hold and the definition, with the upstream MCP Apps view link the fingerprint covers when federation catalogued one, and says when a tool waits for approval only because that link joined its fingerprint; approves the exact fingerprint shown (refused if it changed), which also releases a quarantine; quarantines an approved tool; shows the newer compatible definition a tool waits with in Automatic mode and switches to it, and why a changed one stopped; enables or disables tools | A diff with the old schema                                                                                                                                                                         |
| Exposure                   | Mode, hybrid limit, pin and unpin on the default profile (creating it from the built-in values when none is stored), sent with the profile's `revision` so an edit made meanwhile is refused (`409 conflict`) and read again; policies that apply, and on a server page asking first or blocking every tool there (`POST /api/v1/permissions/tighten`)                                                                                                                                                                                        | Connection scope, tool allow list; removing a rule or letting tools run again is on the account page                                                                                               |
| What agents did            | Home panel: what waits for the person, each with its page, then one line per run of the last 24 hours or 7 days that opens to its changes, problems and workflows, those of your service clients included (`GET /observability/runs`, [ADR 0062](adr/0062-what-agents-did.md), [ADR 0068](adr/0068-a-person-sees-their-service-clients-work.md))                                                                                                                                                                                              | Arguments and results are never shown                                                                                                                                                              |
| Attention Inbox            | Acknowledge and resolve incidents; edit a rule's threshold, delay, sample size, severity, cooldown, snooze and notification                                                                                                                                                                                                                                                                                                                                                                                                                   |                                                                                                                                                                                                    |
| Diagnostics                | Exports the filtered audit records or traces as JSON or CSV (saved in the browser, or polled as a job and downloaded from the artifact's transfer route on this gateway with its short-lived intent header); shares a frozen snapshot with named token subjects, lists and revokes your shares, opens shares naming you                                                                                                                                                                                                                       | Downloads from a storage address on another origin                                                                                                                                                 |
| Approvals                  | Lists them, reads one approval's detail (an audited read), links each pending one to the trusted approval page; shows the permission mode (Automatic, Review risky actions or Custom), an upcoming switch and its connection and tool overrides, and turns review on or sets `ask` or `deny` (`POST /api/v1/permissions/tighten`); the top bar of every page stops all agents, and its banner lets them work again (`POST /api/v1/permissions/stop` and `/resume`, [ADR 0061](adr/0061-stop-every-agent.md))                                  | Deciding: always on the approval page; choosing Automatic, setting `auto` or lifting an `ask` or `deny`: on the account page or with `PUT /api/v1/permissions[/overrides]`, never from the console |
| Listed tools               | "Show all tools" on the permission mode page (`PUT /api/v1/tool-listing`, [ADR 0091](adr/0091-a-fixed-core-of-tools.md)); it changes what assistants are listed, nothing they may do                                                                                                                                                                                                                                                                                                                                                          |                                                                                                                                                                                                    |
| Subscriptions              | Decides consent intents and pairings, links, unlinks and reconnects devices, revokes a grant or a client, asks devices for a reading, deletes an account, turns quota history and alerts on or off, sets an account's cost and deletes history; disconnect, delete, unlink, revoke-client and revoke-pairing need the typed word `delete`; after a decision returns only to a checked loopback or same-origin target                                                                                                                          | Using quota: never; the console session holds no quota scope                                                                                                                                       |

Every change carries the session's CSRF token and is sent once. When no answer arrives, or any 5xx
answer other than one that says nothing was applied (`audit_unavailable`, `gateway_unavailable`
or Cloudflare verification with `details.applied=false`) comes back, the page says the outcome
is unknown and asks for a reload instead of resending. Credential and client-secret fields
clear on submission. When Cloudflare needs a runtime choice, the masked fields stay available
for that choice only. Cancelling or changing the account clears both secrets.

## Building

`pnpm --filter @agentkit-mcp/console build` writes the generated module. The Worker's
`wrangler dev` and `wrangler deploy` run it through the `build` command in `wrangler.jsonc`, and the
Node build (`pnpm --filter @agentkit-mcp/node build`, also used by the Docker image) runs it first.
A gateway built without it still serves everything else and answers `503` on the console pages.

The landing page at `/` shows screenshots of the console, in the visitor's light or dark theme. They
are the WebP files in [`src/landing-shots`](../packages/console/src/landing-shots), named
`<view>-<theme>.webp` (`home`, `session` and `servers` at 1600×1000, `phone` at 600×1200). The build
adds them to the console assets, so every instance that serves the console serves them itself; an
instance with the console off shows none. Take them from a local gateway with example data only,
never from a real account.

To try it locally, build the Node adapter and run `node scripts/console-smoke.mjs`. It starts a
loopback issuer and gateway, signs in with a minted token, opens every page, walks the onboarding,
import preview, add (prefilled by a link, and refused for a loopback URL), exposure, rule and approvals workflows, and fails on
any CSP violation or page error. It also checks that the pages fit 390, 768, 1024 and 1440 px and
that dialogs and menus close on a press outside and on Escape. A second gateway with scripted agents, which call no provider, does the
same for the Swarm pages at four widths, by keyboard and in dark mode; `CONSOLE_SMOKE_SHOTS=<directory>`
keeps their screenshots. It stops the gateways it started. It needs the `playwright` package
with Chromium installed.

### Measure Swarm activity on screen

From the root after `pnpm install`, run `node scripts/swarm-screen-latency.mjs`. It builds the
local console. If Playwright and Chromium are missing, install them outside the workspace:

```sh
tools=$(mktemp -d)
npm install --prefix "$tools" playwright
"$tools/node_modules/.bin/playwright" install chromium
NODE_PATH="$tools/node_modules" node scripts/swarm-screen-latency.mjs
```

Add `--staging` to read just the public HTML, script and stylesheet from staging. Both modes use a
synthetic session and API. They start no runs and need no credentials.

The 390 px overview shows 50 tasks. Task 17 waits for 4, task 31 is blocked by 26, and 47 agents report
activity together. Each of 20 samples starts when the fixture adds a burst of events and ends after
the new text on task 4's visible card has had a chance to paint. Delays between samples vary across
four seconds so the measurement includes waiting for the next poll. The script prints the samples and
their nearest-rank p95 in milliseconds. Exit 0 means p95 below 2 seconds, 1 means the target was missed
and 2 means the measurement was incomplete.

On local Chromium 154 the p95 was 3,711 ms on `8ef944a2` with a four-second poll delay and 1,562 ms
with the shorter delay, using the same script and fixture. Network time to the live API, Worker
execution and physical phone performance need separate measurements.

A visible tab following an active run with multiple tasks waits 1.5 seconds between reads. That is
up to 40 scheduled event polls per minute, compared with 15 for a single active task. When events
arrive the console also reads the run summary. Catching up on extra pages and manual refreshes can
add requests. Waiting runs still poll every 10 seconds, hidden tabs stop polling, and a rate limit
delays the next scheduled read by at least the server's requested wait.

The console follows an unfiltered log. When a page skips a sequence number, the reader retries
from the last consecutive event with a delay, even if that page says the run finished. If the log
has expired, the console requests the summary again under the current session. A finished run can
still show its results and files while they remain available. Loss of access clears the old view.

### Replaying ten issues locally

For a coding run with multiple issues, the task list starts with an index. It shows each issue's
state, saved progress and draft pull request. Select an issue to jump to its card and see blockers,
read the summary or open the draft.

Run `node scripts/swarm-screen-latency.mjs --sample` to exercise that index with synthetic timings.
To replay redacted checkpoint and pull request creation times at their original spacing, use
`node scripts/swarm-screen-latency.mjs --replay < timings.json`. Keep the file outside the repository.
Use exactly the following fields and ten rows numbered 1 through 10 in order. Each time is an
integer offset in milliseconds from the same origin. The example shows the first row only.

```json
{
  "source": "staging-checkpoints-and-pr-times",
  "outcome": "completed",
  "review": "succeeded",
  "tasks": [
    {
      "task": 1,
      "state": "succeeded",
      "after": [],
      "attempts": 1,
      "artifacts": 1,
      "checkpointMs": 1000,
      "prCreatedMs": 5000
    }
  ]
}
```

These modes use local assets and a synthetic API. They omit the wait before the first marker.
Each of 20 samples runs from publishing a marker locally to a paint opportunity with “Saved” or
“Draft PR” visible for that issue at 390 px. The script also checks the final summary and ten draft
links. The replay uses supplied timings and final task states. It simulates the event stream and
intermediate states. It cannot measure live API latency, actual state transition times or a phone
reconnecting to the service.

## Design tokens

[`packages/console/src/styles/tokens.css`](../packages/console/src/styles/tokens.css) holds the
custom properties every console style reads. A new gateway page should link the same file instead of
choosing its own values. The MCP Apps views (ADR 0024) render from the same tokens: run
`node scripts/sync-app-tokens.mjs` after changing this file, and it regenerates
[`design-tokens.ts`](../packages/core/src/apps/design-tokens.ts), which each view inlines in its
hash-pinned style (a core test fails while the module is stale). A view reads the host's theme
variable first and the token as the fallback, and follows the host's `light` or `dark` theme through
`data-theme`.

| Group           | Tokens                                                                                                                                                                                                                        |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Type            | `--ak-font-sans`, `--ak-font-mono`, `--ak-text-xs` to `--ak-text-xl`, `--ak-leading`, `--ak-leading-tight`, `--ak-weight-medium`, `--ak-weight-semibold`, `--ak-weight-bold`, `--ak-tracking-tight`, `--ak-tracking-overline` |
| Space and shape | `--ak-space-1` to `--ak-space-12`, `--ak-radius-sm`, `--ak-radius-md`, `--ak-radius-lg`, `--ak-radius-full`, `--ak-focus-width`, `--ak-control-height`, `--ak-control-height-lg`, `--ak-sidebar-width`, `--ak-topbar-height`  |
| Surfaces        | `--ak-color-bg`, `--ak-color-surface`, `--ak-color-surface-muted`, `--ak-color-border`, `--ak-color-border-strong`, `--ak-color-border-input`, `--ak-shadow-sm`, `--ak-shadow-md`, `--ak-backdrop`                            |
| Text and accent | `--ak-color-text`, `--ak-color-text-muted`, `--ak-color-accent`, `--ak-color-accent-hover`, `--ak-color-accent-text`, `--ak-color-accent-soft`, `--ak-color-accent-soft-text`, `--ak-color-focus`                             |
| Brand           | `--ak-gradient-brand`, `--ak-gradient-cta`, `--ak-gradient-cta-hover`, `--ak-color-on-cta`, `--ak-shadow-cta`                                                                                                                 |
| Motion          | `--ak-duration-fast`, `--ak-ease-out`                                                                                                                                                                                         |
| Status          | `--ak-color-ok`, `--ak-color-warn`, `--ak-color-error`, `--ak-color-info`, `--ak-color-unknown`, and the `-bg` pair of each                                                                                                   |

The values follow the agentkit.best design system: the logo blues as the accent, a zinc neutral
scale, and Inter with JetBrains Mono. The families are named but never fetched, because the console's
policy allows no remote fonts; a machine without them installed falls back to the system stack.

Light is the default. `prefers-color-scheme: dark` switches to dark unless the page sets
`data-theme="light"` or `data-theme="dark"` on `<html>`. The console stores the person's choice
(system, light or dark) in `localStorage`, which holds nothing else. Status colours meet WCAG AA
contrast (4.5:1) as text on every surface colour and on their own `-bg` pair, in both themes. Token names are a contract: rename one only together with
every consumer.
