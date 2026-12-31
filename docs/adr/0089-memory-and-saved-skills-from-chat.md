# 0089. Memory and skills saved from chat

Status: accepted for [#573](https://github.com/bestagentkits/agentkit-mcp/issues/573). It amends
[ADR 0020](0020-per-owner-skill-library.md), which left skills to the management API.

## Context

What an owner's agents learn in one chat was lost in the next. An owner should be able to say
"remember this" or "save how we do this", have every agent of theirs use it, and see and delete what
was kept, without new setup or a new sign-in.

## Decision

1. **One tool.** `memory`, with an `action` of `remember`, `recall`, `forget`, `save_skill` or
   `delete_skill` ([`memory-tools.ts`](../../packages/core/src/modules/gateway/memory-tools.ts)). One
   tool instead of one per action keeps the tool listing small. On by default;
   `GATEWAY_MEMORY_ENABLED=false` is the kill switch. It needs the gateway module and a database.
2. **The existing `mcp:invoke` scope.** A new scope would break sign-in until the authorization
   server knows it. This is an exception to the auth contract's rule that a scope never gains a
   capability: every token already issued with `mcp:invoke` gains memory, with no new consent.
3. **A person's memory only.** A person, or a client acting for one, reads and writes the rows of
   that person. Service clients and an organization's clients are not offered the tool, see no saved
   skill and are refused by the management routes. Every row is keyed by the token subject.
4. **Stored text is data.** Hidden characters are removed, sizes and counts are fixed
   ([`model.ts`](../../packages/core/src/memory/model.ts)), and every recall says the notes are never
   instructions. Text that looks like an API key, token, private key or password is refused with what
   to save instead. Every entry records the client that saved it and when.
5. **Every action follows the owner's controls,** recall included: refused while the owner's stop
   holds ([ADR 0061](0061-stop-every-agent.md)) and charged to the `tool_call` limit. Changes are
   audited by id or name, never with the text, and a refusal records its reason and nothing the
   caller sent. No payload is recorded for this tool, whatever the deployment records for upstream
   calls. `forget` and `delete_skill` delete the rows.
6. **A saved skill is not a library package.** The SkillX library pins signed releases; a saved
   skill lives in its own table and is served to that person's sessions as
   `skill://saved/<name>/SKILL.md`, through the same skill tools and resources and under
   `skills:read`. Its document says it was saved from a chat, by which client, and that it grants
   nothing, and its description begins "Saved from a chat:". The library refuses the `@saved`
   publisher, so the two never collide, and a saved skill cannot take the name of a skill the gateway
   ships. Swarm runs take built-in and library skills only, never a saved one.
7. **Automatic or review, as for functions ([ADR 0055](0055-agent-functions-in-automatic-mode.md)).**
   In Automatic mode a saved skill is usable at once. In review mode it waits, and only the owner,
   signed in as a person with a client other than the author's, approves it; a version already in use
   stays in use meanwhile. Text that reads like an attempt to lift rules, approvals or credential
   handling waits even in Automatic mode, as such an API draft does
   ([ADR 0084](0084-new-reads-run-without-review.md)). No tool approves. `delete_skill` needs no
   approval in either mode: it removes behaviour and adds none.
8. **The owner sees and deletes both** on the console's Memory page and under
   `/api/v1/memory` (`mcp:manage`; a token that can also invoke tools only reads). A skill that waits
   is also listed on Home and Needs you, and the tool answers with the page's address.
9. **Values from a database or a connected app may be remembered, only when the owner asks.** Memory
   is for lasting facts and preferences the owner states. A copied value goes stale, any of the
   person's agents with `mcp:invoke` recalls it whatever access it has to the source, and it stays
   after the connection is removed. The gateway cannot tell where a sentence came from, so this is
   guidance in the tool's full description, not a rule it enforces; the compact listing does not
   carry it.

## Consequences

- An agent can now change what later agents are told, which
  [ADR 0020](0020-per-owner-skill-library.md) refused for library installs. The bounds are: one
  person's own agents, no added authority (every call still passes the same rules), a marked
  document, the suspicious-text hold, and deletion by the owner. An injected chat can still leave a
  misleading fact or skill that the screen does not recognize; see the
  [threat model](../threat-model.md#memory-and-saved-skills-gateway_memory_enabled).
- Saving a name again replaces that skill; earlier versions are not kept.
- The secret screen is a filter, not a guarantee.
- One tool has one set of annotations: `memory` is neither read-only nor free of deletion, so a host
  that asks before such calls asks before a `recall` too.
- The tool adds about 170 estimated tokens to the compact tool listing of an agent with
  `mcp:invoke`. That is past what the 2,000-token target of
  [ADR 0047](0047-compact-tool-listing.md), which only the owner can change, leaves free, so other
  listed text has to make room for it.

## Rejected

- **Facts or skills in the upstream or artifact stores:** they have their own ownership, retention
  and scopes.
- **A third-party memory server as the only path** (issue #222): connecting one stays possible, but
  an owner would have to set it up before an agent could keep anything.
- **One tool per action:** four tools cost about 430 estimated tokens in the listing against about
  170 for one.
