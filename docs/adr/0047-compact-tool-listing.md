# ADR 0047: Compact tool listing with full definitions on demand

Status: accepted on 2026-12-17 by the owner-directed run that qualified the API Vault beta (#166).
The owner set the target (initial discovery under 2,000 tokens) and chose to change the product
rather than the target. The owner may revise any decision below.
[ADR 0091](0091-a-fixed-core-of-tools.md) replaced the tools listed; each is still listed in short.

## Context

An agent token (`mcp:discover mcp:invoke`) on an API Vault deployment listed 17 gateway tools in
about 9,600 tokens (characters / 4; 8,899 o200k_base, 9,432 by Gemini's `countTokens`). Every MCP
client loads that listing into the model's context before the first call. Output schemas were more
than half of it (decision tools alone carried about 4,600 tokens), and long descriptions and
validation keywords made up most of the rest. Models do not need output schemas to call a tool, and
the server validates every input against its own schema anyway.

## Decision

1. **The gateway's own tools are listed in short** wherever the caller can reach `mcp_get_tool`
   (holds `mcp:discover`). Each listed tool keeps its name, title, `_meta`, `execution` and every
   other field, with:
   - the description cut to its summary, the text before its first blank line. Tool descriptions are
     written as a summary paragraph that says what the tool does and what an agent must do with its
     answer (for `mcp_call_tool`, the approval loop), then detail;
   - the input schema reduced to its top-level properties with their type, `enum` and `const`, item
     type and allowed values, summary and extension keywords (`x-mcp-file`), and `required`. A union
     (`anyOf`/`oneOf`) lists its member types, or, when a member restricts its values (a nullable
     enum), its members reduced to type, `enum` and `const`. Validation keywords, defaults and nested
     properties are left out;
   - no `outputSchema`. The server still returns `structuredContent` that matches the full schema;
     MCP makes client validation optional;
   - on a read-only tool, no `idempotentHint` or `destructiveHint`, which MCP defines as meaningful
     only when `readOnlyHint` is false.
2. **Full definitions on demand.** `mcp_get_tool` with `tool` and no `server` returns the full
   definition of one gateway tool listed for this caller (`server: null`): description, input and
   output schema, annotations. The upstream form (`server` and `tool`) is unchanged; its output
   fields `fingerprint`, `revision`, `risk` and `state` became optional because a gateway tool has none.
3. **Unchanged:** direct upstream tools (exposure profiles, ADR 0007) are listed exactly as before,
   since their schemas are the upstream's contract. A caller without `mcp:discover` gets the full
   listing, because it has no way to ask for the rest. Calls are validated against the full schema.
4. **A shorter first search.** `mcp_search_tools` returns 5 hits unless `limit` asks for up to 25.
5. **Measured, not assumed.** `test/bench/api-vault-beta-measurements.test.ts` fails when the
   gateway's own tools in the agent listing, or the API Vault path tools with their first three
   answers, reach 2,000 estimated tokens. The direct upstream reads of an owner who has used some
   ([ADR 0086](0086-list-what-the-owner-set-up.md)) are upstream definitions and are bounded
   separately, with the whole listing held under 2,600. `test/gateway/tool-listing.test.ts` holds a new
   owner's hosted listing under 2,000.

## Consequences

- When accepted, the agent listing was 1,933 estimated tokens (1,714 o200k_base, 1,667 cl100k_base, 1,798 Gemini),
  down from 9,593. The four API Vault path tools with the first three answers take 1,364.
- A new or longer gateway tool spends from a shared budget; the measurement test names the overrun.
- A client that relied on listed output schemas to validate results no longer does so. No known
  client requires them.
- A model that needs a nested shape (`decisions_test`'s `config`, `mcp_call_tool`'s `projection` and
  `page`, the item fields of `api_call_batch`'s `calls`) reads it from the summary or from
  `mcp_get_tool`, at the cost of one call. Allowed values (`enum`, `const`) stay listed, also inside
  union members and array items; keeping them adds nothing to today's agent listing, which has no
  such union.
- `mcp_get_tool` reads a gateway tool's full definition from the registered tools alone, so it costs
  no storage read for the caller's direct upstream tools.
- The listing is the same whatever `API_VAULT_ENABLED` says, so the flag-off listing digests in
  `gateway-api-vault-p1-hardening.test.ts` were retaken. The flag still adds nothing when it is off.
