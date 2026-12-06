# ADR 0024: Gateway-owned MCP Apps

Status: accepted for the first increment (#65). It covers read-only views only. Approval from a view
is recorded as a gap below.

## Context

MCP Apps (`io.modelcontextprotocol/ui`, SEP-1865) is a Stable MCP extension. It lets a server link a
tool to an HTML view under a `ui://` URI, which the host renders in a sandboxed frame and feeds the
tool's result. Until now the gateway served no views and dropped upstream tool `_meta`, so no
upstream `ui://` reference reached a host ([ADR 0016](0016-extension-registry-and-protocol-era-bridge.md)).
The evidence for the specification and the pinned SDK (2.4.0) is in the
[support matrix audit](../support-matrix.md#mcp-apps-audit). The SDK has no MCP Apps helpers. The
extension needs only surfaces the SDK already carries: `capabilities.extensions`, per-request client
capabilities, tool `_meta` and resource content `_meta`.

People asked for four read-only views of their own gateway state: the capability and skill browser,
upstream connection health, tool schema and profile review, and operational status with error
drill-down. Each one already exists as a tool's structured result.

## Decision

1. **Behind a flag and the 2026 era.** `MCP_APPS_ENABLED` is off by default and needs the `gateway`
   module, like `OBSERVABILITY_ENABLED`. When it is on, the extension registry advertises
   `io.modelcontextprotocol/ui: {}` on the 2026-07-28 era. The 2025-11-25 era is not served. Serving
   is stateless, so no `tools/list` or `resources/read` on that era can see what the client declared
   in `initialize`, and linking views without that check would show them to hosts that never
   negotiated them.
2. **Linked only for a negotiating request.** A request gets view links only when it declares the
   extension in its per-request capabilities with the `text/html;profile=mcp-app` MIME type. On such
   a request, `tools/list` adds `_meta.ui.resourceUri` to the existing tools a view renders. No tool
   is added, no tool is app-only, and `visibility` keeps its default. Tool lists do not grow, and tool
   results are byte-for-byte what a host without MCP Apps gets.
3. **Gateway-owned, data-free documents.** The views live under `ui://agentkit-mcp/` and are left out
   of `resources/list`, which the extension allows. A view document holds only code: the data is the
   linked tool's `structuredContent`, which the host passes to it. Reading a view therefore reveals
   no credential, PII or owner state. The document is self-contained and has no CDN, external font or
   image. Each document is about 10 KB, and the tests hold it under 24 KB.
4. **Scope is checked on the server, twice.** A view is served to a caller only when both of these
   hold:
   - The caller meets the view's own scope gate: signed in for the capability browser,
     `mcp:discover` for connections and tool review, `observability:read` for operations.
   - At least one linked tool is registered for that caller on this request, where the module, flag
     and scope gates already decided.

   Every `resources/read` of a view repeats the check, together with the negotiation check. A view
   that fails either check gets resource-not-found, exactly like an unknown URI. A drill-down is an
   ordinary `tools/call` of an existing read-only tool, and that tool authorizes it as for any other
   caller. Being shown in a view never authorizes anything.
5. **Strict document policy.** The document pins its one inline script and its one inline style by
   SHA-256 in its own Content-Security-Policy. It sets `default-src 'none'` and blocks connections,
   frames, forms, images, fonts and base URI, so even a host with a looser policy runs nothing else.
   The resource `_meta.ui.csp` declares no domain, and no `permissions` or `domain` is requested.
   The host owns the sandbox. The script:
   - builds the DOM with `createElement` and `textContent` only, so upstream text such as tool
     descriptions and schemas renders as text;
   - accepts messages only from the parent window;
   - posts to the parent's origin once the parent's first valid message names one, and to `'*'`
     only before that or while the origin is opaque (`null`);
   - answers the host's `ping` with `{}`, `ui/resource-teardown` with `{}` and any other request
     with JSON-RPC `-32601`, and shows a cancelled status on `ui/notifications/tool-cancelled`;
   - never navigates;
   - never calls a tool when it renders or refreshes;
   - calls one of its view's listed read-only tools only when the person clicks a drill-down button.
6. **Approval stays on the trusted human surface.** No view shows or decides an approval in this
   increment; see the gaps below. A held call keeps its existing continuation:
   - the `approval_required` result's `approvalUrl` for every client;
   - the in-band URL elicitation for a 2026 client that declares it.
7. **UI components are local for now.** The views use host theme variables (`--color-*`, `--font-*`)
   with system fallbacks. They do not depend on the Dashboard shell's design tokens. Sharing
   components with the Dashboard is later work, once those tokens are published.

## Gaps

- **Approval card in a view.** Not served. A view's `tools/call` and `ui/open-link` reach the
  gateway exactly as the model's own requests do, so the gateway cannot accept a decision from a
  view as human. The decision must stay on the authenticated approval page. Showing the exact
  target, impact, expiry and revision before handing off would need:
  - a read path for one approval, plus expiry and revision in its result, which changes a public
    result contract;
  - linking a view from `mcp_call_tool` and the direct tools, which would frame every upstream result
    in a gateway view.

  Both are left for a later increment.
- **Compact model summaries.** The tools still return their full JSON as `content` text, as before.
  The model relies on parts of it, such as fingerprints and input schemas, and tool results must
  stay unchanged for hosts without MCP Apps. The views add nothing to model context except the
  `_meta.ui.resourceUri` of the tools they link.
- **Host verification.** No host rendering is verified. The tests run the view script against a fake
  parent window and real tool results. They do not run it in a browser sandbox.
- **Audit of view-initiated calls.** The specification suggests logging the RPC calls a view makes.
  Those calls cannot be told apart from the model's on the server. They get exactly the
  audit and rate limits of any other call of the same tool.

## Consequences

- Hosts that support MCP Apps can render the four views when an owner turns the flag on. Every other
  host, and every 2025-11-25 client, sees no change.
- A change to a linked tool's structured result can break its view's rendering. The view tests run
  the scripts against real results to catch that.
- The view documents and their CSP live in `packages/core/src/apps/`. A new view needs a
  scope gate, linked tools and a test that renders a real result.
