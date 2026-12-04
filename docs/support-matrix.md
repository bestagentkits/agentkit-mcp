# Host and client support matrix

Which MCP hosts and clients are known to work with the gateway, and on what evidence. A cell says
**Verified** only when a repeatable check in this repository exercises it; everything else is
**Unverified**, which means unknown, not broken. Add a host result only with a reproducible check
or a recorded run (host name and version, gateway commit, steps, outcome) in the
[Phase 0 evidence report](phase-0-evidence.md).

## Evidence sources

| ID    | Check                                                                                                                                                                                                                                                                                                | What it exercises                                                                                                                                                                                                                                                                                    |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SMOKE | [`scripts/smoke.mjs`](../scripts/smoke.mjs) (`pnpm smoke:staging`)                                                                                                                                                                                                                                   | Official TypeScript SDK client against a deployed endpoint over the network: health, protected resource metadata, `401` challenge, then legacy and auto negotiation with tool listing, compatibility tools, `resources/read` and a missing-skill error. Anonymous unless `AGENTKIT_MCP_TOKEN` is set |
| UNIT  | `pnpm test` (vitest), notably [`skills.test.ts`](../packages/core/test/skills.test.ts), [`hardening.test.ts`](../packages/core/test/hardening.test.ts), [`http-app.test.ts`](../packages/core/test/http-app.test.ts), [`gateway-tools.test.ts`](../packages/core/test/gateway/gateway-tools.test.ts) | In-process requests to the Hono app with a test issuer: both protocol eras, native `skills/list`, token acceptance, gateway meta-tools                                                                                                                                                               |
| LIVE  | [`fixture-smoke.live.test.ts`](../packages/core/test/live/fixture-smoke.live.test.ts)                                                                                                                                                                                                                | Gateway to the deployed fixture upstream over the real network (needs the fixture key; skipped otherwise)                                                                                                                                                                                            |

The SDK version is pinned in [`package.json`](../package.json) (client) and
[`packages/core/package.json`](../packages/core/package.json) (server).

## Matrix

Columns:

- **2026-07-28**: the stateless protocol era (SDK discover, no `initialize`).
- **Legacy**: 2025-era `initialize` lifecycle served statelessly.
- **Native skills**: `io.modelcontextprotocol/skills` (`skills/list`, `skills/get`, `resources/read` on `skill://`).
- **Compat tools**: `skills_search`, `skills_list_available`, `skills_read`.
- **OAuth**: the host discovers metadata from the `401` challenge, signs the user in, and calls with an accepted token.

| Host or client            | 2026-07-28             | Legacy                 | Native skills                                                                             | Compat tools     | OAuth                                                                                                      |
| ------------------------- | ---------------------- | ---------------------- | ----------------------------------------------------------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------- |
| MCP TypeScript SDK client | Verified (SMOKE, UNIT) | Verified (SMOKE, UNIT) | Partial: `resources/read` verified (SMOKE); `skills/list` verified in-process only (UNIT) | Verified (SMOKE) | Partial: challenge and metadata verified (SMOKE); token acceptance verified with a test issuer only (UNIT) |
| Claude Code               | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| Claude Desktop            | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| Cursor                    | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| VS Code                   | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |
| ChatGPT                   | Unverified             | Unverified             | Unverified                                                                                | Unverified       | Unverified                                                                                                 |

## Known limits on the evidence

- **No real sign-in yet.** Staging runs `AUTH_MODE=optional` because the staging authorization
  server cannot yet issue tokens for the staging audience ([ADR 0001](adr/0001-portable-stateless-gateway.md)).
  No host has completed OAuth against any deployment, so the OAuth column cannot become Verified
  for any host until that lands.
- **Gateway meta-tools are untested on staging with a host.** They need `mcp:discover` or
  `mcp:invoke`, which anonymous callers never hold. The meta-tools and approval flow are covered
  in-process (UNIT) and against the fixture upstream (LIVE) only.
- **Tool-call behavior is verified in-process only.** Argument validation, the result size cap,
  cancellation and progress relay are covered by UNIT
  ([`schema-validate.test.ts`](../packages/core/test/gateway/schema-validate.test.ts),
  [`gateway-call-safety.test.ts`](../packages/core/test/gateway/gateway-call-safety.test.ts),
  [`upstream-client.test.ts`](../packages/core/test/upstream/upstream-client.test.ts)). No host has
  shown progress notifications or cancelled a call through a deployment, and cancellation of a
  plain JSON response on Workers depends on the `enable_request_signal` compatibility flag, which
  no deployed check exercises yet.
- **Gateway resources, prompts and completions are verified in-process only.** First-party and
  federated `resources/list`, `resources/templates/list`, `resources/read`, `prompts/list`,
  `prompts/get` and `completion/complete`, their scope challenges and their Workers Free budgets are
  covered by UNIT with the TypeScript SDK client and a synthetic upstream
  ([`gateway-content.test.ts`](../packages/core/test/gateway/gateway-content.test.ts),
  [`content-budget.test.ts`](../packages/core/test/gateway/content-budget.test.ts)). No host has
  listed, read or attached a gateway resource or prompt through a deployment, and how a host shows
  `agentkit-mcp://` URIs or expands a wrapped template is unverified.
- **Build with AK is verified in-process only.** The `build_with_ak` tools, prompts, resources,
  scope challenges, token exchange and per-call budgets are covered by UNIT against a fake
  authorization server and a fake Build with AK API
  ([`build-with-ak.test.ts`](../packages/core/test/build-with-ak/build-with-ak.test.ts),
  [`build-with-ak-budget.test.ts`](../packages/core/test/build-with-ak/build-with-ak-budget.test.ts),
  [`token-exchange.test.ts`](../packages/core/test/auth/token-exchange.test.ts)). No deployment
  enables the module yet: the authorization server must first let the gateway client exchange
  tokens for the Build with AK audience, so no host has called a Build with AK tool through the
  gateway.
- **Native skills on a real host.** No native-capable host has listed or activated a skill from the
  gateway. Delivering a skill file is not proof that the host activates it.
- **Node adapter without a host result.** The Node adapter (`apps/node`, Docker image) exists and
  the conformance suite runs against it in process over real HTTP, next to the Workers adapter. No
  host result has been recorded against a Node deployment yet.

## Adding a host result

1. Record the host name and exact version, the gateway endpoint and commit (`/healthz` reports it),
   the auth mode, and the steps.
2. For each column, record pass, fail or not supported, with the observed error code.
3. Put the run in the [Phase 0 evidence report](phase-0-evidence.md) (or its successor record) and
   change the cell here, citing that run. Do not mark a cell Verified from documentation or vendor
   claims.
