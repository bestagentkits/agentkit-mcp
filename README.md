# AgentKit MCP

Open-source, self-hostable **Universal Capability Gateway** for AI agents: Skills over MCP plus
policy-aware MCP over MCP, behind AgentKit OAuth sign-in. Apache-2.0.

> Build once. Manage centrally. Deploy anywhere. Use with any compatible agent.

| Endpoint                                | Status                              |
| --------------------------------------- | ----------------------------------- |
| `https://staging.mcp.agentkit.best/mcp` | Staging (beta builds from `dev`)    |
| `https://mcp.agentkit.best/mcp`         | Official endpoint, not yet released |

The design and roadmap live in the [v1.0 EPIC (#1)](https://github.com/bestagentkits/agentkit-mcp/issues/1)
and [MCP over MCP (#2)](https://github.com/bestagentkits/agentkit-mcp/issues/2). This README describes
only what the code in this repository does today.

## What works now

- Remote **Streamable HTTP** MCP endpoint, stateless, built on the official TypeScript SDK v2. It
  serves 2026-07-28 clients and 2025-era clients (legacy `initialize`) from the same handler.
- **Native Skills over MCP** (`io.modelcontextprotocol/skills`, SEP-2640): `skills/list`, `skills/get`
  and digest-verified `resources/read`, plus compatibility tools (`skills_search`,
  `skills_list_available`, `skills_read`) for hosts without native skills support.
- **SkillX packages** (`SKILLX_PACKAGES`, off by default): pinned public packages from the SkillX
  registry are served next to the built-in skills, with signed-manifest digests checked on every
  read. Built-in skills win any URI collision, and a SkillX outage leaves the built-ins serving while
  the packages are retried later.
- **AgentKit OAuth resource server**: RFC 9728 protected resource metadata, local JWT verification
  against the issuer JWKS with exact issuer and audience (RFC 8707), `401` challenges that start the
  host's sign-in. Tokens are never forwarded upstream.
- **MCP over MCP gateway** (`MODULES=gateway`, on in staging): each signed-in user connects their own
  upstream MCP servers. Upstream credentials are sealed with AES-256-GCM and never shown again, and
  every upstream request goes through an SSRF-safe fetch (HTTPS only, DNS-over-HTTPS check, private
  and metadata addresses refused, this instance's own hosts including `ALLOWED_HOSTS` refused,
  credentialed cross-origin redirects refused). Agents use six
  meta-tools instead of loading every upstream tool:
  - `mcp_list_servers`, `mcp_search_tools` (BM25), `mcp_list_tools`, `mcp_get_tool` need `mcp:discover`;
  - `mcp_diagnose` (also `mcp:discover`) returns one server's health, the secret-free view of
    `GET /api/v1/connections/{id}/health` without its free-text error message (which may quote the
    upstream), with the error code and a hint naming the exact REST route to fix it. It is
    read-only: it never contacts the upstream, refreshes a token or changes state, so a person still
    makes every fix through the management API;
  - `mcp_call_tool` needs `mcp:invoke` and runs the owner's policies: tools that are not read-only
    return `approval_required`, and a different client of the owner approves the exact call once.
    It only calls tools the caller could discover (enabled, not quarantined, not hidden by a
    `discover` deny). An approval is single use and is consumed when the call starts, so a call
    whose upstream then fails needs a new approval.
  - Tools whose definition (name, title, description, schemas or annotations) changes upstream are
    quarantined until the owner approves the new version. Upstream titles are capped at 200
    characters and descriptions at 4000, truncated with `…`.
- **Management API** under `/api/v1` (Bearer token with `mcp:manage`, owner-scoped):
  `connections` (create, list, read, `PATCH` to enable or disable and to replace the credential,
  which re-tests the connection, delete with its catalog, policies and approvals, `refresh`, and
  `tools` with enable and approve), `approvals` (list, decide) and `policies` (user, connection and
  tool level allow, deny or approval rules).
  - Approving a tool requires the `fingerprint` you reviewed (`400 fingerprint_required` without it,
    `409 fingerprint_mismatch` if the tool changed since).
  - Separation of duties: a token that also holds `mcp:invoke` can read but not change anything
    (every POST, PATCH and DELETE answers `403 separation_of_duties`), so an agent can neither lift
    nor undo the controls on its own calls. Use a management client whose token has `mcp:manage` only.
  - Per-owner caps: 50 connections, 200 policies and 100 pending approvals. Past a cap the API
    answers `409 limit_reached` and `mcp_call_tool` returns a `limit_reached` error. Request bodies
    are limited to 64 KiB (`413`).
  - Per-owner rate limits and daily budgets (UTC days), counted in the database so they hold across
    Worker isolates: 60 `mcp_call_tool` calls per minute and 5,000 per day, and 30 management changes
    per minute and 1,000 per day. Past a limit the API answers `429 rate_limited` with `Retry-After`
    and `mcp_call_tool` returns a `rate_limited` error with `retryAfter` in seconds. Every call that
    reaches the limiter counts, including a management change that then fails validation (`400`,
    `404`, `409`) and a tool call the gateway then refuses or answers with `approval_required`, so
    repeating an approved call uses a second call. A call refused by the limit itself, by scope or
    by separation of duties does not count. Discovery tools and reads are not limited. Embedders tune or disable the
    limits with the `rateLimits` option of `createGatewayModule`.
  - Refused requests and every gateway decision are audited with error codes, never credentials.
    Argument values are left out unless the embedder sets `recordAuditPayloads`: then arguments are
    stored in `audit_payloads` with sensitive keys, the connection's own credential values, bearer,
    basic and JWT-shaped tokens and URL secrets redacted, capped at 8 KiB. Redaction is pattern-based
    and best effort, so turn it on only with the consent of the people whose calls are recorded. A
    log sink writes payloads to runtime logs, which the purge cannot reach.
  - Audit events and payloads are kept for 90 days by default (`auditRetentionDays`). A scheduled
    job removes older rows and ended rate limit counters with `purgeExpiredGatewayData`; the Worker
    cron does not call it yet, so these tables grow until it does.
- **Upstream connection auth**: a connection uses no credential, an API key, custom headers or
  per-user **OAuth**.
  - `POST /api/v1/connections/{id}/oauth/start` discovers the upstream's authorization server and
    returns the URL to open in a browser. Discovery follows the upstream's `401` challenge, RFC 9728
    protected resource metadata and RFC 8414 or OpenID Connect metadata, all through the SSRF-safe
    fetch.
  - The flow is an authorization code flow with PKCE S256, an RFC 8707 `resource` and
    `prompt=consent`. The client is a pre-registered one (pass `client` in the body once; later
    authorizations at the same server reuse it), else the gateway's client ID metadata document at
    `/api/v1/oauth/client-metadata.json` (public HTTPS origins only), else dynamic registration.
    Clients are kept per owner and authorization server, so re-authorizing or connecting a second
    server behind it does not register again. A pre-registered client is kept only after a code
    exchange with it succeeds. A dynamic client whose secret expired is registered again. A client
    the server rejects as unknown (`invalid_client`) is forgotten, and the next start falls back to
    the metadata document, dynamic registration or `client_required`; pass `client` again for a
    replaced pre-registered client.
  - Registered clients use a callback unique to the authorization server,
    `/api/v1/oauth/callback/{key}`; the start response returns it as `redirectUri` (register that URI
    for a pre-registered client). Metadata document clients use `/api/v1/oauth/callback`.
  - Completing takes three steps, and tokens are stored only after the last one:
    1. The browser returns to the callback. The single-use, 10-minute `state` (bound to the owner and
       connection, stored only as a hash next to a sealed payload), the callback path and the RFC 9207
       `iss` are checked. The code is parked, not exchanged, and a page names the connection and the
       authorization server.
    2. Pressing **Continue** on that page shows a one-time confirmation code (`XXXXX-XXXXX`). Only
       the owner ever pastes it, into their own agent or API client; it is never sent to anyone
       else, and nobody legitimate will ask for it.
    3. The owner submits it with `POST /api/v1/connections/{id}/oauth/complete {"code": "..."}`
       (`mcp:manage` without `mcp:invoke`). The code is exchanged, the grant is stored and the
       connection is tested. Five wrong codes drop the pending authorization.
  - Each owner may hold 20 pending authorizations (`429 too_many_pending`) and start 30 per hour (the
    `oauth_start` rate limit bucket, `429 rate_limited` with `Retry-After`, on top of the management
    change limits); both are checked before any request leaves the gateway.
  - Tokens are sealed like any credential. They are refreshed shortly before expiry, and after the
    upstream rejects them. A refresh refused with `invalid_grant`, `invalid_client` or
    `unauthorized_client` drops the refresh token and asks for a new authorization; the test result
    and health view say which. A grant renewed while its connection was being deleted is revoked. Grants are revoked (RFC 7009, when the server
    supports it) on delete, on credential replacement and on re-authorization with a different
    server or client; re-authorizing with the same client keeps the old grant unrevoked, because
    many servers would end the new grant too. A caller can never submit an `oauth` credential
    directly, and tokens never appear in responses, logs or audit.
  - **Threat: an owner targeting someone else.** On a multi-user gateway the attacker is another
    gateway user. They start an authorization on their own connection and send the URL to a victim,
    hoping the victim approves it so the victim's upstream account lands on the attacker's
    connection. With a metadata document the client is the same for every gateway user, so the
    consent screen cannot tell them apart. The gateway therefore never stores tokens from the
    browser alone:
    - `prompt=consent` asks the server to show its consent screen even for an approved client;
    - the confirmation page warns the visitor not to continue a link someone sent them;
    - the confirmation code is shown only to the browser that approved;
    - only the owner, through the authenticated API, can redeem that code.
  - **Residual risk.** A victim who approves, continues past the warning and then hands the
    confirmation code to the attacker still attaches their account, which is a deliberate act the
    page warns against. An authorization server that ignores `prompt=consent` may skip its own
    screen, but the gateway's confirmation steps still apply.
  - **Residual risk, mix-up without `iss`.** For metadata document clients, whose redirect URI is
    fixed, a malicious upstream could route a victim to an honest server that sends no RFC 9207
    `iss` and steer its code to the attacker's token endpoint. The owner confirms their own flow
    here, so the confirmation code does not help; check that the confirmation page names the server
    you just approved at. Registered clients are protected by
    their per-server callback path, and servers that advertise `iss` are protected by the `iss`
    check.
- **Test and health**: `POST /api/v1/connections/{id}/test` runs a health check (initialize plus one
  `tools/list` page; it never calls a tool or changes the catalog) and renews an OAuth grant once
  after a `401`. `GET /api/v1/connections/{id}/health` reports status, last success, last error code,
  message and time, an OAuth summary (issuer, scope, expiry, whether it can be refreshed) and a
  next-step hint. Neither route returns a secret.
- **Config import**: `POST /api/v1/connections/import/preview` takes an MCP client config
  (`{"mcpServers": {...}}`, or VS Code's `{"servers": {...}}`) and lists what would be created.
  `.../import/apply` re-plans on the server and creates the connections; `only` selects entries by
  key. The import:
  - accepts only remote Streamable HTTP entries;
  - refuses stdio entries (the gateway never runs commands), SSE entries, unresolved `${...}`
    variables and private destinations, each with a reason;
  - redacts credential-like query values with a warning;
  - previews header names only;
  - seals header values in the vault.

  New connections start `pending`; check each with `.../test`.
- Diagnostics tools: `server_info`, `server_health`.
- Cloudflare Workers adapter; one portable core (`packages/core`) using Web-standard APIs only.

## Connect a host

Add the endpoint as a remote MCP server (Streamable HTTP). For example, in Claude Code:

```bash
claude mcp add --transport http agentkit https://staging.mcp.agentkit.best/mcp
```

Then call `server_info` to see the protocol versions, enabled modules and your granted scopes.

## Repository layout

| Path                    | Purpose                                                                        |
| ----------------------- | ------------------------------------------------------------------------------ |
| `packages/core`         | Portable gateway core: config, auth, MCP server factory, skills, HTTP app      |
| `apps/worker`           | Cloudflare Workers adapter and `wrangler.jsonc` (staging only)                 |
| `apps/fixture-upstream` | Credential-gated test upstream MCP server for staging smoke tests              |
| `scripts/`              | Staging deploy guard, live smoke test, blast-radius test runner                |
| `docs/`                 | Threat model, auth contract, support matrix and ADRs ([index](docs/README.md)) |

## Develop

Requires Node 22+ and pnpm 9.

```bash
pnpm install
pnpm typecheck && pnpm test     # full suite
pnpm test:changed               # only packages touched since origin/dev, plus dependents
pnpm --filter @agentkit-mcp/worker dev   # local Worker on http://127.0.0.1:8787/mcp (auth disabled on loopback)
```

Configuration (Worker vars or environment):

| Variable                          | Meaning                                                                                                                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_RESOURCE_URL`                | Public MCP endpoint; also the OAuth audience this instance accepts                                                                                                                                  |
| `OAUTH_ISSUER`                    | AgentKit authorization server, e.g. `https://agentkit.best`                                                                                                                                         |
| `OAUTH_JWKS_URL`                  | Optional JWKS override; defaults to `<issuer>/.well-known/jwks.json`                                                                                                                                |
| `AUTH_MODE`                       | `required` (default), `optional` (anonymous public capabilities) or `disabled` (loopback only)                                                                                                      |
| `ALLOWED_HOSTS`                   | Extra Host header values to accept (comma separated); browser origins for them go in `ALLOWED_ORIGINS`                                                                                              |
| `ALLOWED_ORIGINS`                 | Extra browser origins allowed to call `/mcp`, e.g. `https://app.example` (comma separated, `*` for any)                                                                                             |
| `DEPLOY_ENV`                      | Label shown by diagnostics                                                                                                                                                                          |
| `MODULES`                         | Optional modules to enable, e.g. `gateway`; skills are always on                                                                                                                                    |
| `DB`                              | D1 binding (Worker) holding connections, catalog, approvals, policies and audit; the schema migrates itself                                                                                         |
| `DATA_ENCRYPTION_KEYS`            | Secret. JSON keyring `{"<id>": "<base64 32-byte key>"}` sealing upstream credentials                                                                                                                |
| `DATA_ENCRYPTION_KEY_ID`          | Key id for new ciphertexts; required when the keyring has more than one key (rotation re-seals on read)                                                                                             |
| `UPSTREAM_ALLOW_PRIVATE_NETWORKS` | `true` lets upstreams be private hosts; refused unless `MCP_RESOURCE_URL` is loopback                                                                                                               |
| `UPSTREAM_REQUIRE_TOOL_APPROVAL`  | `true` keeps newly discovered upstream tools quarantined until the owner approves them                                                                                                              |
| `SKILLX_PACKAGES`                 | SkillX packages served next to the built-in skills, comma separated, each an exact pin `@publisher/slug@<version>@sha256:<releaseDigest>`; unset serves only the built-ins                          |
| `SKILLX_BASE_URL`                 | SkillX registry origin (bare `https://` public DNS name; IP literals, single-label and private-use names such as `.internal` are refused); defaults to `https://skillx.sh`; needs `SKILLX_PACKAGES` |
| `SKILLX_TOKEN`                    | Refused: one token would be shared by every caller, so only public SkillX packages are served until per-caller leases exist                                                                         |

## Release and deploy

- Pull requests target `dev`. Squash-merge titles must be [Conventional Commits](https://www.conventionalcommits.org/);
  they drive versions and release notes.
- `dev` publishes `vX.Y.Z-beta.N` prereleases, `main` publishes stable releases, both as GitHub Releases
  generated by semantic-release.
- CI runs lint, a Worker bundle and the tests of the packages a pull request touches; pushes to
  `dev` and `main` run the full suite and the secret scan, then release in the same workflow, so a
  release only follows a fully green push.
- `pnpm deploy:staging` deploys to `staging.mcp.agentkit.best` and refuses any other route.
  `pnpm smoke:staging` checks the live endpoint with a real MCP client.
- `LIVE_FIXTURE_URL=<fixture>/mcp LIVE_FIXTURE_KEY="$(cat <key file>)" pnpm --filter @agentkit-mcp/core exec vitest run test/live`
  runs the gateway end to end against the deployed fixture upstream over the real network.

## Licensing boundary

The gateway is Apache-2.0 and free to self-host. AgentKit commercial skills and kits are licensed
separately and are never included in this repository, its fixtures, images or release artifacts.
The bundled example skills under `packages/core/src/skills/` are written for this project and are
Apache-2.0. A self-hosted operator controls their own code and storage; see [SECURITY.md](SECURITY.md).
