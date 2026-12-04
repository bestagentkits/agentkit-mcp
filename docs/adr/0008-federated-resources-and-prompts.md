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
   error: diagnostics reuse the `mcp_diagnose` view.
2. **Federated items keep their origin visible.** Prompts are aliased `<connection>__<prompt>` with
   the tool alias rules, and first-party names are reserved. A resource URI becomes
   `agentkit-mcp://upstream/<connection>/<percent-encoded original>`, one opaque segment that never
   resolves against anything, so two connections can never share a URI. A template keeps its
   expressions and encodes its literal text, so a host expands it as usual and the gateway recovers
   the original expansion.
3. **Lists come from the catalog refresh.** The refresh reads the first page of each list the
   upstream advertises (at most 50 items) inside its request budget and stores the capped, scrubbed
   definitions in the same batch as the tools. Listing costs D1 reads only.
4. **Reads, gets and completions are governed as read-only operations.** They need `mcp:discover`
   and `mcp:invoke` and take the tool call path: rate limit, profile, user- and connection-level
   `invoke` policy, argument checks, request budget, result cap, cancellation, scrubbing and audit.
   They have no approval flow, so an `approve` rule refuses them rather than letting them through,
   and listing leaves out connections such a rule would refuse.
5. **No guessed URIs.** A read reaches an upstream only for a catalogued resource URI or an
   expansion of a catalogued template.
6. **JSON-RPC errors.** Refusals and upstream failures use the server-defined code `-32010` with
   `data.error` set to the tool envelope's code, so hosts and agents read one vocabulary.

## Consequences

- An upstream resource or prompt changed since the last refresh is served as the upstream now
  answers; there is no fingerprint or drift quarantine for these items yet.
- An upstream that implements a "read" with side effects is not stopped by the missing approval
  flow; a connection-level `deny` or `approve` rule is the owner's control.
- A template whose expanded value contains the next literal's encoded text splits at the leftmost
  match, which still yields a URI matching the original template.
- Federated operations count against the `tool_call` rate limit, and resources, prompts and
  completions have no REST parity in `/api/v1`.
