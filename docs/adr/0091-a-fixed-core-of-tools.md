# ADR 0091: A fixed core of tools; everything else is an argument

Status: accepted on 2027-01-01 for issue #592, on the owner's request that an API endpoint, or any
other thing a module holds, must not become one MCP tool each. The owner may revise any decision below.

## Context

An owner can import API collections of hundreds of endpoints, connect databases, servers and SSH
hosts, and the gateway itself keeps gaining modules. Three things grew with that:

- the gateway's own tools: 120 for a token with every scope, about 23,600 estimated tokens. ADR 0086
  held back what an owner had not set up, so the more an owner used the gateway, the longer the list
  got, and each new module added to it;
- `hybrid` exposure filled up to 20 places with the reads an owner had used, API endpoints included,
  and `direct` listed up to 200 catalogued tools of any kind;
- the console counted and listed every API endpoint and database query as a server's tool.

Every operation is a row of the internal catalog, which carries its policy, approval and fingerprint.
That row is an index entry. It never had to be a tool a client sees.

## Decision

1. **`tools/list` holds a fixed core** for a person's agent whose token has `mcp:discover` and
   `mcp:invoke`: `server_info`, `skills_search`, `skills_read`, and the gateway's `coreTools`
   ([`listed-tools.ts`](../../packages/core/src/modules/gateway/listed-tools.ts)): search, describe,
   read, call, get a call's result, list servers, add a server, run code, memory and file upload. Its
   size depends on no setup, collection, database or module. This replaces the groups and setup facts
   of [ADR 0086](0086-list-what-the-owner-set-up.md).
2. **Any other tool of any module is an argument.** `mcp_search_tools` finds it beside connected tools,
   and `mcp_read_tool` or `mcp_call_tool` runs it from `tool` and `arguments`, with no `server`. A
   module gets this by registering its tools; it declares only `area`, a few words for the search tool's
   description. There is no per-module dispatcher tool to design, document or list. A gateway tool is
   told from a connected one by the missing `server` because an owner may name a connection anything.
3. **The call is rewritten before dispatch**
   ([`own-tools.ts`](../../packages/core/src/tools/own-tools.ts)), so the named tool's scope challenge,
   input validation, rate limit, audit and telemetry name are exactly those of a call by name. Calling
   by name still works, listed or not.
4. **Reads and writes keep separate callers.** `mcp_read_tool` carries `readOnlyHint: true`; folding a
   write into it would let a host run the write unasked. So it refuses, before anything is sent, a
   tool that is not known to only read: a gateway tool needs `readOnlyHint: true`, an API operation or
   database query its declared class, and a server's tool the owner's class or `trustAnnotations`. A
   server's own unverified hint is not enough. Search names the caller to use in `callWith`.
5. **An API operation or a database query is never listed**, in any exposure mode, pinned or not. Its
   old alias (`<connection>__<operation>`) stays callable for clients that cached it. Existing pins are
   kept, removable and without effect. This supersedes the listing of REST operations in
   [ADR 0034](0034-api-vault-collections-and-discovery.md) and of shared pins in
   [ADR 0039](0039-api-vault-sharing-and-limits.md).
6. **`hybrid` lists pinned tools only.** The fill with used reads (decision 8 of ADR 0086, and
   [ADR 0007](0007-exposure-profiles-and-modes.md) before it) is gone: it made the list change with use.
   Tools linked to an upstream's view keep the bounded allowance of
   [ADR 0026](0026-upstream-mcp-apps-federation.md), for hosts that render views.
7. **Gateway-owned views keep working.** For a client that declared MCP Apps, the one tool that opens
   each view stays listed and the view's other tools are listed for the app alone. That is at most one
   visible tool per view.
8. **Everyone else is listed what they may call, as before**: service and organization clients, and
   tokens that cannot both search and call. "Show all tools" still lists everything for the owner.
   When that choice cannot be read, the core is listed, since it reaches every other tool.
9. **Search matches words that tell.** With most tools found by search, filler words of a request ("a",
   "my", "on") no longer match; a gateway tool is ranked by its title and summary.
10. **The console separates them too.** Servers, All tools and the Home counts show MCP servers.
    Endpoints are in API Vault and queries in Databases, where the command palette now leads.
    `GET /tools` takes `kind`; without it the API answers as before.

## Measured

Estimated tokens (characters / 4) of `tools/list` with the hosted flags of `apps/worker/wrangler.jsonc`;
[`tool-listing.test.ts`](../../packages/core/test/gateway/tool-listing.test.ts) holds the core under
2,000 and unchanged when servers, collections, databases and a module are added:

| Token               | Everything listed | ADR 0086, one API collection | This ADR, whatever is set up |
| ------------------- | ----------------- | ---------------------------- | ---------------------------- |
| discover and invoke | 38 tools, 5,088   | 34 tools, 4,453              | 11 tools, 1,330              |
| every scope         | 120 tools, 23,606 | 102 tools, 19,903            | 11 tools, 1,344              |

## Consequences

- An agent takes one search before using a tool outside the core for the first time. The top three
  hits carry the input schema, so the call can follow at once.
- A host that allows or denies by tool name sees only `mcp_call_tool` or `mcp_read_tool` for such a call.
  The gateway's own policy, approvals and permission mode are what controls one tool or endpoint.
- A call by alias is rare now, so audit rows say `via: direct` less often.
- The change counter of ADR 0086 still moves when a setup fact first appears; a client may re-read a
  list that did not change. No data or schema changes.
- Search reads every visible catalog row of the owner. That holds for thousands of operations, not for
  hundreds of thousands; narrowing it in the database is tracked in [#597](https://github.com/bestagentkits/agentkit-mcp/issues/597).

## Alternatives

- **One tool per module with an `action` argument.** Bounded, but it grows with each module, mixes
  reads and writes under one annotation and hides each action's schema.
- **Tighter limits on the old lists.** The list would still change with use and setup, and which
  endpoints made it in would be arbitrary.
