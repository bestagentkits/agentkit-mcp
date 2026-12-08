# Web console

The web console is the gateway's read-only browser UI for the people who run it. It is off unless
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

| Path                                                    | Needs                | Shows                                                                                                                             |
| ------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `/console`                                              | any console session  | Status, version and environment, connection health, enabled capabilities, pending approvals, recent audit records, open incidents |
| `/console/observability/audit`                          | `observability:read` | Audit and log explorer with a record detail panel                                                                                 |
| `/console/observability/traces` and `/traces/{traceId}` | `observability:read` | Stored requests, and one trace as a waterfall with related audit records                                                          |
| `/console/observability/telemetry`                      | `observability:read` | OTLP collector and per-signal exporter health, local trace storage                                                                |
| `/console/observability/health`                         | `observability:read` | Health snapshot and Attention Inbox, recording counts and connection health                                                       |
| `/console/connections` and `/connections/{id}`          | `mcp:manage`         | Connections, their health and tools; the connection test and catalog refresh                                                      |

A page the session may not open is shown as locked with the scope it needs. A feature the instance
does not serve is shown as off or unavailable. Data that could not be read is shown as unknown,
offline or stale, with when it was last read, and is never filled in.

The connection test and catalog refresh are the only changes the console makes. The gateway's
proxy replays reads and those two `POST` routes only; any other change sent through
`/console/api/v1` answers `405 method_not_allowed` without reaching the API. A new write workflow
must add its route to `CONSOLE_CHANGES` in
[`console/routes.ts`](../packages/core/src/console/routes.ts).

## Building

`pnpm --filter @agentkit-mcp/console build` writes the generated module. The Worker's
`wrangler dev` and `wrangler deploy` run it through the `build` command in `wrangler.jsonc`, and the
Node build (`pnpm --filter @agentkit-mcp/node build`, also used by the Docker image) runs it first.
A gateway built without it still serves everything else and answers `503` on the console pages.

To try it locally, build the Node adapter and run `node scripts/console-smoke.mjs`. It starts a
loopback issuer and gateway, signs in with a minted token, opens every page and fails on any CSP
violation or page error. It needs the `playwright` package with Chromium installed.

## Design tokens

[`packages/console/src/styles/tokens.css`](../packages/console/src/styles/tokens.css) holds the
custom properties every console style reads. A new gateway page should link the same file instead of
choosing its own values. The MCP Apps views (ADR 0024) render from the same tokens: run
`node scripts/sync-app-tokens.mjs` after changing this file, and it regenerates
[`design-tokens.ts`](../packages/core/src/apps/design-tokens.ts), which each view inlines in its
hash-pinned style (a core test fails while the module is stale). A view reads the host's theme
variable first and the token as the fallback, and follows the host's `light` or `dark` theme through
`data-theme`.

| Group           | Tokens                                                                                                                                               |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Type            | `--ak-font-sans`, `--ak-font-mono`, `--ak-text-xs` to `--ak-text-xl`, `--ak-leading`                                                                 |
| Space and shape | `--ak-space-1` to `--ak-space-8`, `--ak-radius-sm`, `--ak-radius-md`, `--ak-focus-width`                                                             |
| Surfaces        | `--ak-color-bg`, `--ak-color-surface`, `--ak-color-surface-muted`, `--ak-color-border`                                                               |
| Text and accent | `--ak-color-text`, `--ak-color-text-muted`, `--ak-color-accent`, `--ak-color-accent-text`, `--ak-color-focus`                                        |
| Status          | `--ak-color-ok`, `--ak-color-warn`, `--ak-color-error`, `--ak-color-info`, `--ak-color-unknown`, and the `-bg` pairs for ok, warn, error and unknown |

Light is the default. `prefers-color-scheme: dark` switches to dark unless the page sets
`data-theme="light"` or `data-theme="dark"` on `<html>`. The console stores the person's choice
(system, light or dark) in `localStorage`, which holds nothing else. Status colours meet WCAG AA
contrast (4.5:1) as text on every surface colour and on their own `-bg` pair, in both themes. Token names are a contract: rename one only together with
every consumer.
