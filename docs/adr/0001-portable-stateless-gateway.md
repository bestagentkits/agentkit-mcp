# ADR 0001: Portable, stateless gateway on the official MCP SDK

Status: accepted (2026-12-03)

## Context

Issue #1 requires one codebase for the official hosted endpoint, Cloudflare Workers and Node/Docker
self-hosting, the 2026-07-28 protocol with 2025-11-25 interoperability, native Skills over MCP
(SEP-2640) and AgentKit OAuth. It forbids a bespoke JSON-RPC stack when the SDK meets the need.

## Decision

1. **Official TypeScript SDK v2, pinned exactly** (`@modelcontextprotocol/server` 2.4.0). Its
   `createMcpHandler` is a Web-standard `fetch` handler that builds a fresh server per request and
   answers both protocol eras. The SDK ships the Skills extension (`ext/skills`), which we feed
   through our own `SkillProvider` so every list, get and read is authorized per caller.
2. **Hono** for routing in every runtime adapter. `packages/core` uses Web-standard APIs only; adapters
   (`apps/worker`, later `apps/node`) only translate configuration and bindings.
3. **Stateless HTTP, no Durable Objects.** State lives in D1/R2 (Workers) or SQLite/filesystem
   (Node). Server push and stream resumability are deferred; they are the only reasons to add a
   Durable Object later, and doing so needs a new ADR.
4. **Resource-server-only OAuth.** The gateway verifies AgentKit-issued JWTs locally (JWKS, exact
   issuer, exact audience = this instance's `MCP_RESOURCE_URL`, expiry). It never issues tokens and
   never forwards an inbound token upstream.
5. **Auth modes.** `required` is the default. `optional` lets anonymous callers reach public
   capabilities (the bundled example skills and diagnostics) while still rejecting any invalid
   presented token. `disabled` is accepted only on loopback.

## Consequences

- SDK upgrades are deliberate: bump the pinned version and rerun the protocol tests.
- The staging gateway runs `optional` until the staging authorization server can issue tokens for
  the `https://staging.mcp.agentkit.best/mcp` audience; tokens for the production audience are
  refused on staging by design.
- Workers `fetch` exposes no DNS pinning, so SSRF defenses for upstream connections (#2) must rely on
  hostname and literal-address checks plus redirect re-validation; this limit is documented where
  those defenses land.
