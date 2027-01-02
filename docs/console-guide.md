# Web console user guide

This guide is for the person who operates an AgentKit MCP gateway. It explains where to start in
the browser and what the console can and cannot change. The [console reference](console.md) is the
architecture and source-navigation document; the [auth contract](auth-contract.md#web-console-console-console_enabled)
owns token and scope rules; [ADR 0023](adr/0023-web-console-framework-and-session.md) records the
security and management decisions.

## Before opening the console

The operator must run the gateway module with `CONSOLE_ENABLED=true` and
`DATA_ENCRYPTION_KEYS`. The console is off by default and every `/console` path is unavailable
when the flag is off. The generated console bundle is built by the adapter; a build without the
bundle serves the gateway but returns `503` for the console shell.

`CONSOLE_OAUTH_CLIENT_ID` is optional. When it names the registered public AgentKit client, the
console offers **Sign in with AgentKit** (authorization code + PKCE). Without it, use the pasted
token sign-in. The client has no secret. Do not put a token in a URL, import file, screenshot or
support ticket.

The browser session accepts a direct user token that has `mcp:manage` or `observability:read` (or,
when subscriptions are enabled, `subscriptions:manage`) and does not have `mcp:invoke`. A
management token must have `mcp:manage` to use server discovery, connections, tools, approvals or
the SkillX library. Observability pages require `observability:read`. A page that is not available
to the session is shown as locked; an instance feature that is off is shown as unavailable. The
full scope registry is in the
[auth contract](auth-contract.md).

## Sign in and understand the session

1. Open `/console` on the gateway origin.
2. Choose **Sign in with AgentKit** when the operator has configured the public client, or paste
   your own user access token as the fallback.
3. After sign-in, open the account menu at the foot of the sidebar (on a phone, **More**) to see who
   you are signed in as, change the theme or sign out.

The sidebar lists **Home**, **Needs you**, **Sessions** (with Swarm on), **Skills**, **Servers**, **Databases**,
**API Vault**, **Activity** and **Settings**; the sections of an area are tabs above the page, and
**Ctrl/⌘ K** searches them. Technical views sit under **Advanced** beside those tabs. A phone shows the main entries in a bottom bar, and **More** opens the rest.

The gateway seals the access token (and, for SSO, the refresh token) in an HttpOnly cookie. The
page keeps the CSRF value in memory and does not use browser storage for bearer tokens. An SSO
session can renew the short-lived access token until the session cap; if renewal fails, sign in
again. A pasted-token session cannot outlive its token. Sign-out revokes the SSO refresh grant
when possible, but a copied access token remains valid until its normal expiry.

## First-run onboarding

A new **Home** shows **Get started** with three steps:

1. **Connect your AI app.** Choose the app, copy the address or configuration and sign in there with
   the same account. The step is checked off when the app makes its first call.
2. **Add a source.** **Add a server** needs only its address.
3. **Try it.** Copy the suggested prompt into your AI app.

The card stays until a first call arrives, then says **First result received**. **Check again** reads
the state at once, and **Hide** removes the card in this browser. Afterwards **Connect an AI app**
stays under **Gateway details** on Home. Each step comes from the gateway's current answer, and a
failed read is shown as unknown. The first call is read from the calls of the last seven days, so it
needs `observability:read`; without it, or with observability off, use **Hide**.

## See what your agents did

**What your agents did**, at the top of the **Home**, answers what happened while you were away. It first lists
what **needs you**, such as a call to approve or a server to sign in to again, each with a link to the
page for it. Below stands one line per run, the latest first. Open a run to see what it changed, what
failed and which saved workflows it ran. Choose the last 24 hours or the last 7 days.

A run is the work of one app without a pause longer than 30 minutes. **May have changed something** means
that the server does not say what the tool does. Where nobody knows whether a call was done, check at the
service before you ask an agent to repeat it. The page never shows what was sent or received.

You can also ask an agent in chat what your agents did. To be told when a saved workflow or a Swarm run
ends or waits for you, subscribe a webhook to `run.finished` and `run.stuck`.
When some issues of one Swarm run wait for you while others go on, the page and the webhook
name the waiting ones by number.

**Activity → All activity** lists every action in plain words, with the server's name, who asked and
the result. Open a row for its identifiers. **Health** shows what needs attention; alert thresholds
and system checks are folded under **Advanced** on that page. **Traces**, **Telemetry** and **Export
and share** are under **Advanced** beside the tabs.

## Discover and add MCP servers

### Discover from the registry

Open **Servers → Discover**. Search uses the official MCP Registry and accepts a server name
search of 3–100 characters. The console displays active publisher listings and paginates them.
The listing is metadata supplied by the publisher: verify the publisher, endpoint and required
credentials before adding anything.

The detail view can show Streamable HTTP, legacy SSE and packaged entries. Only a compatible remote
Streamable HTTP endpoint can be added through this flow. The console does not execute a package,
run a local command, fetch an endpoint merely to display a listing, substitute publisher
variables, or put a credential-bearing URL into the form. If a listing is not usable, choose
**Add custom server** and enter a supported address yourself.

Registry access is a best-effort public lookup. A registry outage, malformed listing or rate limit
does not affect saved servers; retry or use the custom form. The gateway's outbound destination
policy still applies when a connection is tested (public endpoints use HTTPS; loopback HTTP is for
local development only).

### Add one server

From **Servers → Add server**, paste the server's address and press **Add**. A missing `https://`
is added for you. The name comes from the host name and stays unique; change it if you like. The page
says which host it connects to. On success you land on the server's page with its tools and a prompt
to try.

If the service needs a key, open **It needs a key or token** and enter it; the header is
`Authorization` unless you change it. The key is sent once; the gateway seals it and never returns
it. If the service asks you to sign in instead, its page offers that. For several headers, paste a
client configuration. A failed first check can still leave a saved server; open its page to test it
again.

A link can fill the form: `/console/connections/new?url=…&name=…`. The page then shows the host and
warns that a link filled the address. Nothing is added until you press **Add**.

A **database runner** is set up under **Databases** → **Use a database runner**. An older
`/console/connections/new?kind=database-runner` link lands there.

### Import a client configuration

Open **Or paste the configuration of an AI app you already use** on the same page. It accepts the
`mcpServers` JSON used by common MCP clients and the VS Code `servers` shape. Preview first, select
only the entries to create, then apply. The preview shows header names but hides values. Local
command/stdio entries are refused because the gateway never runs a client command. The pasted
configuration is cleared after apply; review any partially created servers before retrying an
interrupted import.

## Connect a database

Open **Databases** → **Connect a database**. Pick a connector, enter the login over HTTPS (read-only is
safest), test the source, untick anything agents should not read and select **Save and turn on**. Tenant
scoping and saved lookups are under **More options**. A database on a private network uses **Use a
database runner**.

Each database has one page with its tools. **Try** gives a request to paste into your AI app, and can
also run the tool in the browser with a separate access token. **Review**/**Details**, **Disable** and
**Pin** work on one tool. **Connection** below tests, refreshes, disables or replaces the login.
**Advanced** holds the schema, permissions, and activity and traces.

A link can fill the form: `/console/databases/new?engine=postgres&name=reporting` (engine `postgres`,
`supabase`, `mysql`, `mongodb`, `d1` or `sqlite`). Nothing is connected until you press the button.
Use [the database guide](databases.md) for an end-to-end example and runner options.

## Add an API

Open **API Vault** → **Add an API**. Give its OpenAPI link, upload or paste a document, or choose
**Base URL**, and add the key if it has one. The name is read from the document or the address;
environment, where the key goes and variables sit under **Advanced**. From a document, choose the
endpoints, then **Test and preview** and **Confirm and save**. The key is sealed after the collection is
saved and never shown again. See [API Vault operations](api-vault-operations.md).

## Manage a server and its catalog

Open **Servers**, then a server. One sentence says what agents may do there: how many tools run
without asking, ask you first or are blocked, and how many wait for your review.

- **Test connection** checks the server; **Refresh catalog** re-reads its tools, resources and
  prompts. **Disable** is reversible. A server that needs a sign-in shows **Sign in** on its page.
- **Replace credential** sends a new API key or token, attempts to revoke the old OAuth grant, and
  tests the server. The old value is not displayed. **Disconnect** permanently removes the server,
  credential, catalog and related access records; use **Disable** for a temporary stop.
- **Quarantine this server** holds every current tool, resource and prompt and turns off content
  auto-approval. Nothing is deleted. Review and approve each current definition to release it; there
  is no bulk release.
- The tool list shows what each tool does when an agent calls it. A tool whose fingerprint changed,
  or whose view metadata changed, must be reviewed and approved at its current fingerprint before
  agents can discover or call it. The console keeps only the current definition, so compare it with
  the upstream documentation yourself.
- In **Automatic** mode a compatible change does not stop a tool. The list says **newer version
  available**, agents keep using the version you approved, and **Use the newer version** on the
  tool's page switches when you want.
- Resources and prompts are reviewed separately.

**Advanced** on the same page holds what most people never change: exposure and rules, sign-in for a
server that does not ask for one, technical details (protocol version, whether annotations are
trusted) and **Server views in chat** (MCP Apps). The console can turn server views off, never on;
they are experimental.

Use **Servers → All tools** for a cross-server view and a schema and example preview. The generated
example is only a shape guide: it does not run a tool and may omit optional or nested values.

## Control agent access

Your assistant is listed a few core tools that find and run everything else, so API endpoints and
database queries never appear one by one. **Servers** and **All tools** show MCP servers only; API
collections are in **API Vault** and databases in **Databases**.

The default exposure profile is `hybrid` when no stored profile exists. Under **Advanced → Exposure
and rules** on a server, or **Exposure** on a tool, pin the MCP tools that should be listed by name, unpin them, or choose `on_demand`,
`hybrid` or `direct`. The hybrid limit bounds the pinned/direct set. Profile edits include the
revision that was read; a concurrent edit is rejected as a conflict and must be re-read before
retrying.

**Ask me before every tool here** and **Block every tool here** tighten one server at once. Running
without asking again, or removing a rule, is done on your account page; the console links there. The
rules shown are a preview, not the final decision: instance rules, token scopes, connection and tool
state and approval checks still run on every MCP request. The console never trusts upstream
annotations, changes a connection's tool allow list, or grants `mcp:invoke` to the browser session.

**Stop all agents** is **Stop all** at the foot of the sidebar (on a phone, the stop button in the header). After one confirmation every
new call of your agents is refused, and background tasks and Swarm runs end. A call already sent to a
server may still finish there. Your permission settings stay as they are. While agents are stopped,
every page shows a notice with **Let agents work again**; what was stopped does not continue, so ask an
agent to start it anew. You can also tell an agent in chat to stop everything, but only you, in the
console, can let agents work again.

**Needs you** lists pending and historical call approvals with their target, impact,
expiry, bound definition and redacted arguments. It links to the trusted approval page. Decisions
are deliberately made there, not in the console. To withdraw access, disable or quarantine the
connection/tool, or revoke the client grant with the authorization provider.

In **Servers → All tools**, use **Refine this page** to narrow the current results by owner approval rules, profile exposure, pins or MCP App views. Copy the tool name or example arguments to your client. This preview never authorizes a call.

## Skill Store and Skills

### Your own skills

On **Skills**, choose **Upload skills**, then drop or pick folders, `.zip` or `.skill` files, several
at once. A skill is a folder holding `SKILL.md`; one zip may hold many. Each upload answers per
skill. A skill you already have is only overwritten when you choose **Replace with this one**.
Open a skill to see its header fields and files, turn it on or off, download it as `.zip` or
`.skill`, or remove it. Only your own agents see it. Limits: 10 MB per upload, 8 MB per
skill, 1.4 MB per file and 50 skills per upload.

You can also ask your agent, for example: “Create a skill for writing quotes, with our price list.”
It saves the skill and its files here. When it shows **Waiting for you to turn it on**, open it,
read it and switch it on; **Needs you** lists it too. An agent updates only skills agents wrote,
never your uploads. Skills written this way are at most 512 KiB.

Installed SkillX packages have the same **View files** and download buttons. Their scripts are
listed but not shown or included, and paid kit skills cannot be opened or downloaded.

### Skill Store

The **Skill Store** and **Skills** pages require `SKILL_LIBRARY_ENABLED=true`, a database and a
session with `mcp:manage` without `mcp:invoke` for changes. A session that also has `mcp:invoke`
is read-only. The store searches public SkillX metadata. Search
by keywords or inspect an exact `@publisher/skill` and optional version. The default browse view and
plan searches include a beta starter link for `@bestagentkits/plan` `0.1.0`. That link is advisory:
open it, verify the selected signed release and review the bounded preview, then choose **Install**.
Matching public package names appear separately from directory listings when the registry supports
release search. Open a package to check its signed manifest. If only beta releases exist, choose an
exact version. A listing with a similar name does not establish who published the package.

From a verified release you can install, update, enable/disable, roll back to retained previous
versions, or remove it. The installation is owner-scoped: an enabled skill is served only to that
person's MCP sessions, alongside the gateway's built-in skills. The page shows the publisher,
provenance when declared, release digest and a bounded `SKILL.md` preview. The gateway verifies
bytes against the manifest and does not run declared scripts. The signed source release pin is kept
unchanged. For `@bestagentkits/plan`, only an exact leading `name: ak:plan` frontmatter is adapted
to `name: plan` for MCP; the served resource metadata digest matches those adapted bytes. This
projection does not grant kit entitlements.

Paid or reserved kit content requires an entitlement not provided by this library. If SkillX is
unavailable, already-installed verified skills remain usable; new searches or updates may fail.
Refresh the skill list or reconnect the MCP client after changing the library. The MCP host still
needs its own `skills:read` grant to read skills.

## Memory

**Skills → Memory** shows what your agents kept from chats. You can say "remember that we send
invoices on the 5th" or "save how I like the weekly report as a skill" to any connected agent; your
other agents can then use it.

- **Skills saved from chat** shows each skill, which agent saved it and what it tells your agents.
  A skill marked as waiting is not used until you choose **Approve**; **Home** and **Needs you** list
  it too. That happens in review mode, or when the text asks agents to ignore rules or approvals. **Discard new version** keeps the version
  already in use.
- **Remembered facts** lists every fact with who saved it and when. Search by any word; accents are
  not needed.
- **Delete** removes an entry for good.

Changes need `mcp:manage` without `mcp:invoke`. Passwords and keys are never kept. The page says so
when the operator has turned memory off.

## Follow Swarm runs

**Swarm** is in the menu only while the operator runs AgentKit Swarm. Costs are simulated for now:
AgentKit charges nothing. The model provider you connect can still bill you or use your allowance there.
Where the gateway has no model of its own, as on the hosted gateway today, connect one first under
**Swarm → Model providers** ([which ones](swarm.md#choose-a-model-provider)).

1. Ask for the work in your AI app, for example "Use Swarm to compare three billing providers". The run
   starts and appears here, and your agent tells you its limit and how to end it.
2. **Spending** shows what today's and this month's runs used, what is left, your limits, the limits of
   single apps by their ID, and when the next day and month start on your clock. Without a limit, runs have
   none. Set a limit for each run, day or month, or lower one (also an app's), and it applies at once to runs
   that start afterwards; the page offers to stop one that is still working. To raise or remove a limit, follow the button to your account page. The limit covers what the AI model
   costs and, for coding, the time the agent's workspace runs. The platform pays for workspace time lost
   through its own failure, but that time still counts toward the limit.
   When you ask your agent for a limit on model tokens or tool calls, the request and the run show it
   too, with how much is used. The agents of the run share it. When it is used up the work ends and what
   was saved is kept; to go on, ask for a new run with a higher limit.
3. Your agent asks you first only when a run would pass a limit you set, or when little of the day
   or month is left. The request appears under **Waiting for your approval** with its goal, repository
   and issue, cost limit and what it may do. **Plan, limits and other details** holds the rest: the time
   limit, privacy, model, **Base commit** (the exact starting point) and **Checks requested** (what each
   agent should verify). Choose **Approve** or **Decline**, then tell your agent to go ahead. The
   approval is for exactly the terms shown and changes no limit. It ends when you lower one of your limits, or one for the app that asked.
4. Open the run for each agent’s activity, the timeline and the result. **Metered** shows the cost
   of measured usage. **Simulated charge** stays within your limit even when the measured cost exceeds it.
   Older results may show an **Estimated charge** instead. Reserved and unconfirmed amounts affect the
   remaining budget while they are pending. AgentKit collects no payment.
   **What it needs from you** comes first. Answer a request or raise the limit to continue.
   When a run has several tasks, **Tasks** counts them by state and shows for each what it does
   or waits for, its draft pull request and its cost. Work that waits for another task or is blocked by one
   links to it, and the timeline can show one task alone.
   Where the runtime records them, **Chat** shows each agent's replies as they are written and its tool
   calls, closed until you open them; under a reply are the tokens read and written, the speed and the share
   read from the cache. Beside it are the model and effort, how full the context window is (its split is an
   estimate), the agent's checklist, its code changes and its connectors. **Timeline** draws who worked,
   waited or used a tool over time; point at a bar, or focus one and use the arrow keys. What was not
   recorded is shown as not available.
   Where tasks depend on each other, **Messages** on a task shows what it and the others told each other,
   and in research **Sources** lists where a finished run looked. An agent wrote both, so check what
   matters.
   Where tasks depend on each other, or a run has very many, **Task graph** draws them top to bottom with
   an arrow from each task to the ones that need it, and a waiting or blocked task names what holds it up.
   In a large run, tasks that look and depend alike are drawn as one box; open it to see each. **Zoom in**,
   **Zoom out** and **Fit all** change its size, the arrow keys move between tasks and Enter leads to one.
   For separate runs, open [Session channels](console.md#session-workspace-and-cloudflare), choose a
   second active session and select **Link sessions**. Agents can now ask and answer questions as they work.
   **Send new directions** corrects an agent that is at work or waiting. It reads them at its next step;
   they cannot raise the limit, change the repository or give it new abilities.
   If you handed over several issues, **Plan** shows their order and what is kept for the closing review.
   **Stop issue** ends one of them for good, and the others go on. A draft that is already open stays open.
   **Move up** and **Move to the end** change the order of what has not started. Nothing passes work it
   needs, and moving starts nothing and changes no limit.
   The result says for each issue what to do next. To go on with the rest, tell your agent "Continue what is
   unfinished in this run"; finished work is not paid for again.
   While a coding agent works, **Live output** shows what its commands print. Open it to start
   reading; closing it or leaving the tab stops that. The newest line is followed until you scroll up,
   and **Latest** returns to it. Kinds of secrets that are known are removed, but an unusual one may
   still show, so take care who sees your screen. Only you see it, not your agents.
   The sections open in one window take turns, so the more are open, the less often each one is updated. A
   run can be read only about six times a second, shared by all windows and devices; with more than three of
   them, updates may get slower and a section then says so.
   Where previews are set up, a coding agent can also show you the app it builds. The run page then has
   **Open preview**, which opens a new tab where you press **Open preview** once more to enter the app on a
   separate address, and **Close preview**; the list marks
   the run **Preview open**. The app is made by the agent and not reviewed, and it may send out what it shows:
   do not enter passwords in it. It closes by itself when the agent finishes or waits. Only you can open it.
5. **Pause**, **Resume** and raising the limit of a run act at once. **Stop this run**, **Stop this app** and
   **Stop all** ask once, because a stopped run cannot continue. A session without `mcp:manage` sees
   **Stop everything** on the Swarm pages in place of **Stop all**. Stopping an app ends its runs and
   keeps it from starting new ones, even while it is still signed in, until you choose **Allow again** under
   **Stopped apps**. It also no longer sees the results of its earlier runs; you still do. Stopping
   all also takes back approvals no agent used yet, and no run starts until you choose **Allow new
   runs again**. Signing an app out elsewhere does not end its runs.

If the page shows **GitHub**, your agents can also work on your code. Choose **Connect GitHub** once and
agree at GitHub; you come back to the same page. Agents can then only work on repositories you can push
to. By connecting, you allow them to open draft pull requests there without asking you again: one for each
issue you name, so one request may open up to ten. Everyone who
can read the repository sees a draft, with the title of its issue, or the start of the goal when there is no
issue, and the agent's summary, checks, open points and cost. You can rename it on GitHub before you merge.
Its link is in the result of the run, or the result says why there is none; the change is then still under
**Files**. Nothing is merged for you. When an agent says that GitHub is not connected, open the
link it gives you. **Disconnect GitHub** ends this at once: coding runs that still work stop, and open drafts
stay on GitHub. So does connecting another account.
Where the page says that agents may push further commits to a draft whose checks fail, that is on by default,
also for a connection made earlier. If your console session ends while you are at
GitHub, sign in and choose **Connect GitHub** again; the page tells you so.

The page updates by itself while it is visible. **Reconnecting** means it shows the last known state
and continues where it left off. The list starts with the newest runs; **Show older runs** adds more.

### Files of a run

When a run has ended, **Files** lists what the agents made and what was attached, and says until when you
can open it. **Open** shows text and code changes on the page; **Download** saves any file. Other kinds of
files and files over 1 MB are only downloaded. A file that was held back, not saved or deleted says
so, with the reason when there is one. Files come from agents: check one before you run or share it.

The browser link in a finished result takes the owner to **Files** after sign-in. It grants no access by
itself. **Download outputs as ZIP** collects only ready files made by agents, in your browser. It checks
access for each file and saves nothing if any read fails. Attached and quarantined files stay out.

A file you or your agent attached to a run that is not private keeps the time of its upload, normally one day
and at most seven, so it can end earlier than the rest. The page shows that time next to the file.

A private run keeps its files, attached ones included, only for a short time after it ends, normally one
hour. Download what you need before the time shown.

**Delete saved content** removes the goal, results, activity log and files now. It asks once, says what goes and
what stays (the cost and your approval), and cannot be undone. The page then shows separately whether the content
is gone here and where the agents ran. A copy that is not confirmed gone is shown as such, with the
time it expires by itself.

### Review changes on a Swarm draft

When the GitHub connection page offers review fixes, connecting lets a coding agent send review text
to its model and update its own draft while the run is following checks. A reviewer needs push access
and must request changes on the current commit. CI fixes and review fixes share two attempts and
the same spending limit. Existing connections need to reconnect for review fixes. Cancel a running
job to stop further work. The agent cannot mark the draft ready or merge it.

## What to do when something is unavailable

- **Locked page:** press **Sign in with AgentKit to manage this**. With a pasted token, sign out and
  sign in with one that holds the scope named under **Details**. Do not add `mcp:invoke` to a browser
  token; the console intentionally refuses tokens with that agent authority.
- **A failed action:** the message says what happened and what to do next; status and error codes are
  under **Details**.
- **Unavailable feature:** ask the operator to enable the corresponding module/flag and issue the
  advertised scope. No UI state is inferred while the feature is off.
- **Unknown/offline/stale data:** retry or inspect the server's health and last-read time. The
  console leaves missing data unknown rather than filling it with a previous guess.
- **Outcome unknown after a change:** reload and inspect the resulting state. The console sends a
  mutation once and does not retry an operation whose response was lost.

The owning implementation and complete page matrix are in [`docs/console.md`](console.md). The
management proxy allowlist is `CONSOLE_CHANGES` in
[`packages/core/src/console/routes.ts`](../packages/core/src/console/routes.ts); it is the final
authority for which browser mutations are accepted.
