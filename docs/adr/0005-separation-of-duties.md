# ADR 0005: Separation of duties between invoking and managing

Status: proposed. Records a decision already implemented; the owner accepts or revises it. Management
meta-tools are not added; [ADR 0007](0007-exposure-profiles-and-modes.md) records that decision.

## Context

An agent steered by untrusted content could try to raise its own limits: enable a quarantined
tool, add an allow policy, delete a deny, or approve its own pending call. Scope checks alone do
not prevent this when one token carries both invoke and manage rights.

## Decision

1. **A token holding `mcp:invoke` cannot change management state.** Any non-GET request to
   `/api/v1` from such a token answers `403 separation_of_duties` and is audited, even if the token
   also holds `mcp:manage`, except creating a new collection by import
   ([ADR 0083](0083-import-intake-from-invoking-clients.md)) ([`rest-routes.ts`](../../packages/core/src/modules/gateway/rest-routes.ts),
   [`rest-helpers.ts`](../../packages/core/src/modules/gateway/rest-helpers.ts) `refuseIfInvoker`).
2. **Approvals need a different client.** The decider must be the same owner on a different OAuth
   client than the one that requested the call; the check is part of the conditional update, so it
   cannot race ([`approvals.ts`](../../packages/core/src/policy/approvals.ts)).
3. **`mcp:manage` is never a default scope** ([`scopes.ts`](../../packages/core/src/auth/scopes.ts)).
4. **No management over MCP.** The MCP endpoint exposes discovery and invocation only; there are
   no in-band tools that change connections, policies, approvals or exposure profiles, so an agent
   cannot widen its own profile or switch itself to direct exposure. Amended by
   [ADR 0051](0051-permission-mode-in-chat-and-console.md): the `permission_mode` tool lets an agent
   make the gateway ask more or deny, never less.

Tests: [`gateway-governance.test.ts`](../../packages/core/test/gateway/gateway-governance.test.ts),
[`approvals.test.ts`](../../packages/core/test/policy/approvals.test.ts).

## Rejected alternatives

- **Scope check only (`mcp:manage` suffices):** a broadly scoped agent token would govern itself.
- **Same-client approval with a confirmation prompt:** the agent controls that client's input.

## Consequences

- Users need a separate management client whose token has `mcp:manage` without `mcp:invoke`.
- **Residual risk:** a client id identifies an OAuth client, not a person. A user who gives one
  agent tokens for two clients lets it approve itself. Approval surfaces should be operated only
  by a person; a dedicated approval scope is an open option in the [auth contract](../auth-contract.md#open-items).
