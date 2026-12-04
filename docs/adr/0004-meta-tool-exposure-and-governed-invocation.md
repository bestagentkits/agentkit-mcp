# ADR 0004: On-demand meta-tools and governed invocation

Status: proposed. Records a decision already implemented; the owner accepts or revises it. The
default exposure mode (hybrid) and the direct and hybrid modes are recorded in
[ADR 0007](0007-exposure-profiles-and-modes.md).

## Context

A user may connect many upstream servers with hundreds of tools. Loading every tool into the host
wastes context and hands the model unreviewed, untrusted descriptions. Upstream annotations are
self-declared, and an upstream can change a tool after the user reviewed it.

## Decision

1. **On-demand exposure through five meta-tools** instead of proxying each upstream tool:
   discovery (`mcp_list_servers`, `mcp_search_tools`, `mcp_list_tools`, `mcp_get_tool`;
   [`meta-discovery-tools.ts`](../../packages/core/src/modules/gateway/meta-discovery-tools.ts)) and
   invocation (`mcp_call_tool`; [`meta-call-tool.ts`](../../packages/core/src/modules/gateway/meta-call-tool.ts)).
   Search is BM25, filtered by permission before ranking
   ([`catalog-search.ts`](../../packages/core/src/catalog/catalog-search.ts)).
2. **Tool identity is connection plus name, pinned by a fingerprint** over every model-visible field
   ([`fingerprint.ts`](../../packages/core/src/catalog/fingerprint.ts)). A changed definition is
   quarantined until the owner approves the new fingerprint; vanished tools become stale and are
   never invocable ([`catalog-store.ts`](../../packages/core/src/catalog/catalog-store.ts)).
3. **Risk from annotations can only rise.** `destructiveHint` gives `destructive`; `readOnlyHint`
   alone gives a hinted `read`; anything else is `unknown`, treated like a write
   ([`risk.ts`](../../packages/core/src/policy/risk.ts)).
4. **Policy lattice, deny wins:** instance, user, connection and tool rules for `discover` and
   `invoke`, with risk-based defaults (reads run, everything else needs approval)
   ([`evaluate.ts`](../../packages/core/src/policy/evaluate.ts)).
5. **Invoke only what the caller could discover.** `mcp_call_tool` refuses a disabled, quarantined
   or discover-denied tool with the same answer as a missing one.
6. **Single-use approvals bound to the exact call:** owner, requesting client, connection, tool,
   fingerprint and argument digest, with an expiry; consumed when the call starts
   ([`approvals.ts`](../../packages/core/src/policy/approvals.ts)).
7. **No retries of tool calls**, and every outcome is audited. Argument values are left out unless
   the embedder opts in with `recordAuditPayloads`; recorded arguments are redacted, capped and
   kept in `audit_payloads` apart from the metadata
   ([`audit.ts`](../../packages/core/src/audit/audit.ts)).
8. **Per-owner limits on invocation:** each `mcp_call_tool` call consumes a per-minute limit and a
   daily budget counted in the database, so the limit holds across stateless isolates
   ([`rate-limit.ts`](../../packages/core/src/modules/gateway/rate-limit.ts)).

## Rejected alternatives

- **Direct proxying of every upstream tool as the only mode:** context bloat and no review point.
  The direct and hybrid modes are built on profiles and run this same governed path
  ([ADR 0007](0007-exposure-profiles-and-modes.md)), not instead of governance.
- **Trusting `readOnlyHint` as proof:** any upstream could self-declare safety.
- **Reusable approvals:** a single approval would authorize changed arguments or a redefined tool.

## Consequences

- Hosts need one extra round trip (inspect, then call). A write needs a human decision in a
  separate client, then a repeat of the exact call.
- Hinted read-only tools still run without approval; an operator can tighten this with policy.
- Instance-level rules and a catalog-age gate exist in the evaluator but are not configured by any
  deployment yet.
- Arguments are not yet validated against the upstream schema and results are not yet bounded
  below the transport cap ([threat model](../threat-model.md)).
