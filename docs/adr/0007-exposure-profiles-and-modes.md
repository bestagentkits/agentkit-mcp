# ADR 0007: Exposure profiles and direct, hybrid and on-demand modes

Status: proposed. Records a decision already implemented; the owner accepts or revises it. It
settles the default exposure mode left open by [ADR 0004](0004-meta-tool-exposure-and-governed-invocation.md)
and the management meta-tools question left open by [ADR 0005](0005-separation-of-duties.md).
[ADR 0091](0091-a-fixed-core-of-tools.md) changed what `hybrid` lists: the pinned tools alone.

## Context

The meta-tools ([ADR 0004](0004-meta-tool-exposure-and-governed-invocation.md)) keep the host's
context small, but each upstream call costs an extra round trip, and many hosts pick tools better
when they see them listed. Listing every upstream tool brings back the context bloat, and it hands
the model untrusted descriptions. Serving is stateless on Workers Free
([ADR 0001](0001-portable-stateless-gateway.md)), so any listing has to be computed per request
within 50 D1 queries and 50 external subrequests per invocation, and no session lives long enough
to push `notifications/tools/list_changed`.

## Decision

1. **Owner-scoped profiles.** A profile names the connections (`connections`, null for all) and
   tools (`tools`, `<connectionId>/<toolName>` references, null for all) it exposes, an exposure
   mode, a `hybridLimit` and `pinned` tools. Each owner has at most one default profile, enforced
   by a partial unique index; the first profile an owner creates becomes the default, and deleting
   the default returns the owner to the built-in one. That built-in profile reaches every
   connection, so deleting a restrictive default, or demoting it with `isDefault: false`, widens
   what the owner's agents can see and call until another default is set. Profiles are stored in `exposure_profiles`
   (migration `0005_exposure_profiles`, which also adds `use_count`, `last_used_at` and
   `name_hash` to the catalog, with the partial indexes that bound a listing) and managed under `/api/v1/profiles` with `mcp:manage`. Changes follow the usual
   separation of duties and management rate limits
   ([`rest-profiles.ts`](../../packages/core/src/modules/gateway/rest-profiles.ts),
   [`profile-store.ts`](../../packages/core/src/modules/gateway/profile-store.ts)). Each owner can
   have at most 20 profiles.
2. **The profile also scopes the meta-tools.** A connection or tool the profile leaves out does not
   appear in `mcp_list_servers`, `mcp_search_tools`, `mcp_list_tools` or `mcp_get_tool`. Calling it
   through `mcp_call_tool` gets the same answer as a missing tool (audited as `profile_excluded`).
   `mcp_diagnose` is not scoped, because it reports connection health and never exposes a tool.
3. **Three modes**, resolved in
   [`exposure.ts`](../../packages/core/src/modules/gateway/exposure.ts):
   - `on_demand`: the meta-tools only.
   - `direct`: the meta-tools plus every exposable tool, pinned tools first and the rest by
     connection id and tool name, at most 200.
   - `hybrid` (the `trustAnnotations` condition below was replaced by
     [ADR 0086](0086-list-what-the-owner-set-up.md): a used hinted read now fills the listing): the
     meta-tools plus at most `hybridLimit` tools (default 20, at most 50). Pinned
     tools of any risk stay exactly as the owner chose them and come first. The rest of the limit
     is filled, most used first, only with tools that have reached the upstream through the
     gateway, that are a `read` the gateway can stand behind, and that the owner's policy lets run
     without approval. A `read` that rests only on the upstream's `readOnlyHint` (a `hinted` read
     in [`risk.ts`](../../packages/core/src/policy/risk.ts)) qualifies only when the owner trusts
     that connection's annotations: an upstream must not earn a place in the host's list by
     declaring itself safe, but the owner may vouch for it. The owner sets
     `trustAnnotations: true` on the connection (`PATCH /api/v1/connections/{id}`, `mcp:manage`
     without `mcp:invoke`, audited; stored as `upstream_connections.trust_annotations` by migration
     `0005`, default false). Trust changes only hybrid auto-fill: not policy, approvals or the
     annotations a listed tool carries, and a drifted tool of a trusted connection is quarantined
     as any other. A hinted read still runs without approval by policy default and can still be
     pinned. Today the catalog's only source of `read` is the upstream's hint, so hybrid lists only
     pinned tools until the owner trusts a connection.

   A tool is exposable only when it is in the profile, enabled, active (neither quarantined by
   drift nor stale), has an object input schema, is not hidden by a `discover` deny and is not
   denied for `invoke`.
4. **Hybrid is the default.** An owner with no stored profile gets the built-in hybrid profile:
   all connections, no pins and a limit of 20. A new owner therefore sees only the meta-tools until
   they pin a tool, or trust a connection whose used read tools then fill the listing.
