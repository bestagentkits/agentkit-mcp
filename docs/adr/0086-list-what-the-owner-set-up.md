# ADR 0086: `tools/list` holds what the owner set up

Status: accepted on 2026-12-31 for issue #569. The owner may revise any decision below.

## Context

On the hosted gateway an owner's agent was listed about 100 to 116 tools: observability, MCP
federation, API Vault, Swarm, SSH, subscriptions and Build with AK, most of them for features that
owner had never set up. Every MCP client loads that list into the model's context before the first
call, and a long list of tools that can only answer "nothing here" makes the agent choose badly.
[ADR 0047](0047-compact-tool-listing.md) shortened each definition; it did not reduce their number,
and its budget test ran with one hosted feature on.

## Decision

1. **Only the listing changes.** Every tool stays registered and callable, with the same scope,
   policy, approval and rate limit checks. Listing is not authorization, so a client with a cached
   list, or an agent that read a name somewhere, keeps working.
2. **Who gets a shorter list:** a person's own agent, or a client acting for them, whose token holds
   `mcp:discover` (the callers whose list is already compact). A service or organization client, and
   a token without `mcp:discover`, is listed everything it may call, as before.
3. **What is listed:** the core (discovery and calls, skills, server info, permissions), whatever
   starts each feature together with what that start leads to, and each group whose setup exists. A
   tool named in no group is always listed, so a new tool shows up until somebody decides otherwise.
   [`listed-tools.ts`](../../packages/core/src/modules/gateway/listed-tools.ts) owns the groups and
   what unlocks each.
   **A host often reads the list once per chat and can call nothing else.** So a tool is grouped only
   when no listed tool, answer or prompt sends the agent to it, and when what it follows is not set up
   from chat in one sitting. Workflows, function undo, Swarm channels, SSH hosts, subscriptions, file
   artifacts, Build with AK and single log and trace records are therefore listed to any token that
   may use them, although that costs size. The groups left are the tools of a connected server or API
   collection, the decision layer, the first held call, incidents, diagnostic shares and rarely needed
   diagnostic reports. A collection shared through a workspace counts once something is shared, not on
   membership alone.
4. **One cheap query, failing open.** The switch and every setup fact are read by one query of
   indexed `EXISTS` checks, once per request that lists or reports. When it fails, everything is
   listed.
5. **One switch.** `tool_listing` in chat and `GET`/`PUT /api/v1/tool-listing` in the management
   API set "show all tools" for the owner, across their clients; each change is audited.
   `GATEWAY_LIST_ALL_TOOLS` is the instance's default for owners who never chose (default off).
6. **The agent can find the rest.** `server_info` answers `unlistedTools`: each group left out, what
   unlocks it, its tool names and how to list everything.
7. **Gateway views keep their buttons.** For a client that declared MCP Apps, an unlisted tool that a
   view is linked to stays listed with `_meta.ui.visibility: ["app"]`: the view may call it, the
   model is not offered it.
8. **Hybrid exposure lists the reads an owner has used.** A used read that the owner's policy runs
   without approval fills a hybrid listing whether it is `read` by the gateway or only by the
   upstream's `readOnlyHint`. This replaces the `trustAnnotations` condition of
   [ADR 0007](0007-exposure-profiles-and-modes.md): without it a new owner's list held none of the
   tools they used every day. Listing runs nothing that `mcp_call_tool` would not run. It does put
   that upstream's capped and scrubbed definition into the host's tool list after the owner's first
   use. `trustAnnotations` is still stored and reported, and no longer changes behaviour.

## Measured

Estimated tokens (characters / 4) of `tools/list` with the hosted flags of
`apps/worker/wrangler.jsonc`;
[`tool-listing.test.ts`](../../packages/core/test/gateway/tool-listing.test.ts) asserts them:

| Owner              | Token               | Everything listed | What this ADR lists |
| ------------------ | ------------------- | ----------------- | ------------------- |
| New                | discover and invoke | 34 tools, 5,269   | 19 tools, 2,480     |
| New                | every scope         | 116 tools, 23,486 | 77 tools, 13,934    |
| One API collection | discover and invoke | 34 tools, 5,269   | 32 tools, 4,901     |
| One API collection | every scope         | 116 tools, 23,486 | 100 tools, 20,069   |

"Everything listed" includes `tool_listing` itself.

## Consequences

- **The 2,000-token target of ADR 0047 is not met**: a new owner's agent is listed 2,480. The four
  workflow and file tools a new owner can reach from chat account for about 610 of it. Shortening the
  compact summaries across the gateway's tools is open work; its test stays red until then or until
  the owner changes the target.
- A host that cached `tools/list` sees a newly unlocked group when it next lists or reconnects. On the
  2026-07-28 era a `subscriptions/listen` stream is notified; a 2025-era client reconnects, which
  `server_info` and `tool_listing` say. The tool stays callable meanwhile.
- A new gateway tool needs a decision: leave it in no group (always listed) or add it to one. A test
  fails when a listed tool or prompt names a tool the list leaves out.
- The switch is also on the web console's Settings, Permission mode page.
