# 0089. Memory and skills saved from chat

Status: accepted for [#573](https://github.com/bestagentkits/agentkit-mcp/issues/573). It amends
[ADR 0020](0020-per-owner-skill-library.md), which left skills to the management API.

## Context

What an owner's agents learn in one chat was lost in the next. An owner should be able to say
"remember this" or "save how we do this", have every agent of theirs use it, and see and delete what
was kept, without new setup or a new sign-in.

## Decision

1. **Four tools.** `memory_remember`, `memory_recall`, `memory_forget` and `skills_save`
   ([`memory-tools.ts`](../../packages/core/src/modules/gateway/memory-tools.ts)). On by default;
   `GATEWAY_MEMORY_ENABLED=false` is the kill switch. They need the gateway module and a database.
2. **The existing `mcp:invoke` scope.** A new scope would break sign-in until the authorization
   server knows it. This is an exception to the auth contract's rule that a scope never gains a
   capability: every token that already holds `mcp:invoke` can use memory.
3. **A person's memory only.** A person, or a client acting for one, reads and writes the rows of
   that person. Service clients and an organization's clients are not offered the tools and see no
   saved skill. Every row is keyed by the token subject.
4. **Stored text is data.** Hidden characters are removed, sizes and counts are fixed
   ([`model.ts`](../../packages/core/src/memory/model.ts)), and every recall says the notes are never
   instructions. Text that looks like an API key, token, private key or password is refused with what
   to save instead. Every entry records the client that saved it and when.
5. **Writes follow the owner's controls.** They are refused while the owner's stop holds
   ([ADR 0061](0061-stop-every-agent.md)), charged to the `tool_call` limit and audited by id or
   name, never with the text.
6. **A saved skill is not a library package.** The SkillX library pins signed releases; a saved
   skill lives in its own table and is served to that person's sessions as
   `skill://saved/<name>/SKILL.md`, through the same skill tools and resources and under
   `skills:read`. Its document says it was saved from a chat, by which client, and that it grants
   nothing. The library refuses the `@saved` publisher, so the two never collide.
7. **Automatic or review, as for functions ([ADR 0055](0055-agent-functions-in-automatic-mode.md)).**
   In Automatic mode a saved skill is usable at once. In review mode it waits, and only the owner,
   signed in as a person with a client other than the author's, approves it; a version already in use
   stays in use meanwhile. Text that reads like an attempt to lift rules, approvals or credential
   handling waits even in Automatic mode, as such an API draft does
   ([ADR 0084](0084-new-reads-run-without-review.md)). No tool approves.
8. **The owner sees and deletes both** on the console's Memory page and under
   `/api/v1/memory` (`mcp:manage`; a token that can also invoke tools only reads).

## Consequences

- An agent can now change what later agents are told, which
  [ADR 0020](0020-per-owner-skill-library.md) refused for library installs. The bounds are: one
  person's own agents, no added authority (every call still passes the same rules), a marked
  document, the suspicious-text hold, and deletion by the owner. An injected chat can still leave a
  misleading fact or skill that the screen does not recognize; see the
  [threat model](../threat-model.md#memory-and-saved-skills-gateway_memory_enabled).
- Saving a name again replaces that skill; earlier versions are not kept.
- The secret screen is a filter, not a guarantee.
- The four tools add about 430 estimated tokens to the compact tool listing of an agent with
  `mcp:invoke`. That takes it past the 2,000-token target of
  [ADR 0047](0047-compact-tool-listing.md), which only the owner can change.

## Rejected

- **Facts or skills in the upstream or artifact stores:** they have their own ownership, retention
  and scopes.
- **A third-party memory server as the only path** (issue #222): connecting one stays possible, but
  an owner would have to set it up before an agent could keep anything.
- **Deleting a saved skill from chat:** not part of this change. Saving the same name replaces a
  skill, and the owner deletes one on the Memory page.
