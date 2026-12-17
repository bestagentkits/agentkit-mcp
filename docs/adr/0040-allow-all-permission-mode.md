# ADR 0040: Allow-all permission mode with connection and tool overrides

Status: accepted for [#184](https://github.com/bestagentkits/agentkit-mcp/issues/184) on 2026-12-17
by the owner-directed run that implemented it. The owner may revise any decision below.

## Context

The owner asked for a mode in which tools, skills and APIs of every MCP connector connected to the
gateway run without the approval process, and that users can still customize. By default the gateway
runs read-only tools directly and holds every other tool for a person's approval of the exact call
(`evaluate.ts`). The policy lattice already has user, connection and tool `invoke` rules: any `deny`
wins, then any `approve`, then any `allow`, then the risk default.

## Decision

1. **Allow-all is a per-account opt-in, not a new default.** The instance default is unchanged. Each
   owner chooses `default` or `allow_all` with `PUT /api/v1/permissions`.
2. **It is the existing lattice, not a second policy system.** `allow_all` is exactly one user-level
   (`*`) `invoke` `allow` rule; `default` is none. Setting the mode replaces every user-level `invoke`
   rule in one batch with its audit record (`gateway.permission_mode.set`), so an earlier
   account-wide `approve` cannot silently keep holding calls. Other account-wide rules written through
   `POST /policies` read back as `custom`.
3. **Overrides use the API Vault vocabulary.** `PUT /api/v1/permissions/overrides` sets one connection
   or one tool to `inherit` (no rule), `auto` (`allow`), `ask` (`approve`) or `deny`, replacing every
   `invoke` rule at exactly that target (`gateway.permission_override.set`). The most restrictive rule
   wins, so under allow-all a connection or tool `ask` or `deny` still holds or refuses its calls, and
   under `default` an `auto` override skips the prompt for one connection or tool.
4. **Only approval prompts are waived.** Allow-all never lifts the tool state gates (disabled,
   quarantined, drifted or stale tools), token scopes, exposure profiles, discover rules, rate limits
   or budgets, and every call is still audited with its decision reason (`policy_allow`).
5. **Only a person can waive approvals.** Turning on allow-all needs a principal that could decide
   approvals (`canDecideApprovals`: a person signed in directly). A service principal or delegated
   actor gets `403 principal_not_allowed`, audited. A service principal may set `ask` or `deny`
   overrides, never `auto`, as for `POST /policies`. Separation of duties already refuses any change
   from a token that can invoke tools, so an agent cannot turn the mode on for itself.
6. **The console only shows the mode.** Like an approval decision, waiving approvals is never made
   from the console: its proxy does not replay `PUT /permissions` or overrides, so a script in the
   page cannot lift a control. The Approvals page shows the mode and its overrides. The trusted
   account page (ak-web) is the hosted surface for changing it.

## Consequences

- With allow-all on, write and destructive tools run on the agent's word alone. That is the owner's
  explicit choice; the audit log, traces and usage data still record every call.
- The per-owner policy cap (200) bounds overrides. A refused insert removes nothing.
- When the API Vault work adds import-default `ask` rules for imported REST operations, those rules
  hold calls under allow-all like any other `ask` until the owner sets them to `inherit` or `auto`.
