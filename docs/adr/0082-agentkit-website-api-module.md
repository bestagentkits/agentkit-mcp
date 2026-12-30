# ADR 0082: The AgentKit website API through one first-party module

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

The AgentKit website has many API operations beyond the Account, Contributor and Build with AK APIs
that already have typed tools ([ADR 0009](0009-first-party-build-with-ak-module-and-token-exchange.md),
[ADR 0010](0010-first-party-account-and-contributor-modules.md)), and the goal is that an agent can
use every one of them that the signed-in account may use. One tool per operation would flood every
host's tool list, and each new website route would need a gateway release. The website therefore
serves an agent operations API under `<issuer>/api/v1/agent` that keeps the catalogue of
operations, checks ownership and roles, and decides for each operation whether it runs at once,
needs a confirmation, needs the person's own approval on the website, is served by a typed gateway
tool, or is not available to agents.

## Decision

1. **One optional module, `agentkit_api`, with five tools** and no tool per operation:
   `agentkit_api_search`, `agentkit_api_describe`, `agentkit_api_read`, `agentkit_api_write` and
   `agentkit_api_action`. It is available only with the token-exchange client and
   `AGENTKIT_API_AUDIENCE` (no default); `AGENTKIT_API_URL` defaults to the issuer. It reuses the
   exchange, API client, audit and error envelope of `modules/first-party-api/`.
2. **Read and write are separate scopes and separate tools.** The scopes are `site:read`,
   `site:write`, `site:admin:read` and `site:admin:write`. Each call exchanges for exactly the
   scopes of its kind that the caller holds: a read never carries a write scope, and the reverse.
3. **Admin scopes are never advertised.** An MCP client asks for every scope in
   `scopes_supported`, so advertising them would ask every person to consent to admin power. They
   are asked for with the HTTP 403 scope challenge, only when a call names an admin operation: its
   id has an `admin` path word, or the call passes `admin: true` for one whose id does not say so.
4. **The read tool runs GET operations only.** It refuses an id that does not start with `get.`
   before any exchange. Everything else goes through `agentkit_api_write`, which hosts see as
   destructive.
5. **The website decides what needs a person; the gateway relays it.** A confirmation is two calls
   to the write tool, the second with the arguments the first answer returned; the gateway keeps no
   state between them. An operation that needs approval is only prepared: the gateway has no tool
   that approves it, the agent hands the person `approvalUrl`, and `agentkit_api_action` reads the
   outcome.
6. **Every write sends an `Idempotency-Key`, and nothing promises it is honored.** Not every website
   route honors one, so a failure with an unknown outcome is never marked retryable and tells the
   agent to check the current state first.
7. **Rollout is staged.** `apps/worker/wrangler.jsonc` enables the module on staging only. The
   authorization server must register the audience and the scopes before a gateway advertises them:
   it refuses a sign-in that asks for a scope it does not know.

## Consequences

- A new website operation is usable without a gateway release, and the tool list stays at five
  tools for the whole website. The typed `account_*`, `contributor_*` and `build_with_ak_*` tools
  stay; a search result that one of them serves names it.
- A host that cannot act on a 403 scope challenge cannot obtain the admin scopes.
- A read-only operation that is not a GET cannot be run: the read tool refuses it and the write
  tool's token has no read scope. The website is expected to classify every non-GET operation as a
  change.
- For a confirmed change the gateway cannot tell whether the person saw the preview; the host's
  tool approval is that gate. Money and privilege changes do not rely on it, because they run only
  on the website under the person's own session.
