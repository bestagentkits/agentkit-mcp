# ADR 0054: A compatible tool change does not stop an agent

Status: accepted for [#284](https://github.com/bestagentkits/agentkit-mcp/issues/284) on 2026-12-23
by the owner-directed run that implemented it, under the owner's direction that agents run without an
approval procedure by default and that whoever wants review turns it on. It narrows the drift
quarantine of the catalog for accounts in Automatic mode ([ADR 0050](0050-automatic-permission-preset.md)).

## Context

Any change of a tool's definition quarantined it until a person approved the new one. An upstream that
fixed a typo in a description at night stopped every agent that used the tool, and the agent only heard
that there was no such tool. Letting the new definition through instead would open the door quarantine
closes: a description is text the model reads, so a new one can carry instructions nobody has seen.

## Decision

1. **Keep the approved definition, not the new one.** In an account in Automatic mode, a tool whose
   change is compatible keeps running on the definition that was approved. The new one is stored beside
   it (`pendingUpdate`). Agents never see it, in no listing, search or answer. The fingerprint stays, so
   approvals, workflows and pins stay valid. This answers both sides: a change of wording stops nobody,
   and reaches nobody unreviewed.
2. **Compatible is what the gateway can prove from the definitions**
   ([`definition-change.ts`](../../packages/core/src/catalog/definition-change.ts)). Arguments that fit
   the approved input schema still fit, results still fit the approved output schema, no safety hint was
   withdrawn, the tool is not newly declared destructive, and the MCP Apps view link is the same. Wording
   does not count. A new optional field is compatible, with or without a default, unless the approved
   schema already let the caller use that name: a map with names of its own, an inner object that names
   no field, a pattern, a branch. The one assumption is that a caller does not invent names where the
   approved schema names fields and says nothing about others.
   Whatever it cannot decide counts as breaking: a changed schema that uses references, a keyword it
   does not compare, another default of a known field, a schema over 128 KiB, or more changes in one
   refresh than its comparison budget covers. Another `$schema` draft counts only where the schema uses
   keywords that the drafts read differently.
3. **A breaking or riskier change stops that tool alone**, as before. The gateway stores why, as fixed
   codes (`changeReasons`), for the person and for the agent.
4. **The agent learns what to do.** A call of a new or changed tool that the caller could otherwise
   discover answers `tool_quarantined` instead of `tool_not_found`: what kind of change it was, that a
   person approves it, that repeating does not help, and to go on with the rest. It carries no upstream
   text. A tool hidden by the profile, a rule, or a manager's hold still answers `tool_not_found`.
5. **The person switches when they want to.** Approving the waiting fingerprint puts the new definition
   in place. The console offers it on the tool's page. No attention item is raised, since nothing waits,
   and `mcp.tool.schema_changed` is sent when the person switches, not while the definition waits.
6. **Who reviews keeps reviewing.** An account that chose to review, one with an account-wide `ask` or
   `deny`, and an instance with `UPSTREAM_REQUIRE_TOOL_APPROVAL` quarantine every change, now with a note
   when it was a compatible one. Switching to review applies from the next refresh. A manager's hold
   stays a hold, and a REST operation, whose definition is what the gateway itself sends, is quarantined
   on any change ([ADR 0033](0033-governed-rest-connections.md)).
7. **A service client follows its owner's setting.** Refreshes run without a token, so the client's row
   keeps the mode of the newest one (`service_tenants.agent_mode`), like its hosts
   ([ADR 0052](0052-service-agent-access-in-the-token.md)). The preset never covers it.

## Rejected alternatives

- **Let a compatible definition through at once.** Its text reaches the model unreviewed, which is the
  attack quarantine exists for.
- **Take the new schema and keep the old wording.** The wording inside the schema has the same problem,
  and the tool would run on a definition that neither the upstream nor the person ever wrote.
- **Quarantine only when the wording looks suspicious.** Nobody can tell reliably, and a miss is silent.

## Consequences

- A tool can run for a long time on an older description. Its new optional fields stay unknown to agents
  until a person switches.
- The comparison reads what the upstream declares. An upstream that changes what a tool does without
  saying so was never caught, and still is not.
- An upstream can lie about compatibility only in ways that leave the agent's view unchanged. Calls that
  no longer fit are refused by the upstream, as between two refreshes today.
- Turning MCP Apps views off for a connection drops the link from the fingerprint of its tools. In
  Automatic mode that is a compatible change too, so the tools keep running and offer the definition
  without the link as the newer version.
- Resources and prompts are not covered: they carry content rather than a contract, so any change still
  waits for approval.
