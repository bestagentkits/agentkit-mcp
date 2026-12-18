# ADR 0023: Web console framework and browser session

Status: accepted. The original “first, read-only increment” label is superseded by the accepted
management, quarantine/diagnostics and AgentKit sign-in addenda below. Those sections remain
decision history, not a current page inventory. The [web console user guide](../console-guide.md)
is the operator entry point; current route and allowlist behavior remains owned by
`packages/core/src/console/routes.ts` and the typed client contract.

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
- Pasting a token is a bootstrap. Signing in with the authorization server is added by the
  [sign-in addendum](#addendum-sign-in-with-agentkit); pasting stays as a fallback.
- The first increment is read-only, apart from the connection test and catalog refresh that the
  management API already offers. Approval decisions stay on the authorization server's page. The
  [addendum](#addendum-management-workflows) adds the management workflows.

## Addendum: management workflows

Status: accepted for the second console increment (#64). It widens decision 5; the rest stands.

**Context.** The read-only console sent people back to the REST API for every change. The P0
management actions that already have documented routes (connections, catalog review, exposure,
the Attention Inbox) can be offered in the browser without new server authority.

**Decisions.**

1. **An exact change allowlist, with body fields.** `CONSOLE_CHANGES` in `console/routes.ts` lists
   each change the pages make as a method and an exact `/api/v1` path, and for routes that accept
   more than the console needs, the only top-level body fields it may send:
   - connections: `POST /connections` (add, credential sealed by the API), `POST
     /connections/import/preview` and `/apply`, `PATCH /connections/{id}` with `enabled` only, `POST
     /connections/{id}/test` and `/refresh`, `POST /connections/{id}/oauth/start` and `/complete`;
   - catalog review: `PATCH /connections/{id}/tools/{name}` with `enabled`, `approve` and
     `fingerprint`, `POST /resources/approve` and `POST /prompts/approve`;
   - exposure: `POST /profiles` with `name`, `mode`, `hybridLimit`, `pinned` and `isDefault`, and
     `PATCH /profiles/{id}` with `mode`, `hybridLimit` and `pinned`;
   - Attention Inbox: `POST /observability/incidents/{id}/acknowledge` and `/resolve`, `PATCH
     /observability/attention/rules/{rule}`.

   Anything else answers `405 method_not_allowed` (with `Allow`) and a body naming another field
   answers `403 field_not_allowed`, both before the API is reached. So a script in the page still
   cannot delete a connection, replace its credential, vouch for its annotations or content, change
   a profile's connection scope or tool allow list, add or remove policies, decide approvals, or
   touch skills, jobs, artifacts, events or EMA. Each replayed change keeps every check of its own
   route: `mcp:manage` without `mcp:invoke`, user principals only where the route says so, the
   `api_mutation` limit and the route's audit. A test in `packages/console` fails when the client
   names a change the proxy does not replay, or the proxy replays one the client does not use.
2. **Approvals are listed, never decided, here.** The Approvals page lists the queue with its
   target, requester, expiry, bound fingerprint and argument digest, and on request reads one
   approval's detail (risk, whether the definition is still current, redacted arguments; that read is
   audited by the existing route). Every pending approval links to the trusted approval page,
   `{APPROVAL_PAGE_URL}/{id}?resource={resource}`, the page an `approval_required` answer names. The
   session view carries `approvalPageUrl` and `resourceUrl` for that link. `POST
   /approvals/{id}/decision` stays off the allowlist.
3. **Changes are sent once.** The client never retries a change. A change that got no answer, or an
   error page from something between the browser and the gateway, is shown as "outcome unknown"
   with a reload, never resent. A gateway refusal (`audit_unavailable`, `fingerprint_mismatch`, a
   409, ...) is shown with its own remedy, since it changed nothing.
4. **Secrets go in, never come out.** Credential and client-secret fields are password inputs,
   cleared as soon as the request leaves, whatever the answer; the review step names the header,
   never its value; the import box is cleared on apply and the preview shows header names only.
   OAuth runs the existing flow: the console starts it, the person opens the authorization page in
   a new tab (the console never opens a window itself), and the gateway's page finishes it with this
   console session when the person is signed in as the flow's owner (issue #199); a gateway without
   "Sign in with AgentKit" shows a one-time code the person types back. No local command is ever run; stdio entries in an import are refused by the API.
5. **Onboarding never fabricates readiness.** The Overview checklist (sign in, add, test,
   authenticate, discover tools, pin, exposure profile) derives every state from a gateway answer;
   a failed read shows the step as unknown with the reason, a missing scope as locked, and an
   instance without the gateway module as unavailable.
6. **Exposure edits start from a fresh read.** Pinning, unpinning and saving the mode re-read
   `GET /profiles` and patch the stored default, or create a default profile named `default` from
   the built-in values when none is stored. The policy view on a connection or tool previews the
   owner's own rules in the gateway's documented order, labelled as a preview: the operator's
   instance rules and the tool's state also apply, and the gateway decides every call.

**Consequences and gaps.** No migration and no new management route. The bundle grows to about
105 KiB of JS before compression. Gaps recorded on #64: the console cannot quarantine an approved
tool on demand (it offers disable; quarantine follows a definition change), there is no explicit
OAuth renewal route (a refreshable grant renews when used, and Test renews an expired one), the
catalog keeps only the current definition, so a review cannot show a diff with the approved one,
profile updates carry no revision precondition, so two simultaneous editors can overwrite each
other's pins, and the add, import, profile and OAuth routes record their success audit best effort,
as they did before the console.

## Addendum: quarantine, renewal, revisions and diagnostics

Status: accepted for the third console increment (#64). It closes the gaps the
[management addendum](#addendum-management-workflows) recorded, except the definition diff, and
adds the diagnostics export and share screen. The decisions above stand.

**Context.** The management increment left four gaps: no on-demand quarantine, no explicit OAuth
renewal, no revision on profile edits, and no browser access to the diagnostics export and share
routes (#70). Each needs a route or a field, not new authority: every change below needs
`mcp:manage` without `mcp:invoke`, counts against `api_mutation` and keeps the route's own audit.

**Decisions.**

1. **Quarantine is a hold, released only by review.** `PATCH /connections/{id}/tools/{name}` takes
   `quarantine: true`, and `POST /connections/{id}/quarantine` holds every tool, resource, template
   and prompt of a connection. A hold replaces the stored approval with a marker that never equals a
   fingerprint, so a refresh keeps the item quarantined and the bulk approval of pending content
   skips it; the connection hold also turns `autoApproveContent` off and holds tools a later refresh
   lists for the first time while any of its tools stays held. Release is the existing approval of
   the reviewed current fingerprint, one item at a time. There is deliberately no bulk release: the
   gateway never approves a definition nobody reviewed. Each hold is committed with its durable
   audit record (`gateway.tool.update` with `quarantined: true`, `gateway.connection.quarantine`
   with the held counts). Responses report `hold: "tool" | "connection" | null`. No migration: the
   marker lives in the existing `approved_fingerprint` column.
2. **Renewal on request.** `POST /connections/{id}/oauth/renew` refreshes a stored grant now. When it
   cannot (no grant, no refresh token, or the authorization server refuses), it answers
   `409 authorization_required` and the console offers reconnecting through the existing flow. The
   failure is recorded on the connection and audited; the success record stays the store's
   best-effort `gateway.connection.renew`, because the authorization server has already rotated the
   grant and dropping the new token would break the connection.
3. **Profiles carry a revision.** Every profile view has `revision` (its `updatedAt`, bumped to stay
   strictly increasing on every write). `PATCH /profiles/{id}` with `revision` is refused
   `409 conflict`, audited, when the profile changed since; the guard sits in the same statement as
   the write, so a write landing between the check and the update is refused too. The console sends
   the revision it read, refuses a form edit locally when a fresh read shows another revision, and
   reapplies a pin or unpin on top of the fresh read.
4. **Diagnostics in the browser reuse #70.** `/console/observability/diagnostics` sends
   `POST /observability/exports` and `/shares`, lists and revokes the person's shares, and opens
   shares naming them (an audited read, with `observability:read` alone). An inline export is saved
   from memory; a job is polled at its suggested pace (at least every 2 s, at most 60 times) and its
   artifact downloaded through `POST /artifacts/{id}/download` and a same-origin fetch that sends the
   short-lived intent header and no cookie. A target on another origin is not fetched, since the
   page may only connect to its own. Nothing is kept in browser storage.

**Consequences and gaps.** No migration, no query on the scheduled path. The proxy allowlist grows
by the routes above with explicit body fields for exports and shares. Remaining gaps: the catalog
keeps only the current definition, so a review still cannot show a diff with the approved one; a
connection with no catalogued tool has nothing to carry its hold, so tools it lists later follow the
instance's approval rule; the add, import, profile and OAuth routes still record their
success audit best effort.

## Addendum: sign in with AgentKit

Status: accepted. It adds a second way to open the session of decision 4; the rest stands.

**Context.** People had no ordinary way to get a token the console accepts, and the authorization
server issues access tokens with a 60-second lifetime, so a session made from one lasted a minute.

**Decisions.**

1. **The console is a public client of the authorization server.** `CONSOLE_OAUTH_CLIENT_ID` names
   a client registered there with `token_endpoint_auth_method: none` and the redirect URI
   `{resource origin}/console/callback`; there is no client secret. Unset, the console offers only
   the pasted token. Staging sets it in `apps/worker/wrangler.jsonc`. Endpoints come from the
   issuer's RFC 8414 metadata, which must name exactly `OAUTH_ISSUER`; the token and revocation
   endpoints must be on the issuer's origin, and requests never follow redirects
   ([`console/authorization-server.ts`](../../packages/core/src/console/authorization-server.ts)).
2. **Authorization code with PKCE, bound by a sealed login cookie.** `GET /console/login` makes a
   256-bit PKCE verifier (S256) and `state`, seals both with a 10-minute expiry under the keyring
   with the separate purpose `console.login`, and redirects to the authorization endpoint with
   `scope=mcp:manage observability:read` (never `mcp:invoke`) and `resource={MCP_RESOURCE_URL}`.
   The login cookie, `__Host-akmcp_console_login`, is `SameSite=Lax`: the authorization server
   returns the browser with a cross-site top-level redirect, on which browsers send Lax cookies but
   not Strict ones. It holds no token and is cleared by the callback. The session cookie stays
   `SameSite=Strict`.
3. **The callback admits a token exactly as a pasted one.** `GET /console/callback` compares
   `state` with the sealed one in constant time, checks `iss` when present (RFC 9207), exchanges the
   code with the verifier, then verifies the access token, charges the attempt and applies the same
   principal and scope rules as `POST /console/session`, with the same audit. Any failure redirects
   to `/console?signin_error={code}` with a code from the fixed list `CONSOLE_SIGNIN_ERRORS` in
   [`console/routes.ts`](../../packages/core/src/console/routes.ts), never with token material. A
   refused token's refresh token is revoked at once.
4. **The session outlives the access token, not the cap; the browser renews it, once.** A session
   with a refresh token lasts until `CONSOLE_SESSION_MAX_SECONDS` (8 hours) after sign-in, whatever
   the access token's expiry. The authorization server rotates refresh tokens and detects reuse:
   presenting an old one answers `invalid_grant` and revokes the whole grant. Concurrent renewals,
   for example two console requests landing on different Worker isolates, would therefore end the
   session, so the gateway never renews on its own. An API request whose access token is expired or
   within 15 seconds of it answers `401 session_refresh_required` and keeps the cookie, and
   `GET /console/session` reports `refreshRequired`. The page then renews through
   `POST /console/session/refresh` (same-origin and CSRF-checked like any change) inside the Web
   Lock `akmcp-console-refresh`, which every tab of the origin shares. Inside the lock it first
   re-reads the session, because another tab may already have renewed the shared cookie, and
   retries the original request once ([`api.ts`](../../packages/console/src/app/api.ts)). Without
   Web Locks the renewals of one tab are still joined. The route renews only when it is still
   needed, verifies the new token with the same rules and requires the same subject, reseals the
   session (keeping its CSRF token, its sign-in time and its cap, taking the rotated refresh token)
   and sets the cookie. It also joins renewals of the same refresh token within one isolate. A
   renewal is neither charged nor audited as a sign-in: it continues the same grant. A refused
   renewal ends the session (`401 no_session`, cookie cleared); an authorization server that cannot
   be reached answers `503 temporarily_unavailable` and keeps the session for a retry. Once the
   server has answered, the old refresh token is spent, so a renewed token the gateway rejects (it
   does not verify, names another subject or client, holds `mcp:invoke`, lacks both console scopes,
   expires within the 15-second margin, or would not fit the cookie) ends the session, the reason
   is logged, and the newly issued grant is revoked at once. A sign-in token that would itself need
   renewing at once is refused the same way. Token verification being unavailable at that moment
   also ends the session (logged separately, not as a rejection): keeping the cookie would only
   present the spent refresh token again.
5. **The refresh token lives only in the sealed cookie.** It is sealed with the access token, never
   stored on the server, logged or returned to the page. Access and refresh tokens together must fit
   one 4,096-byte cookie; a sign-in that would not answers `token_too_large`.
6. **Signing out revokes the refresh token, and the isolate forgets it.** `DELETE /console/session` sends the refresh token to
   the revocation endpoint (best effort, at most 3 seconds) before clearing the cookie, so a copied
   cookie cannot renew itself; its current access token stays valid until it expires (at most the
   server's access token lifetime). The isolate also marks the token as given back for the sharing
   window, so a copy of an older cookie whose renewal produced the signed-out session gets
   `401 no_session` instead of that shared outcome. Signing in again in the same browser revokes
   the grant of the session it replaces. A callback that fails after the code exchange, for any
   reason, revokes the refresh token it was issued and clears the login cookie.
7. **`/console/login` needs no origin check or rate limit.** It verifies nothing, grants nothing
   and writes only the browser's own login cookie, so a cross-site link to it is no worse than a
   link to the authorization server; a forged callback is stopped by the sealed `state`.

**Consequences and gaps.** A copied session cookie is now worth up to 8 hours of renewals until
sign-out revokes the grant, rather than one access token's lifetime; the keyring, HttpOnly,
`__Host-` and Strict properties of decision 4 are what protect it. Renewal is single-flight per
browser, not per session: two browsers holding copies of the same cookie can still race, and the
server's reuse detection then revokes the grant, which ends both sessions (a safe failure). A
browser without Web Locks coordinates renewals within each tab only. If the refresh response is
lost (the connection drops after the server rotated the token), the cookie still holds the spent
token; the next renewal presents it, reuse detection revokes the grant, and the person signs in
again. That too fails safe.
