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
  credentialed cross-origin redirects refused). Agents use five
  meta-tools instead of loading every upstream tool:
  - `mcp_list_servers`, `mcp_search_tools` (BM25), `mcp_list_tools`, `mcp_get_tool` need `mcp:discover`;
  - `mcp_call_tool` needs `mcp:invoke` and runs the owner's policies: tools that are not read-only
    return `approval_required`, and a different client of the owner approves the exact call once.
    It only calls tools the caller could discover (enabled, not quarantined, not hidden by a
    `discover` deny). An approval is single use and is consumed when the call starts, so a call
    whose upstream then fails needs a new approval.
    - Arguments are checked against the tool's catalogued input schema before any approval or
      upstream call. The dialect is JSON Schema 2020-12 when `$schema` is absent or names no
      recognizable draft; draft-04, draft-06 (checked as draft-07), draft-07 and 2019-09 apply
      when `$schema` names them, and draft-03 or older is refused. A mismatch returns
      `invalid_arguments` naming the failing argument as a JSON Pointer, for example
      `"/items/1/name"`, and the failing keyword (never schema text such as `const`, `enum` or
      pattern values); it never reaches an approver or the upstream and never uses up an approval.
    - Some keywords are not asserted, so the upstream remains the authority for them: `format` is
      treated as an annotation, as 2020-12 specifies, and a `pattern` that is a valid regular
      expression only without the Unicode flag (for example `\_`) is skipped. A `patternProperties`
      key of that kind refuses the schema, because skipping it would change what
      `additionalProperties` covers.
    - The check is bounded: only local `$ref`s (nothing is ever fetched), limits on schema size,
      depth, node count, enum length and pattern length, no nested unbounded quantifiers in
      patterns, and a work budget on reference resolution that grows with the arguments (1,000
      plus 4 per argument value, so a list of referenced models is not refused for its length).
      These checks cover every subschema a reference can reach, including ones under vendor
      keywords. Arguments are capped at 20,000 values, 64 levels and 1 MiB serialized. Under a
      schema that uses `uniqueItems`, arguments whose arrays are all duplicate-free are checked in
      linear time at any size; once any argument array contains duplicates, every argument array is
      capped at 1,000 items (`invalid_arguments` with keyword `size`). A schema outside these
      bounds, or one using `$dynamicRef`, returns `schema_unsupported`. This is deliberately fail-closed with no opt-out: the gateway never
      forwards arguments it could not check, so such a tool cannot be called through the gateway
      until its upstream simplifies the schema.
    - Everything the upstream sends for one call is capped at `UPSTREAM_MAX_RESULT_BYTES` (2 MiB by
      default), counted as it streams. A larger result is refused with `too_large`, never
      truncated; the tool may still have run upstream, so ask for less data rather than retrying a
      write.
    - Cancellation: when the caller's HTTP request is closed or aborted, the upstream request is
      aborted too, for streamed (SSE) and plain JSON responses alike; the Worker enables
      `enable_request_signal` so a disconnect reaches the request signal. Because serving is
      stateless, a `notifications/cancelled` sent as a separate request reaches a fresh server
      instance and cannot cancel a call in flight; close the request instead.
    - Progress: when the caller sends a `progressToken`, upstream `notifications/progress` are relayed
      on the caller's response stream: only increasing values, at most 1000 per call and one per
      100 ms (a burst is coalesced to its latest update), `total` only when it is at least the
      progress and does not shrink, and messages scrubbed of credentials (also URL-encoded or
      base64) and of control, zero-width, bidi and Unicode tag characters. A caller that forces
      plain JSON responses gets no mid-call progress, only the result.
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
| `UPSTREAM_MAX_RESULT_BYTES`       | Bytes one `mcp_call_tool` result may use: whole bytes, 1 to 33554432 (32 MiB), default 2097152 (2 MiB)                                                                                              |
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
