# Web console

The web console is the gateway's browser UI for the people who run it: it reads the gateway's state
and makes the management changes listed below. It is off unless
`CONSOLE_ENABLED=true`. Why it is built this way is in
[ADR 0023](adr/0023-web-console-framework-and-session.md). Who may sign in and what each route
answers is in the [auth contract](auth-contract.md#web-console-console-console_enabled). The
threats and mitigations are under [B15](threat-model.md#b15-browser-to-the-web-console).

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

Every page is a deep link under `/console`; filters are kept in the query string.

| Path                                                       | Needs                                                 | Shows                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/console`                                                 | any console session                                   | First-run checklist, status, version and environment, connection health, capabilities, pending approvals, recent audit, incidents                                                                                                                                                                                                                                        |
| `/console/observability/audit`                             | `observability:read`                                  | Audit and log explorer with a record detail panel                                                                                                                                                                                                                                                                                                                        |
| `/console/observability/traces` and `/traces/{traceId}`    | `observability:read`                                  | Stored requests, and one trace as a waterfall with related audit records                                                                                                                                                                                                                                                                                                 |
| `/console/observability/telemetry`                         | `observability:read`                                  | OTLP collector and per-signal exporter health, local trace storage                                                                                                                                                                                                                                                                                                       |
| `/console/observability/health`                            | `observability:read`                                  | Health snapshot, Attention Inbox (acknowledge and resolve with `mcp:manage`), rule settings, recording counts                                                                                                                                                                                                                                                            |
| `/console/observability/diagnostics`                       | `observability:read`                                  | Shares naming you; with `mcp:manage` too, export audit records or traces (inline or as an artifact) and share a snapshot or revoke it                                                                                                                                                                                                                                    |
| `/console/connections`                                     | `mcp:manage`                                          | Connections, and the exposure profile: mode, hybrid limit and pinned tools                                                                                                                                                                                                                                                                                               |
| `/console/connections/new`                                 | `mcp:manage`                                          | Add one server with a review step, or import a client configuration with the server's preview                                                                                                                                                                                                                                                                            |
| `/console/connections/{id}`                                | `mcp:manage`                                          | Health, test, refresh, quarantine, enable or disable, OAuth and renewal; tools with review, approve, quarantine, enable, disable, pin; resources and prompts; policies                                                                                                                                                                                                   |
| `/console/approvals`                                       | `mcp:manage`                                          | Approvals by status with target, impact, expiry and bound definition; links to the trusted approval page                                                                                                                                                                                                                                                                 |
| `/console/subscriptions` and `/accounts/{id}`              | `subscriptions:manage` without quota scopes (flag on) | Open access requests (an interrupted disconnect stays listed until finished), pending and active device pairings (active ones revocable); accounts with alias, plan, groups, devices, remaining percentage (meter plus text), reset in local time and freshness; devices with link and reconnect; client grants with revoke; one account with refresh, unlink and delete |
| `/console/subscriptions/intents/{id}` and `/pairings/{id}` | `subscriptions:manage` without quota scopes (flag on) | The consent page clients link to: grant, connect or disconnect request (or a device pairing) in words, Approve or Deny (with several accounts, one must be chosen first); an approved disconnect whose account remains offers Finish disconnect; expired or unknown links say so                                                                                         |

A page the session may not open is shown as locked with the scope it needs. A feature the instance
does not serve is shown as off or unavailable. Data that could not be read is shown as unknown,
offline or stale, with when it was last read, and is never filled in.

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

| Workflow                  | What the console does                                                                                                                                                                                                                                                                                                                                                                                            | What stays elsewhere                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First-run onboarding      | Checklist on the Overview: sign in, add, test, authenticate, discover tools, pin, exposure profile; every state comes from an answer                                                                                                                                                                                                                                                                             | Host setup and skill installation are not in the checklist yet                                                                                                  |
| Add or import connections | One server with a review step (credential sealed, never shown again), or a client configuration through the import preview and apply                                                                                                                                                                                                                                                                             | Deleting a connection, replacing its credential                                                                                                                 |
| Connection state          | Enable or disable, test, refresh; turn MCP Apps views on or off (`appsFederation`, which refreshes the catalog while the instance flag is on); quarantine the connection, which holds every tool and item it lists now, and tools it first lists while any tool stays held, until each is approved again                                                                                                         | Vouching for annotations or content (`trustAnnotations`, `autoApproveContent`); releasing a whole connection at once (each definition is approved after review) |
| OAuth                     | Starts the existing flow, links the authorization page (opened by the person in a new tab), redeems the one-time confirmation code, renews a refreshable grant on request (`POST /connections/{id}/oauth/renew`) and, when it cannot, points back to reconnecting                                                                                                                                                | Grants without a refresh token are renewed by reconnecting                                                                                                      |
| Catalog review            | Shows current and approved fingerprints, the hold and the definition, with the upstream MCP Apps view link the fingerprint covers when federation catalogued one, and says when a tool waits for approval only because that link joined its fingerprint; approves the exact fingerprint shown (refused if it changed), which also releases a quarantine; quarantines an approved tool; enables or disables tools | A diff with the old schema                                                                                                                                      |
| Exposure                  | Mode, hybrid limit, pin and unpin on the default profile (creating it from the built-in values when none is stored), sent with the profile's `revision` so an edit made meanwhile is refused (`409 conflict`) and read again; policies that apply                                                                                                                                                                | Connection scope, tool allow list, adding or removing policies                                                                                                  |
| Attention Inbox           | Acknowledge and resolve incidents; edit a rule's threshold, delay, sample size, severity, cooldown, snooze and notification                                                                                                                                                                                                                                                                                      |                                                                                                                                                                 |
| Diagnostics               | Exports the filtered audit records or traces as JSON or CSV (saved in the browser, or polled as a job and downloaded from the artifact's same-origin target with its short-lived intent header); shares a frozen snapshot with named token subjects, lists and revokes your shares, opens shares naming you                                                                                                      | Downloads from an artifact stored on another origin (use the management API)                                                                                    |
| Approvals                 | Lists them, reads one approval's detail (an audited read), links each pending one to the trusted approval page                                                                                                                                                                                                                                                                                                   | Deciding: always on the approval page                                                                                                                           |
| Subscriptions             | Decides consent intents and pairings, links, unlinks and reconnects devices, revokes a grant or a client, asks devices for a reading, deletes an account; disconnect, delete, unlink, revoke-client and revoke-pairing need the typed word `delete`; after a decision returns only to a checked loopback or same-origin target                                                                                   | Using quota: never; the console session holds no quota scope                                                                                                    |

Every change carries the session's CSRF token and is sent once. When no answer arrives, or any 5xx
answer other than one that says nothing was applied (`audit_unavailable`, `gateway_unavailable`)
comes back, the page says the outcome is unknown and asks for a reload instead of resending. Credential and client-secret fields are cleared
as soon as their request leaves.

## Building

`pnpm --filter @agentkit-mcp/console build` writes the generated module. The Worker's
`wrangler dev` and `wrangler deploy` run it through the `build` command in `wrangler.jsonc`, and the
Node build (`pnpm --filter @agentkit-mcp/node build`, also used by the Docker image) runs it first.
A gateway built without it still serves everything else and answers `503` on the console pages.

To try it locally, build the Node adapter and run `node scripts/console-smoke.mjs`. It starts a
loopback issuer and gateway, signs in with a minted token, opens every page, walks the onboarding,
import preview, add (refused for a loopback URL), exposure, rule and approvals workflows, and fails on
any CSP violation or page error. It stops the gateway it started. It needs the `playwright` package
with Chromium installed.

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
