# ADR 0008: First-party and federated resources, prompts and completions

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

Upstream MCP servers offer resources, resource templates and prompts as well as tools, and hosts
use completions to fill their arguments. The gateway federated only tools
([ADR 0004](0004-meta-tool-exposure-and-governed-invocation.md),
[ADR 0007](0007-exposure-profiles-and-modes.md)). Serving is stateless on Workers Free
([ADR 0001](0001-portable-stateless-gateway.md)), so every method must fit 50 D1 queries and 50
external subrequests per invocation, and no list can be pushed as changed. These items are upstream
content, so they carry the same prompt-injection risk as tool descriptions and results.

## Decision

1. **First-party items under `agentkit-mcp://gateway/`.** Read-only views of the caller's own state
   (policy summary, effective profile, per-connection diagnostics) and a few static prompts. They
   need `mcp:discover`, never contact an upstream and never carry a secret or free-text upstream
   error: diagnostics reuse the `mcp_diagnose` view. The policy summary lays out every rule the
   owner wrote, which is management information, so it also needs `mcp:manage` and is listed only
   to a token that holds it.
2. **Federated items keep their origin visible.** Prompts are aliased `<connection>__<prompt>` with
   the tool alias rules, and first-party names are reserved. A resource URI becomes
   `agentkit-mcp://upstream/<connection>/<percent-encoded original>`, one opaque segment that never
   resolves against anything, so two connections can never share a URI. A template keeps its
   expressions and encodes its literal text, so a host expands it as usual and the gateway recovers
   the original expansion.
3. **Template expansions are validated per RFC 6570 expression type.** A value recovered for a
   single-component expression (`{var}`, `{.var}`, `{/var}`, `{;var}`, `{?var}`, `{&var}`) must
   decode to text with no `:` `/` `?` `#` `[` `]` `@` `\` `%` or control character, and may not be
   `.` or `..`. This holds even when the host percent-encoded the character correctly: an email
   address in `{?email}`, a time with `:` or `c%23x` in `{?q}` is refused. Failing closed is
   deliberate; an upstream whose values need those characters declares a reserved expression
   (`{+var}`), which the checks below still bound. Values of the
   other operators (`{+var}`, `{#var}`, `{/var}`, `{.var}`, `{;var}`, `{?var}`, `{&var}`) may never
   form a `.` or `..` path segment, a segment that decodes to `/` or `\`, a `#` outside a fragment
   or a `?` outside a query or fragment. The gateway then expands the template again from the
   recovered values and requires an exact match with the requested URI, and the resulting URI must
   keep the template's fixed scheme and authority (a templated authority must keep its fixed prefix
   and suffix and gain no userinfo). So a host-supplied value can never traverse to another path,
   swap the host, add a query or smuggle encoded dots or slashes (`%2e%2e`, `%2f`). A template no
   expansion of which could pass (no literal scheme first, or a reserved expression in the
   authority) is still catalogued, but never listed or completed, since every read would answer
   not found.
4. **Lists come from the catalog refresh.** The refresh reads the first page of each list the
   upstream advertises (at most 50 items) inside its request budget and stores the capped, scrubbed
   definitions in the same batch as the tools. Listing costs D1 reads only, and one page reads one
   page of items: a keyset cursor (connection id, item key) with `LIMIT` in SQL over a partial
   index of active items, selecting only the listing columns, so a page reads at most its size plus
   one row whatever the owner's catalog holds, and never a full prompt body beyond the page. The
   position is compared only in SQL, in SQLite's byte order, which is the order the page is sorted
   in, so no id is skipped whatever text it holds (connection ids are random UUIDs today).
5. **Exposure profiles narrow content.** Resources, templates and prompts are visible, readable
   and completable only on connections the effective profile covers: the profile exposes the
   connection and, when it lists tools, at least one tool of that connection. That is the reach the
   profile gives `mcp_call_tool` and discovery on the connection, in every mode, so a profile that
   narrows an agent to some connections' tools narrows their content the same way.
