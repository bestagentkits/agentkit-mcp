# ADR 0050: Automatic permission preset, review as a choice

Status: accepted for [#281](https://github.com/bestagentkits/agentkit-mcp/issues/281) by owner decision
on 2026-12-23. It reverses decision 1 of [ADR 0040](0040-allow-all-permission-mode.md); the rest of
that ADR stands.

## Context

An account that chose nothing had every call that is not a `read` held for approval, so an unattended
agent stopped at its first write. The owner decided that there is no approval procedure by default:
people who want one turn it on. "Ask" was stored as no rule, so an owner who chose to be asked looked
the same as one who never chose, and the preset could not change safely.

## Decision

1. **Automatic is the preset.** For an account that never chose a mode, the risk default allows a call
   instead of holding it, with the audited reason `automatic_mode`. The operator can set
   `PERMISSION_PRESET=review` to keep asking.
2. **The preset sits below every rule.** It replaces only the last step of the lattice. Any `deny`,
   then any `approve`, still wins, and tool state gates, scopes, exposure profiles, discover rules and
   limits are unchanged. A caller of `decide` that does not state the mode gets the asking default.
3. **Choosing is stored.** `permission_choices` records that an owner chose. Their rules then say which
   mode it is: an account-wide `allow` is `allow_all` (Automatic), none is `default` (Review risky
   actions). Removing the `allow` rule therefore asks again instead of falling back to the preset.
   An account-wide `allow` or `approve` rule written through `POST /policies` counts as choosing; a
   `deny` is a stop, not a mode.
4. **Older accounts are told first.** The migration keeps every recorded choice. Any other account
   with a connection keeps asking until a call the risk default holds announces the switch, 24 hours
   ahead. Held calls repeat the same date until then, so a lost answer does not use the notice up. The
   console shows it too, and choosing any mode cancels the switch. The announcement never rides on a
   call nested in a workflow, function, batch or Code Mode run or made by an upstream view, where the
   owner would not see it. For the same reason a call of a delegated or enterprise principal repeats a
   date but never starts the period.
5. **It covers the owner's own calls only.** A member calling a shared collection keeps the
   workspace's approvals. A service principal keeps `approval_unavailable` until
   [#285](https://github.com/bestagentkits/agentkit-mcp/issues/285) lets its owner choose for it.
   The same holds for Automatic the owner chose: an account-wide `allow` rule no longer covers a
   member's call. An `allow` on the collection, environment or operation does, as a decision about
   what is shared.
6. **Loosening through the permission routes stays with a person.** Under Automatic, removing an `ask`
   or `deny` rule waives approvals as `auto` does, so a delegated or enterprise principal cannot put
   anything weaker in place of one through `/permissions`. The check runs in the batch of the change, so
   a rule the person sets meanwhile is kept. `POST` and `DELETE /policies` and `PUT
   /connections/{id}/policy` keep the contract the owner chose on
   [#186](https://github.com/bestagentkits/agentkit-mcp/issues/186).
7. **The API values stay** `allow_all` and `default`, so existing clients keep working. `GET
   /permissions` adds `source` and `upcoming`.
8. **Imports and replays follow the mode** ([#283](https://github.com/bestagentkits/agentkit-mcp/issues/283)).
   An imported REST operation gets no Ask rule of its own, the rules earlier imports wrote are removed,
   and a replay is decided like the call it repeats. The migration keeps those rules in a shared
   collection where the owner set Auto on the collection, an environment or the operation, because
   that Auto never reached members while the Ask outranked it; the owner lifts them with `inherit`.
   Deleting an operation now removes only its Auto: a person's Ask or Deny stays for the operation a
   rollback or an import brings back. Under Review risky actions an imported read now
   runs and everything else asks, as for an operation entered by hand. A new or changed definition is
   still quarantined until a person approves it.

## Consequences

- By default write and destructive tools run on the agent's word alone, including when content the
  agent read steers it. The audit log, `deny` rules, scopes and exposure profiles are the remaining
  controls. The [threat model](../threat-model.md) records this as accepted by the owner.
- Other holds are separate decisions and stay for now: functions and API drafts
  ([#286](https://github.com/bestagentkits/agentkit-mcp/issues/286)), Swarm runs
  ([#287](https://github.com/bestagentkits/agentkit-mcp/issues/287)).
- An older account whose risky calls all come from workflows, functions, Code Mode or delegated actors
  is never told, so it keeps asking until its owner chooses.
- Delegated and enterprise principals act on the linked owner's account, so its mode covers their
  calls. So does a tool call made by an upstream MCP Apps view
  ([ADR 0026](0026-upstream-mcp-apps-federation.md)), which the approval hold stopped before.
- An operator who changes `PERMISSION_PRESET` from `review` to `automatic` later switches the accounts
  created in between without a notice.
- An owner who counted on the Ask of imported operations while an Auto rule covered the collection or
  the account now has to set Ask on those operations.
- An older build ignores the new table and asks again. It does not bring back the Ask rules of
  imported operations, though, and it lets an account-wide `allow` cover members of a shared
  collection, so roll back together with the database (D1 Time Travel) once API Vault shares exist. It does not record a
  choice either: an owner who goes back to `default` on it has to choose again after rolling forward.
