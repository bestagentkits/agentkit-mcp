# ADR 0023: Web console framework and browser session

Status: accepted for the first, read-only console increment (#64). The owner may revise it before
the console gains write workflows.

## Context

Issue #64 asks for one web console for people who run the gateway: overview, observability
(audit and log explorer, traces, telemetry exporter health, health snapshot and incidents) and
connections. Until now the gateway had no human browser surface of its own. It is an OAuth
resource server only ([ADR 0001](0001-portable-stateless-gateway.md)); the approval page lives on
the authorization server, and the only HTML it serves is the short OAuth callback page.

The console has to run unchanged on both adapters: the Worker (one upload, no file system, a
bundle size limit) and the self-contained Node bundle in the Docker image (no `node_modules` at
run time). It must keep a strict Content Security Policy with no `unsafe-inline`, no
`unsafe-eval` and no CDN, keep the dependency set small and auditable, and build reproducibly
with pnpm. It must also keep browser authority apart from agent authority
([ADR 0005](0005-separation-of-duties.md)) and never put a token in browser storage.

## Options considered

| Option                              | Runtime size (min)          | License                    | Notes                                                                                                                     |
| ----------------------------------- | --------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Hand-written DOM code, no framework | 0                           | n/a                        | Smallest, but every table, filter and live region is bespoke; state and re-render bugs grow with each page                |
| Server-rendered pages (Hono JSX)    | 0 in the browser            | MIT (already a dependency) | No client build, but every filter and refresh is a full page load, and live refresh needs script anyway                   |
| React 19 + ReactDOM                 | about 60 KiB gzip           | MIT                        | Familiar, but three times the size of the whole console for no feature the console needs                                  |
| Lit                                 | about 6 KiB gzip            | BSD-3-Clause               | Web components; styles go through constructable stylesheets, which is fine under CSP, but templates are less type-checked |
| Svelte or Solid                     | small                       | MIT                        | Need their own compiler plugin in the build and in vitest                                                                 |
| **Preact 11**                       | about 5 KiB gzip with hooks | MIT                        | React-style components with full TypeScript JSX checking; esbuild compiles JSX without a plugin                           |

## Decision

1. **Preact, bundled by esbuild, embedded in the gateway.** `packages/console` holds the
   single-page app (Preact 11.3.0, a pinned devDependency) and `build.mjs`. The build bundles it
   with esbuild 0.28.2, already pinned for the Node adapter, into content-hashed JS and CSS and an
   `index.html` that references them with Subresource Integrity. It writes everything into one
   generated module, `packages/console/generated/console-assets.js`, that both adapters import.
   The Worker runs the build as the wrangler `build` command; the Node build runs it first. The
   generated module is not committed, and its output is byte-identical between runs. The whole
   console is about 62 KiB of JS and 9 KiB of CSS before compression. The Preact MIT notice is
   kept in the bundle. Without the generated module, the console pages answer 503 and the rest of
   the gateway is unaffected.
2. **Static files only, served by the shared app.** `registerConsoleRoutes` in
   `packages/core/src/console/routes.ts` serves `/console` and every page path below it as the
   same shell, and `/console/assets/<hashed name>` as immutable files. The shell is `no-store`.
   Every console answer carries `default-src 'none'; script-src 'self'; style-src 'self'; img-src
   'self' data:; font-src 'self'; connect-src 'self'; manifest-src 'self'; base-uri 'none';
   form-action 'self'; frame-ancestors 'none'; object-src 'none'`, plus `X-Frame-Options: DENY`,
   `nosniff`, `Referrer-Policy: no-referrer`, and same-origin opener and resource policies.
   Dynamic geometry (the trace waterfall) is set through the CSSOM, which `style-src 'self'` allows.
3. **Off by default.** `CONSOLE_ENABLED=true` turns it on. It needs the gateway module and
   `DATA_ENCRYPTION_KEYS`, and the configuration refuses to start without them. When it is off,
   every `/console` path is 404.
4. **A stateless, sealed browser session.** A person signs in by pasting an access token issued
   to them. The gateway verifies it with the same authenticator as every API call (signature,
   issuer, audience, expiry, owner pin). It accepts only a user principal that holds
   `mcp:manage` or `observability:read` and does not hold `mcp:invoke`, so a browser session never
   carries agent authority. The token, a random CSRF token and the expiry are sealed with
   AES-256-GCM under the credential keyring, bound to the purpose `console.session` and to this
   gateway's origin. The sealed value goes into one cookie, `__Host-akmcp_console` (`akmcp_console`
   on loopback HTTP): HttpOnly, `SameSite=Strict`, `Path=/`, `Secure` over HTTPS, and expiring at
   the token's own expiry or after 8 hours, whichever is sooner. Nothing is stored on the server,
   in keeping with ADR 0001.
5. **The console calls the documented API, through a proxy.** The browser calls
   `/console/api/v1/<path>`. The gateway opens the cookie and replays the request internally to
   `/api/v1/<path>` with the session's token as the bearer, so the existing scope checks, rate
   limits, owner binding and audit apply unchanged. The UI hides what a session may not open, but
   the server enforces it. The proxy replays reads, and of the changes only the connection test and
   catalog refresh (`POST /connections/{id}/test` and `/refresh`); any other change answers
   `405 method_not_allowed` without reaching the API, so a script in the page cannot use the rest of
   the token's management authority. Those two changes also need the CSRF token
   in `x-console-csrf`, which the page keeps in memory only. Session and API requests must be
   same-origin: a foreign `Origin` or a `Sec-Fetch-Site` other than `same-origin` is refused, and
   a change without `Origin` is refused too. A 401 from the API clears the cookie.
   Sign-in, refused sign-in and sign-out are audited as `console.session.*`. A successful sign-in
   fails closed: no cookie is set unless its record is stored (`503 audit_unavailable`). A refused
   sign-in and sign-out are recorded best effort, because a refusal grants nothing and signing out
   must always work. Every sign-in attempt of a verified token is charged to the person's
   `api_mutation` limit.
6. **Typed against the contract.** The client's route list maps each `METHOD /path` to a response
   type derived from the zod schemas that generate `docs/openapi.yaml`, exported type-only through
   `@agentkit-mcp/core/console-api`. A test fails when the client calls a route the document does
   not describe. The health snapshot and Attention Inbox routes are part of that list; when the
   observability surface is off they answer 503 and the page shows "unavailable".
7. **Shared design tokens.** `packages/console/src/styles/tokens.css` defines `--ak-*` colour,
   type, spacing, radius and focus tokens for light, dark and system themes. The MCP Apps views
   (ADR 0024) do not link them yet: each view ships its own hash-pinned style that reads the
   host's theme variables. Moving those views onto these tokens is a follow-up.

## Consequences

- One small build step is added to the Worker deploy and the Node build. CI's Worker dry run runs
  it through wrangler; the Docker build gets it through the Node build.
- The browser holds a sealed copy of a person's access token for up to 8 hours. The keyring that
  protects upstream credentials protects it too. Rotating or removing a key ends every session it
  sealed.
- Signing out deletes the cookie, but a copied cookie stays usable until it expires, because
  nothing is stored on the server. This is the same exposure as the bearer token itself, which is
  why the cookie never lives longer than the token.
- Pasting a token is a bootstrap. Signing in with the authorization server needs a registered
  browser client there and is follow-up work.
- The first increment is read-only, apart from the connection test and catalog refresh that the
  management API already offers. Approval decisions stay on the authorization server's page.