6. **Reads, gets and completions are governed as read-only operations.** They need `mcp:discover`
   and `mcp:invoke` and take the tool call path: rate limit, profile, user- and connection-level
   `invoke` policy, argument checks, request budget, result cap, cancellation, scrubbing and audit.
   They have no approval flow, so an `approve` rule refuses them rather than letting them through,
   and listing leaves out connections such a rule would refuse. Completions draw on their own
   `completion` rate-limit bucket (300 a minute and 20,000 a day by default), since hosts call them
   per keystroke, and a completion's context may name only arguments the prompt or template
   declares. A request for an unknown connection, resource, template or prompt takes a unit of the
   same rate limit as the operation it names and is then audited as a denied probe, as an unknown
   tool is, with the connection or alias as target and never the URI. Past the limit a probe is
   refused as `rate_limited` and that refusal is audited once per window, so a looping caller cannot
   spend the database's daily writes on audit rows.
7. **Fail closed on first sight, then drift quarantine.** Each item is fingerprinted over its full
   upstream definition and keeps the approved fingerprint, as tools do. A newly discovered item
   stays pending (quarantined) until the owner approves it, unless the connection sets
   `autoApproveContent` (default false, changed through `PATCH /api/v1/connections/{id}` under
   `mcp:manage` and audited, like `trustAnnotations`). Auto-approval only approves items that were
   never approved: turning it on approves the items already waiting at once, and the audit event
   records how many (`approvedPendingItems`, never which); later new items are approved as listed; a
   changed item is always quarantined until the owner approves it, a removed one becomes stale with
   its approval kept, and `UPSTREAM_REQUIRE_TOOL_APPROVAL` overrides the flag for the whole
   deployment. An approval that loses a race with a refresh changing the item answers a 409
   `fingerprint_mismatch` and is audited as failed, so an approval only ever applies to the
   fingerprint the owner reviewed.
8. **No guessed URIs.** A read reaches an upstream only for a catalogued resource URI or an
   expansion of a catalogued template that passes the checks in point 3.
9. **Returned content is scrubbed.** Text loses hidden characters and the connection's credential,
   and URIs in it are wrapped. A base64 blob that decodes as UTF-8 text is scrubbed the same way when
   its MIME type is textual (or absent), and only stripped of the credential otherwise. A blob that
   is not valid base64 is dropped. Binary data (not valid UTF-8) passes through unchanged, inside
   the `UPSTREAM_MAX_RESULT_BYTES` cap that bounds the whole result.
10. **JSON-RPC errors.** Refusals and upstream failures use the server-defined code `-32010` with
    `data.error` set to the tool envelope's code, so hosts and agents read one vocabulary.

## Consequences

- Items are fingerprinted and drift-quarantined like tools, so a changed definition is served only
  after the owner approves it through `/api/v1/resources` or `/api/v1/prompts`. Between refreshes,
  a read or prompt get returns what the upstream answers now; the check covers definitions, not
  content.
- An upstream that implements a "read" with side effects is not stopped by the missing approval
  flow; a connection-level `deny` or `approve` rule is the owner's control.
- A template whose expanded value contains the next literal's encoded text splits at the leftmost
  match, which still yields a URI matching the original template.
- Resource reads and prompt gets count against the `tool_call` rate limit; completions have their
  own `completion` bucket so typing does not drain tool calls.
- Owners must approve each connection's content once, or opt in with `autoApproveContent`, before
  an agent sees it: the cost of failing closed on a new item.
- A binary blob is passed through without inspection; the result byte cap and the item's approval
  are the controls on it.
- A template whose fixed parts are only a scheme and authority (for example `file:///{+path}`)
  still cannot change them or reach a dot segment, but may name any path the upstream serves under that scheme; approving
  such a template accepts that.
- An upstream completion answer over the protocol's 100 values is read with a lenient schema and
  truncated (marked `hasMore`) instead of failing.
