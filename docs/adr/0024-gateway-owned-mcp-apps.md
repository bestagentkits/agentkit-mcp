# ADR 0024: Gateway-owned MCP Apps

Status: accepted (#65). The first increment covers four read-only views. The
[addendum](#addendum-approval-cards-p1-views-shared-tokens-and-a-browser-check) adds approval cards,
three P1 views, the shared design tokens and a browser check. The
[reference host addendum](#addendum-reference-host-check) renders every view through the official
ext-apps host bridge. A view still never decides an approval.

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
   image. The tests hold each document under 24 KB.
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
   components with the Dashboard is later work, once those tokens are published. (The addendum
   moves the fallbacks onto the console's shared tokens.)

## Gaps

- **Approval card in a view.** Closed by the [addendum](#addendum-approval-cards-p1-views-shared-tokens-and-a-browser-check):
  cards are served read-only and decisions stay on the approval page. As first recorded: not served. A view's `tools/call` and `ui/open-link` reach the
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
- **Host verification.** Narrowed by the addendum's headless Chromium check, then by the
  [reference host check](#addendum-reference-host-check) on the official ext-apps host bridge; no
  shipping host product was verified then. On 2026-12-08 Claude Desktop 18.35363.2 rendered all
  eight views against staging and handed a held call to its approval page ([run](https://github.com/bestagentkits/agentkit-mcp/issues/65#issuecomment-7511353545)). As first recorded: no host rendering is verified. The tests run the view script against a fake
  parent window and real tool results. They do not run it in a browser sandbox.
- **Audit of view-initiated calls.** The specification suggests logging the RPC calls a view makes.
  Those calls cannot be told apart from the model's on the server. They get exactly the
  audit and rate limits of any other call of the same tool.

## Addendum: approval cards, P1 views, shared tokens and a browser check

The second increment of #65 closes the gaps above where the gateway can close them honestly, and
records why the rest stay open.

1. **Approval cards, never decisions.** Two read-only tools, `observability_list_approvals` and
   `observability_get_approval`, with REST twins under `/api/v1/observability/approvals`, show the
   caller's own approvals as cards. Each card names:
   - the exact target: connection, tool, tool fingerprint and argument digest;
   - the impact: the tool's risk, state and annotations as the catalog has them now;
   - the current catalog revision, with `boundToCurrent`, which is false once the tool changed and
     the approval can no longer be used;
   - the expiry and, while pending, `approvalUrl`, the existing approval page.

   They need `observability:read`. That scope is held only by a person signed in directly, the same
   kind of principal who decides. They reuse the approval service and read catalog facts and
   connection names in two statements per page of at most 25 approvals. The call's arguments are not
   on a card. They stay on the approval page, which reads them through `GET /api/v1/approvals/{id}`
   with `mcp:manage` and audits each read. The `approval_required` result is unchanged. No view is
   linked from `mcp_call_tool` or the direct tools, so no upstream result is framed in a gateway view.
   The new `approvals` view renders the cards. Its only action besides read-only drill-downs is a
   button that asks the host, through `ui/open-link`, to open `approvalUrl`. The view offers that
   only for an https URL, or http on loopback, without credentials. A view's requests cannot be told
   apart from the model's, so no tool a view can call decides anything. The decision stays on the
   authenticated page, with its check that the decider is a person on a client other than the
   requester's. If the host refuses the link, the view shows the address for the person to open.
2. **P1 views where a read tool exists.** This table shows the read tools that exist and what each
   view links:

   | Area                  | Read tools                                                                                        | View                               |
   | --------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------- |
   | Attention Inbox (#63) | `observability_get_health_snapshot`, `observability_list_incidents`, `observability_get_incident` | `attention` (`observability:read`) |
   | Usage (#66)           | `observability_get_usage`, `observability_list_usage_tools`                                       | `usage` (`observability:read`)     |
   | Artifacts             | `artifact_list`, `artifact_get`                                                                   | `artifacts` (`mcp:discover`)       |
   | Jobs                  | None: MCP Tasks (`tasks/get`, `tasks/list`) and `GET /api/v1/jobs` only                           | Not linked                         |
   | Events and deliveries | None: `/api/v1/events/*` REST only                                                                | Not linked                         |

   The artifacts view never asks for a download target. Its drill-down calls `artifact_get` without
   `includeDownload`, since a download target authorizes anyone who holds it. A usage drill-down
   back to the report costs the report's query units, like any other call of that tool. An Attention
   drill-down reads the inbox, which evaluates it as every inbox read does. Jobs and events get a
   view once they have read tools; adding tools only to frame them is not in this increment.
3. **Shared design tokens.** The views render from the console's
   [`tokens.css`](../../packages/console/src/styles/tokens.css).
   [`sync-app-tokens.mjs`](../../scripts/sync-app-tokens.mjs) minifies it into the generated
   [`design-tokens.ts`](../../packages/core/src/apps/design-tokens.ts) with a version: the first 16 hex
   digits of the source's SHA-256. Each view inlines the tokens at the head of its one style element.
   Its policy hash is computed from that style when the document is built, so both CSPs stay strict:
   - the console links the stylesheet with Subresource Integrity;
   - each view pins its own inline style by SHA-256.

   A core test fails while the generated module is stale. Every document names the version in
   `<meta name="ak-design-tokens">`. A view rule reads the host's theme variable first and the
   token as its fallback, and the host's `light` or `dark` theme sets `data-theme`, which selects the
   matching token set. The views share the console's view models through the tools' versioned
   output schemas (`diagnostics/v1`, the usage dictionary version) rather than a component library.
   The console is a Preact bundle. A view must stay one hash-pinned script under 24 KB, so the views
   keep their small DOM runtime instead of bundling Preact into each document.
   **Bundling and licensing:** the tokens and every view document are this repository's code under
   Apache-2.0. A view bundles no third-party code and loads nothing, and the console's Preact (MIT)
   is not part of any view.
4. **Compact model summaries stay a gap.** In the specification, `content` is what enters model
   context and `structuredContent` is not. The gateway already returns `structuredContent` beside a
   full JSON `content`. Shrinking the model's context therefore needs a change to `content` for
   declaring hosts, which is the owner decision recorded above. Nothing additive and opt-in, such as
   `_meta` or a resource link, takes anything out of model context, so tool results are unchanged.
5. **Browser check, not yet a host.** [`apps-host-smoke.mjs`](../../scripts/apps-host-smoke.mjs)
   starts a local Node gateway with MCP Apps on. It reads every linked view as a declaring
   2026-07-28 client and renders each one in headless Chromium, in a `sandbox="allow-scripts"`
   iframe of a fake host page written for the check, so the view runs at an opaque origin. The fake
   host answers `ui/initialize`, sends the linked tool's real result and relays a drill-down to the
   gateway. The check fails on any CSP violation or page error. It proves the policy is enforced: a
   document whose script no longer matches its pinned digest must not run. It also checks that:
   - the approval hand-off sends only `ui/open-link` to the approval page;
   - a keyboard Enter on a drill-down calls only one of the view's own tools.

   It is not part of `pnpm test`, and it is not a real MCP Apps host: real host rendering stays
   unverified and recorded as a gap.

## Addendum: reference host check

The views now render in a host built on the official MCP Apps host SDK, not only in a page written
to match them.

1. **What the host is.** [`apps-reference-host.mjs`](../../scripts/apps-reference-host.mjs)
   (`pnpm apps:reference-host`) bundles `AppBridge` and `PostMessageTransport` from
   `@modelcontextprotocol/ext-apps`, pinned to 2.1.0 (MCP Apps revision `2026-01-26`, the revision
   the views send). It copies the double-iframe layout of the ext-apps `basic-host` example:
   - the host page frames a [sandbox proxy](../../scripts/apps-reference-host/sandbox.html) on
     another loopback origin, with `allow-scripts allow-same-origin allow-forms`;
   - the proxy's Content-Security-Policy header is built from the view resource's `_meta.ui.csp`
     the way `basic-host` builds it;
   - the proxy writes the view into an inner frame, so the view runs at the proxy's origin, not at
     an opaque one. The fake-host smoke still covers the opaque origin.

   The host follows `basic-host`'s start-up order: proxy ready, connect, `sandbox-resource-ready`,
   `initialized`, tool input, tool result. It reads each view as `basic-host` does: one content,
   the app MIME type, HTML and `_meta.ui`. One part differs from `basic-host`. A view's `tools/call`
   goes from the bridge to the check's own MCP client, which sends it to the gateway with the
   agent's token. `basic-host` would forward it from an MCP client in the browser.
2. **What it proved,** against a local Node gateway and a loopback upstream with one unannotated
   tool, at the commit that adds the check. For each of the eight views:
   - the bridge completes `ui/initialize` and reads back the view's `appInfo`;
   - the view renders the linked tool's real result and reports `size-changed`;
   - rendering calls no tool;
   - the view follows a `host-context-changed` theme and answers `ui/resource-teardown` with `{}`;
   - a keyboard drill-down's `tools/call` goes through the bridge to the gateway and back, and the
     result renders;
   - there is no bridge error, page error or CSP violation.

   For the approval card, the check holds a real upstream call for approval and renders the
   pending card. The hand-off sends `ui/open-link` for the exact `approvalUrl`. It is tried twice:
   once opened, and once refused with `{ isError: true }`. The person then approves outside the
   view, through the decision API that the approval page calls. After that:
   - the exact call runs once at the upstream;
   - a repeat of the same approval is not sent again (it was first refused, and now gets the kept
     answer, [ADR 0053](0053-gateway-runs-the-approved-call.md) section 3);
   - the card renders as consumed, and its Details drill-down reads that one approval.

   A view whose script no longer matches its digest does not run under the proxy's policy and its
   own policy together. A client that does not declare MCP Apps gets no view link and no view
   document, but the same structured approval result.
3. **The bug it found.** The specification lets a host refuse `ui/open-link` either with a JSON-RPC
   error or with a result that sets `isError`. The view runtime treated any result as success. A
   refusal therefore told the person the approval page had opened, which is a false success. It
   now handles both kinds of refusal the same way and shows the address for the person to open.
   [`mcp-apps.test.ts`](../../packages/core/test/apps/mcp-apps.test.ts) covers both.
4. **Still a gap.** A harness on the official host SDK is not a shipping host. Of the shipping
   hosts, only Claude Desktop has rendered the views (2026-12-08); ChatGPT, VS Code, the AgentKit
   ADE and the rest stay Unverified in the [support matrix](../support-matrix.md#mcp-apps-audit). The check is not part
   of `pnpm test`. It needs Playwright with Chromium and the built Node adapter.

## Addendum: upstream app-only tools and views

Dropping an upstream tool's `_meta` kept upstream view references away from hosts, but it also
dropped the upstream's own statement of who may call the tool. MCP Apps lets a server mark a tool
callable only by its view: `_meta.ui.visibility` without `"model"`. A host must not list such a tool
to the model. The gateway forwards no upstream view, so no caller of the gateway can be that view.

1. **App-only tools are not catalogued.** The refresh skips a tool whose `_meta.ui.visibility` is
   present and is not an array naming `"model"`. A malformed visibility counts as app-only rather
   than visible. The tool is therefore not listed, not in `mcp_search_tools`,
   `capabilities_search` or the decision candidates, and a call by its name, direct or through
   `mcp_call_tool`, is refused as an unknown tool before the upstream is contacted. A tool without
   that field, or whose visibility names `"model"`, is catalogued and fingerprinted exactly as
   before; `_meta` is still not part of the fingerprint and is still dropped from listings.
2. **A tool that becomes app-only leaves the catalog.** A stored row would go `stale`, and stale rows
   stay visible to discovery, so the refresh deletes the row, approval included, in the batch that
   already replaces the connection's catalog. No query is added. If the upstream later lists the
   tool for the model again, it is a new tool and waits for approval when the deployment requires
   that. Until a connection's next refresh, a row stored before this change is still served.
3. **Upstream views are not federated.** Resources and resource templates with a `ui:` URI (any
   case) are skipped when the refresh stores the catalog. Listing, `capabilities_search`, reads and
   completions also skip any such row stored before, so it is never served while it waits for the
   next refresh to mark it stale. A servable template's scheme is literal, so no expansion of
   another template can reach a `ui:` URI.

No migration is needed: nothing new is stored, and the [extension
registry](../../packages/core/src/protocol/extensions.ts) and [bridge
rules](../../packages/core/src/protocol/bridge.ts) record the treatment.

## Addendum: subscription quota view

`ui://agentkit-mcp/subscriptions` (#78, [ADR 0027](0027-subscriptions-v1-and-quota-storage.md#addendum-owner-console-and-quota-view-78))
is linked from `subscription_usage` and `subscription_list` and offered only to a holder of
`subscriptions:read`, with the subscriptions flag on. It renders the granted accounts' remaining
percentage (`unknown` when not reported, never zero), reset times in the reader's local time,
freshness, reporters and per-account errors, with drill-downs that call only those two read tools.
It decides nothing: consent, linking and revocation stay on the console's authenticated pages.

## Addendum: compact views, and which tools may link one

The owner saw that every gateway call in ChatGPT opened a very long frame: `server_info` alone listed
scopes, modules, extensions and every tool. A host opens a frame for each call of a linked tool, so a
link costs screen space every time the model uses that tool, whether or not the person wants to look
([#364](https://github.com/bestagentkits/agentkit-mcp/issues/364)).

1. **Which tools may link a view.** Only a tool whose result a person asks to look at, such as a
   report, the approval cards or the person's artifacts. A tool a model calls as a step on the way to
   something else links none: `server_info`, `skills_list_available`, `skills_search`,
   `mcp_list_servers`, `mcp_diagnose`, `mcp_list_tools`, `mcp_search_tools` and `mcp_get_tool`.
   The capabilities, connections and tool review views are therefore linked by no tool
   (`linksTools: false` in [`app-views.ts`](../../packages/core/src/apps/app-views.ts)). Their
   documents stay readable under the same gates, because a host may hold a cached tool list that
   still names them.
2. **Every view opens compact.** A result shows one line (the title and the facts that matter) and a
   "Show details" button with `aria-expanded` and `aria-controls`. The details are built when the
   person first opens them. Each view has a `summary` beside its `render`. A drill-down the person
   clicked stays open. The runtime reports the height of the content, not of the document, which
   never gets smaller than its frame, so closing the details shrinks the frame again.
3. **One exception.** A pending approval asks the person to act, so the approvals view shows what
   the person chooses by without a click, for the first pending one: connection and tool as the
   heading, the pending badge, the risk, the time left, a warning only when the tool changed since the
   request (or left the catalog), the approval-page button and one sentence saying the view cannot
   decide. When more are waiting it says how many. Every other field (ids, fingerprint, argument
   digest, hints, client, dates) is in the details, with the other cards.
4. **Opened details stay short.** The details as a whole are one scroll region, at most 400 px high,
   or 300 px under a pinned approval. Tables, card lists and text blocks inside them have no height
   cap of their own, so no scroll region sits inside another. Once the region overflows it is named
   and reached by keyboard; details that fit add no tab stop.
5. **A new width is a new height.** When the host changes the frame's width, the content rewraps, so
   the runtime watches the body with `ResizeObserver`, where the browser has it. It sends
   `size-changed` only when the rounded size differs from the last one sent, so a host that resizes
   the frame in answer starts no loop, and it sends nothing while a drill-down is loading.

Both browser checks assert, at 390 px wide, that a view opens at most 120 px high (220 px with a
pending approval), that an opened view is at most 520 px high, that nothing scrolls inside the
details, that the frame grows and shrinks with the button, and that a narrower frame reports its new
height without a click. No shipping host has been checked for this change. Upstream view federation
([ADR 0026](0026-upstream-mcp-apps-federation.md)) is unchanged.

## Addendum: Swarm run view

`ui://agentkit-mcp/swarm-run` is linked from `swarm_status` and `swarm_result`, the two calls made when a
person asks how work is going or what came of it, and offered to a holder of `swarm:read`
([`swarm-run-view.ts`](../../packages/core/src/apps/swarm-run-view.ts)). It opens as one line: state,
goal and cost. Its drill-downs call only those two tools; it controls nothing. A host that polls
`swarm_status` opens a frame for each call, each one line high. The browser checks do not cover this view
yet, because the gateway they start has no Swarm runtime.

## Addendum: reading a view on a phone

A chat on a phone is about 400 px wide, and the views showed the wire's own words there. Decided
([#600](https://github.com/bestagentkits/agentkit-mcp/issues/600)):

- A time is the reader's local date and time, in the host's locale and time zone when it sends them.
- A table of four or more columns stacks into labelled rows at 560 px and below, and keeps its table
  roles.
- The usage view names the figures a person asks about and leaves the rest to the chat; its tool rows
  carry the connection's current name.

The `structuredContent` an agent reads keeps every value; the one change is the added
`connectionName`.

## Consequences

- Hosts that support MCP Apps can render the four views when an owner turns the flag on. Every other
  host, and every 2025-11-25 client, sees no change.
- A change to a linked tool's structured result can break its view's rendering. The view tests run
  the scripts against real results to catch that.
- The view documents and their CSP live in `packages/core/src/apps/`. A new view needs a
  scope gate, linked tools and a test that renders a real result.