5. **Pure aliases.** An alias depends only on the connection name and the tool name, never on
   listing order, pins or usage. A direct tool is named `<connection>__<tool>` when that name is
   unambiguous and safe (`[A-Za-z0-9_-]`, at most 64 characters). An unambiguous name has no `__`
   in the connection name, no trailing `_` on the connection name, no leading `_` on the tool name,
   and the whole alias does not end in `_` plus 8 hex digits (so a tool named `deadbeef` is
   hashed: `srv__deadbeef` would look like a hashed alias). Any other name has its unsafe characters replaced, is
   cut to 55 characters and gets `_` plus 8 hex digits of the SHA-256 of the tool name, so the
   plain and hashed forms never meet. When two exposable tools of the profile still share an alias
   (a hash collision), listed or not, or an alias equals a static tool name, neither tool keeps it:
   both are left out of the listing, and a call on that alias answers `tool_not_found` naming
   `mcp_call_tool`. The listing and the call count the same tools, so a disabled, quarantined or
   excluded twin blocks neither. The listing finds twins by stored name hash, in one more indexed
   query run only when it lists a hashed alias. Migration `0005` adds the hash column empty and
   marks every catalog with unhashed rows stale, so the next scheduled refresh writes the hashes;
   until then a call on a hashed alias falls back to a `GLOB` on the tool-name prefix the alias
   keeps (a range of the connection's primary key) and stores the hash of the rows it finds. A dynamic tool therefore
   never shadows a gateway tool or another upstream tool.
6. **One governed path.** A direct call runs the same pipeline as `mcp_call_tool`
   ([`invoke-tool.ts`](../../packages/core/src/modules/gateway/invoke-tool.ts)): the rate limit,
   the profile and discoverability checks, the fingerprint pin, policy, argument validation,
   single-use approvals, the result cap, cancellation, progress scrubbing and audit. Audit marks a
   direct call with `via: "direct"` and its alias. The fingerprint is the one resolved for the
   request, or the one the host echoes in `_meta["best.agentkit/fingerprint"]`. A host retries an
   `approval_required` call either through `mcp_call_tool` with `approvalId`, or on the alias with
   `_meta["best.agentkit/approvalId"]`. The per-owner call limit is consumed first, before any
   catalog read, so an unknown alias costs the same as a real call. A direct call resolves any
   exposable tool of the effective profile, not only the ones the mode lists, so a hybrid tool
   stays callable after usage moves it out of the listing and a tool left out by a size bound
   stays callable by its alias.
7. **Direct exposure needs both `mcp:discover` and `mcp:invoke`**, because listing a tool directly
   both discovers it and invites a call.
8. **Annotations never claim safety.** A listed definition always carries `readOnlyHint: false`,
   whatever the upstream says, and passes through only the cautionary `destructiveHint: true` and
   `openWorldHint: true` when the upstream sets them. Its description begins with a fixed provenance
   sentence naming the tool and its connection. Its title and description are stripped of hidden
   characters and capped as in the meta-tools, and so is every `title`, `description` and
   `$comment` inside its input schema (500 characters each); validating keywords such as `enum` or
   `pattern` are kept exactly, and the gateway still validates calls against the stored schema. A
   definition over 32 KiB is left out of the listing, and the listing stops once the direct
   definitions reach 256 KiB in total
   ([`direct-tools.ts`](../../packages/core/src/modules/gateway/direct-tools.ts)). No output schema
   is listed, because answers such as `approval_required` are not upstream output.
9. **Computed per request, with a bounded cost.** `tools/list` costs 1 D1 query in `on_demand` (the
   profile), 4 in `direct` (the profile, the enabled connections, the owner's policies and one
   catalog read) and 5 with pins or in `hybrid` (plus the pins by primary key), and a listing with
   a hashed alias runs the twin query above, so exposure costs at most 6
   ([ADR 0086](0086-list-what-the-owner-set-up.md) adds one query for the setup). It
   reads only the listed columns, and no catalog read grows with the catalog. Let `n` be the mode's
   bound plus the pins and one row per tool-level rule:
   - `direct` reads the profile's connections through `catalog_tools_exposable` in
     (connection, name) order, at most `n` rows; an explicit tool list reads those tools by
     primary key.
   - `hybrid` reads used reads in use order, from `catalog_tools_used_read`. When the connections
     it may fill from are all of the owner's, it reads about `n` rows through the
     owner-wide index. Otherwise it reads at most `n` rows per connection through the
     `..._by_connection` twin of that index, so a narrow profile never reads another connection's
     rows. An explicit tool list reads only those tools by primary key, at most 500.
     It makes no external fetch. A direct call resolves only its own tool: a plain alias by primary
     key, a hashed one through the `catalog_tools_name_hash` index (or the fallback above), then each
     candidate's policies. Then, like `mcp_call_tool`, it gets an upstream allowance of 4 HTTP
     requests, each following at most 2 redirects. Counting the DNS-over-HTTPS lookups, that is at
     most 36 outbound fetches; renewing an expiring OAuth grant adds 3 and revoking a refused grant
     another 3, so the worst case is 42. An upstream that needs more, including a client that probes
     protocol versions and so needs a fifth request, is refused with `budget_exceeded` before the
     extra request is sent, and nothing is recorded on its connection; audit records the requests a
     call used as `upstreamRequests`. Measured over 50 connections of 1,000 tools each: a direct
     listing reads 251 rows in 4 queries, a direct call makes 12 D1 queries reading 7 rows, and 14
     when it consumes an approval
     ([`exposure-budget.test.ts`](../../packages/core/test/gateway/exposure-budget.test.ts)).
     A direct result is projected for the caller's protocol era with the SDK's public
     `projectCallToolResult`, as registered tools are: on the 2025 wire a non-object structured
     result is wrapped as `{ "result": ... }`, and both eras get a text rendering.
10. **`listChanged: false`.** The server advertises `tools.listChanged: false`, and hosts see a
    changed set on their next `tools/list`. When an upstream sends `notifications/tools/list_changed`
    during a call, the gateway marks that connection's catalog stale. The next scheduled refresh
    then reads it through the drift check. The upstream's new tools are never trusted directly.
11. **Use counting.** A call that reached the upstream, even one answered with a tool-level error,
    increments the tool's use count. Counting is best effort, and a failed write never changes the
    call's result.
12. **No management meta-tools.** Profiles, policies, connections and approvals stay changeable
    only through the management API, by a token without `mcp:invoke`
    ([ADR 0005](0005-separation-of-duties.md)). An agent cannot pin a tool, widen its profile or
    switch itself to `direct` mode.
13. **Out of scope:** connections shared by an administrator across owners. Profiles select only
    the owner's own connections.

The SDK installs its `tools/list` and `tools/call` handlers when the server is constructed with
`capabilities.tools`, as the gateway constructs it (otherwise on the first registered tool). The
gateway takes them through the protected `_getRequestHandler` accessor and wraps them
([`mcp-server.ts`](../../packages/core/src/mcp-server.ts)). A static name always goes to the SDK
handler. A failing dynamic source leaves the static list intact. This SDK internal is pinned with
the SDK version and covered by the exposure tests.

Tests: [`exposure.test.ts`](../../packages/core/test/gateway/exposure.test.ts),
[`gateway-exposure.test.ts`](../../packages/core/test/gateway/gateway-exposure.test.ts),
[`gateway-profiles.test.ts`](../../packages/core/test/gateway/gateway-profiles.test.ts),
[`exposure-budget.test.ts`](../../packages/core/test/gateway/exposure-budget.test.ts),
[`direct-tools.test.ts`](../../packages/core/test/gateway/direct-tools.test.ts),
[`dynamic-tools.test.ts`](../../packages/core/test/dynamic-tools.test.ts).

## Rejected alternatives

- **Registering each upstream tool on the server per request:** this is the SDK's documented path,
  but it costs storage queries on every MCP request, not only on `tools/list` and `tools/call`.
- **Registering tools after the handshake:** the SDK then emits `list_changed`, which a stateless
  server cannot deliver.
- **`direct` as the default:** it lists every write tool and every untrusted description at once.
- **Filling hybrid from catalog order or risk alone:** the result is unrelated to what the owner
  uses, and filling it with unused write tools would invite unreviewed calls.
- **Using the upstream's annotations on listed tools:** they are self-declared, and a host could
  treat them as proof of safety. Deriving `readOnlyHint` from the gateway's risk class was also
  rejected, because that class counts the upstream's own read-only hint.
- **Salting a colliding alias:** the winner then depends on listing order, so an alias could change
  between listings and a cached name could reach a different tool.
- **Management meta-tools under `mcp:manage`:** they would put the controls over an agent's calls
  in that agent's hands.

## Consequences

- Hosts that cannot set `_meta` retry approved direct calls through `mcp_call_tool`.
- A tool appears in hybrid mode only after its first call through the meta-tools, unless it is
  pinned, and only when it is a read the gateway can stand behind. Until the owner trusts a
  connection's annotations, hybrid lists only pinned tools.
- Trusting a connection is the owner vouching for that upstream: a tool it falsely marks
  read-only and that has been used can then be listed for the host. It still needs no more than a
  hinted read already gets, since hinted reads run without approval by default.
- A host caches the list until it lists again, so a newly quarantined or denied tool may still be
  named there. Calling it then gets `tool_not_found`, because the call re-resolves the tool.
- Two tools whose aliases collide are reachable only through the meta-tools.
- Deleting or demoting a restrictive default profile returns the owner to the built-in profile,
  which reaches every connection.
- An upstream's `list_changed` is acted on only when it arrives during a call. Otherwise drift
  detection keeps the [scheduled refresh bound](../threat-model.md#drift-detection-bound).
- A stale connection id or tool reference in a profile matches nothing and blocks no other change.
