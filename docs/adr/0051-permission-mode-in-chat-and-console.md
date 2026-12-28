# ADR 0051: The permission mode in chat and in the console

Status: accepted for [#282](https://github.com/bestagentkits/agentkit-mcp/issues/282) on 2026-12-23
by the owner-directed run that implemented it, under the owner's direction that people who want
review turn it on themselves, in the settings or with an MCP tool. It amends decision 4 of
[ADR 0005](0005-separation-of-duties.md) and decision 6 of [ADR 0040](0040-allow-all-permission-mode.md).

## Context

Automatic is the preset ([ADR 0050](0050-automatic-permission-preset.md)), so asking to be asked has
to be easy. Until now no MCP tool could read or change the mode, and the console only showed it:
"ask me before anything risky" sent the person to another page. Both limits exist so that an agent
steered by untrusted content, or a script in the console's page, cannot raise its own limits. Neither
threat gains anything from making the gateway ask more.

## Decision

1. **Tightening is open, loosening is the person's.** A change tightens when no call can run after it
   that asked or was refused before, so it puts nothing weaker in place of an `approve` or `deny` rule: choosing Review risky actions,
   setting `ask` or `deny`, or removing an `auto`. Everything else loosens: choosing Automatic, setting
   `auto`, removing an `ask` or `deny`. One service
   ([`permission-service.ts`](../../packages/core/src/modules/gateway/permission-service.ts)) makes the
   change for REST and MCP, and checks the rules it may replace inside the same batch, so a stricter
   rule set meanwhile stays. A `deny` does replace an `ask` at the same target, and the answer says so.
2. **`permission_mode` for agents.** One tool reads the mode and its overrides, tightens at once, and
   answers a request to loosen with the account page, where the person signed in directly decides. A
   client with URL elicitation sends the person there in-band. Its answer is never the confirmation: the
   repeated call reads the stored mode again.
3. **Who gets it.** A caller with `mcp:discover` and `mcp:invoke` that is the person or a delegated
   actor of theirs. A service or enterprise principal does not: an organization's client works under the
   person's settings and does not change them. The tool names only servers and tools that the exposure
   profile and the discover rules show the caller, and each change is audited with the client that made it.
4. **Review is not oversold.** `auto` overrides and REST environments set to Auto keep running without
   asking under Review. The answer lists them (`runsWithoutAsking`), the console names them, and
   `GET /permissions` returns the environments (`autoEnvironments`).
5. **One route for the console.** `POST /api/v1/permissions/tighten` accepts only `default`, `ask` and
   `deny` and never loosens, whoever calls it. It is the only permission change the console proxy
   replays. The console links to the account page for the rest.
6. **The listing stays under 2,000 tokens** ([ADR 0047](0047-compact-tool-listing.md)). The new tool
   costs about 150 estimated tokens; parameter descriptions that repeated their name or the tool's
   summary were shortened to make room, and the whole agent listing is 1,983.

## Rejected alternatives

- **Loosening from chat after a yes in the conversation:** the agent controls what it reports as a yes.
- **Loosening in the console with a confirmation dialog:** a script in the page can press it.
- **Requiring `mcp:manage` for the tool:** an ordinary agent token lacks it, so the common request would
  still need another client.

## Consequences

- An agent steered by untrusted content can now make an account ask more or refuse calls. That slows
  the person down and is visible in the answer, the settings and the audit log; the person undoes it on
  the account page. It is bounded by the `tool_call` rate limit and the policy cap (200). Overrides that
  fill the cap have to be removed before new ones fit; the account-wide mode rule is exempt from the
  cap, so the person can always choose Automatic.
- An instance with its own approval page has no account page to link to; the answers name the REST
  routes instead.
