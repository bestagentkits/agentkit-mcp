# ADR 0093: Agents write skills into the library

Status: accepted (2027-01-02, issue #624). It supersedes the "no upload tool" point of
[ADR 0092](0092-uploaded-skills.md).

## Context

The owner asked for an MCP tool that creates a skill in their skill library. `memory save_skill`
([ADR 0089](0089-memory-and-saved-skills-from-chat.md)) keeps one short SKILL.md on the Memory page;
it holds no references, scripts or assets and is not in the library. ADR 0092 rejected an upload
tool because an agent could widen its own instructions. The owner has now asked for it, so the
question is what bounds it.

## Decision

1. **One tool, `skills_create`** ([`skill-authoring-tools.ts`](../../packages/core/src/modules/gateway/skill-authoring-tools.ts)).
   It is not in the core listing ([ADR 0091](0091-a-fixed-core-of-tools.md)): agents find it with
   `mcp_search_tools`. The gateway writes SKILL.md itself from the name, description and
   instructions, and marks the description "Agent-written:".
2. **The existing `mcp:invoke` scope**, as for `memory`, so no sign-in changes. Every token already
   issued with it gains this. A person or their delegated actor only. It needs the gateway module,
   `SKILL_LIBRARY_ENABLED` and `GATEWAY_MEMORY_ENABLED`; either switch removes the tool.
3. **Usable at once only when nothing asks for a look**: the owner works in Automatic mode, the text
   does not read like an attempt to lift rules, and every file is text. Otherwise it is held. Turning
   on a skill an agent wrote needs a person signed in on a client other than its author, naming the
   revision they read, so a change made meanwhile is not approved unseen.
4. **An agent replaces only what an agent wrote**, asked for with `replace`. The owner's uploads are
   never touched, and uploading over an agent's skill makes it the owner's. A skill that is on is not
   replaced by one that would be held (an injected chat cannot take a working skill away this way);
   one the owner turned off stays off. Earlier versions are not kept.
5. **Same controls as memory**: refused under the owner's stop, charged to `tool_call`, audited with
   the name, outcome and file count and never the text. Secrets are refused. Agent-written skills
   have their own bounds inside the library's
   ([`uploaded-skills.ts`](../../packages/core/src/skills/uploaded-skills.ts)).
6. **Not used by Swarm runs**, like skills saved from chat. Skills the owner uploaded are (issue #627).

## Consequences

- An agent can now leave instructions and scripts that the owner's other agents read. The gateway
  runs none of them, but a host that loads the skill might. The screen catches phrases, not what a
  script does: an owner who wants to read every skill first works in review mode.
- Delete and disable stay with the owner in Console > Skills.

## Rejected

- **A new `skills:write` scope:** it needs an authorization server change, consent copy and a new
  sign-in before anyone can use the feature.
- **Extending `memory save_skill` with files:** its skills live apart from the library the owner
  asked about, and the core listing would grow.
- **Keeping the approved version while a change waits:** it needs a second copy of every file. Saving
  under a new name loses nothing.
