# ADR 0006: Optional modules, with skills independent of them

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

The gateway grows by capability (MCP over MCP now; Build with AK, Contributor and Account services
later). Each needs its own storage, secrets and scopes, and a self-hosted operator may want only
some of them. A failure in one capability must not take down skill delivery, which every
deployment serves.

## Decision

1. **A module seam** ([`modules/module.ts`](../../packages/core/src/modules/module.ts)): a module
   declares its id, the scopes it enforces, an availability check, MCP tools registered per request
   for a principal, and HTTP routes under `/api/v1/`.
2. **Explicit opt-in.** A module runs only when listed in `MODULES` and available; an unknown id is
   a startup error ([`http-app.ts`](../../packages/core/src/http-app.ts) `resolveRuntime`,
   [`registry.ts`](../../packages/core/src/modules/registry.ts)).
3. **Scopes follow modules.** Protected resource metadata advertises a module's scopes only while
   it is enabled.
4. **Skills are not a module.** Skills and diagnostics work with every module disabled or failing.
5. **Storage failure degrades, not fails.** If schema migration fails, module tools drop out of
   that request and module routes answer `503`; skills keep serving.
6. **Unavailable modules say why** in `server_info`, for example a missing database or keyring.

Tests: [`modules.test.ts`](../../packages/core/test/modules.test.ts).

## Rejected alternatives

- **Separate deployments per capability:** duplicates auth, transport and hosting for every
  service and breaks the one-endpoint goal.
- **Everything always on:** forces every operator to provision storage and secrets they do not use.

## Consequences

- New first-party services land as modules with their own scopes and tests, not as changes to the
  core request path.
- A module's absence from the tool list is a convenience; enforcement still happens in each tool
  and route.
