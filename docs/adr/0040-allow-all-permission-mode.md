# ADR 0040: Allow-all permission mode with connection and tool overrides

Status: accepted for [#184](https://github.com/bestagentkits/agentkit-mcp/issues/184) on 2026-12-17
by the owner-directed run that implemented it. The owner may revise any decision below. Decision 1 was
reversed on 2026-12-23 by [ADR 0050](0050-automatic-permission-preset.md): Automatic is now the preset.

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
   (`*`) `invoke` `allow` rule; `default` is none. Setting the mode replaces the user-level `invoke`
   `allow` and `approve` rules in one batch with its audit record (`gateway.permission_mode.set`,
   naming the rules removed), so an earlier account-wide `approve` cannot silently keep holding
   calls. An account-wide `deny` (a kill switch written through `POST /policies`) is never removed by
   the mode and still wins; the mode then reads `custom`, as do other account-wide rules.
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
   actor gets `403 principal_not_allowed`, audited, and the same holds for an `auto` override. Anyone
   with a management token may still tighten (`ask`, `deny`) or `inherit`. Separation of duties
   already refuses any change from a token that can invoke tools, so an agent cannot turn the mode
   on for itself. By owner decision on 2026-12-17
   ([#186](https://github.com/bestagentkits/agentkit-mcp/issues/186)), `POST /policies` keeps its
   existing contract: a delegated or enterprise principal may still add an `allow` rule there (only
   a service principal is refused), which has the same effect.
6. **The console only shows the mode.** Like an approval decision, waiving approvals is never made
   from the console: its proxy does not replay `PUT /permissions` or overrides, so a script in the
   page cannot lift a control. The Approvals page shows the mode and its overrides. The trusted
   account page (ak-web) is the hosted surface for changing it. Amended by
   [ADR 0051](0051-permission-mode-in-chat-and-console.md): the console can also tighten, through one
   route that never loosens.

## Consequences

- With allow-all on, write and destructive tools run on the agent's word alone. That is the owner's
  explicit choice; the audit log, traces and usage data still record every call.
- The per-owner policy cap (200) bounds overrides. A refused insert removes nothing.
- Imported REST operations had an `ask` rule of their own that held calls under allow-all.
  [ADR 0050](0050-automatic-permission-preset.md) (decision 8) removed it.
