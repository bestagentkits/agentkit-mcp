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
  - `mcp_diagnose` (also `mcp:discover`) returns one server's health, the same secret-free view as
    `GET /api/v1/connections/{id}/health`, with a hint naming the exact REST route to fix it. It is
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
  - Refused requests and every gateway decision are audited with error codes, never credentials or
    argument values.
- **Upstream connection auth**: a connection uses no credential, an API key, custom headers or
  per-user **OAuth**.
  - `POST /api/v1/connections/{id}/oauth/start` discovers the upstream's authorization server and
    returns the URL to open in a browser. Discovery follows the upstream's `401` challenge, RFC 9728
    protected resource metadata and RFC 8414 or OpenID Connect metadata, all through the SSRF-safe
    fetch.
  - The flow is an authorization code flow with PKCE S256 and an RFC 8707 `resource`. The client is
    a pre-registered one (pass `client` in the body), else the gateway's client ID metadata document
    at `/api/v1/oauth/client-metadata.json` (public HTTPS origins only), else dynamic registration.
  - The authorization server redirects to `/api/v1/oauth/callback`. There the single-use, 10-minute
    `state` (bound to the owner and connection, stored only as a hash next to a sealed payload) and
    the RFC 9207 `iss` are checked before the code is exchanged.
  - Tokens are sealed like any credential. They are refreshed shortly before expiry, and after the
    upstream rejects them. They are revoked (RFC 7009, when the server supports it) on delete,
    credential replacement and re-authorization. A caller can never submit an `oauth` credential
    directly, and tokens never appear in responses, logs or audit.
  - **Residual risk, consent steering**: the callback carries no gateway token, so the `state` alone
    authorizes it. Anyone who obtains a still-valid authorization URL could get a victim to approve
    it, attaching the victim's upstream account to the owner's connection. The URL is returned only
    to the owner, works once and expires after 10 minutes, and the upstream's consent screen names
    the client. Treat the URL as a secret. Binding it to a browser session would need a session layer
    the gateway does not have.
- **Test and health**: `POST /api/v1/connections/{id}/test` runs a health check (initialize plus one
  `tools/list` page; it never calls a tool or changes the catalog) and renews an OAuth grant once
  after a `401`. `GET /api/v1/connections/{id}/health` reports status, last success, last error code
  and time, an OAuth summary (issuer, scope, expiry, whether it can be refreshed) and a next-step hint.
  Neither route returns a secret.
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

| Path                    | Purpose                                                                   |
| ----------------------- | ------------------------------------------------------------------------- |
| `packages/core`         | Portable gateway core: config, auth, MCP server factory, skills, HTTP app |
| `apps/worker`           | Cloudflare Workers adapter and `wrangler.jsonc` (staging only)            |
| `apps/fixture-upstream` | Credential-gated test upstream MCP server for staging smoke tests         |
| `scripts/`              | Staging deploy guard, live smoke test, blast-radius test runner           |
| `docs/adr/`             | Architecture decisions                                                    |

## Develop

Requires Node 22+ and pnpm 9.

```bash
pnpm install
pnpm typecheck && pnpm test     # full suite
pnpm test:changed               # only packages touched since origin/dev, plus dependents
pnpm --filter @agentkit-mcp/worker dev   # local Worker on http://127.0.0.1:8787/mcp (auth disabled on loopback)
```

Configuration (Worker vars or environment):

| Variable                          | Meaning                                                                                                     |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `MCP_RESOURCE_URL`                | Public MCP endpoint; also the OAuth audience this instance accepts                                          |
| `OAUTH_ISSUER`                    | AgentKit authorization server, e.g. `https://agentkit.best`                                                 |
| `OAUTH_JWKS_URL`                  | Optional JWKS override; defaults to `<issuer>/.well-known/jwks.json`                                        |
| `AUTH_MODE`                       | `required` (default), `optional` (anonymous public capabilities) or `disabled` (loopback only)              |
| `ALLOWED_HOSTS`                   | Extra Host header values to accept (comma separated); browser origins for them go in `ALLOWED_ORIGINS`      |
| `ALLOWED_ORIGINS`                 | Extra browser origins allowed to call `/mcp`, e.g. `https://app.example` (comma separated, `*` for any)     |
| `DEPLOY_ENV`                      | Label shown by diagnostics                                                                                  |
| `MODULES`                         | Optional modules to enable, e.g. `gateway`; skills are always on                                            |
| `DB`                              | D1 binding (Worker) holding connections, catalog, approvals, policies and audit; the schema migrates itself |
| `DATA_ENCRYPTION_KEYS`            | Secret. JSON keyring `{"<id>": "<base64 32-byte key>"}` sealing upstream credentials                        |
| `DATA_ENCRYPTION_KEY_ID`          | Key id for new ciphertexts; required when the keyring has more than one key (rotation re-seals on read)     |
| `UPSTREAM_ALLOW_PRIVATE_NETWORKS` | `true` lets upstreams be private hosts; refused unless `MCP_RESOURCE_URL` is loopback                       |
| `UPSTREAM_REQUIRE_TOOL_APPROVAL`  | `true` keeps newly discovered upstream tools quarantined until the owner approves them                      |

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
