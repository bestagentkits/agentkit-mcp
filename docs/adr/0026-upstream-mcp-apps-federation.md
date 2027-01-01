# ADR 0026: Upstream MCP Apps federation through the gateway

Status: accepted for Option C; Option D deferred. The owner decided go for Option C and no-go for
Option D on 2026-12-08, and the open questions were answered on 2026-12-11
([decisions on #84](https://github.com/bestagentkits/agentkit-mcp/issues/84), recorded below).
Option C is implemented on the gateway side behind `MCP_APPS_FEDERATION_ENABLED`, off by default,
with an empty client allowlist, and per connection only once its owner opts it in (see
[Implementation](#implementation)). On 2027-01-01 the owner turned the flag on for the hosted gateway and chose to serve views to
generic MCP Apps hosts such as ChatGPT and Claude, before the [go/no-go criteria](#gono-go-criteria)
are met (see [Generic hosts](#generic-hosts-2027-01-01)). Staging first; production follows with its
next release. Qualifying a host, which is what those criteria are for, is the gateway half of a joint
decision with the AgentKit client host work.

## Context

MCP Apps (`io.modelcontextprotocol/ui`, SEP-1865) lets an MCP server link a tool to an HTML view
under a `ui://` URI. The host reads the view with `resources/read`, renders it in a sandbox and
relays the tool's result to it. The view talks to the host over `postMessage` JSON-RPC and may ask
the host to call tools of the same server. The specification this record was checked against is the
[2026-01-26 stable text at `87bcdc8`](https://github.com/modelcontextprotocol/ext-apps/blob/87bcdc8cb626d214917f7485595169d1540db61d/specification/2026-01-26/apps.mdx).
The gateway's own audit of it is in the [support matrix](../support-matrix.md#mcp-apps-audit).

Three rules in that specification shape this decision:

- A tool's `_meta.ui.visibility` defaults to `["model", "app"]`. The host must leave a tool out of
  the agent's tool list when its visibility does not include `"model"`, and must refuse a view's
  `tools/call` for a tool whose visibility does not include `"app"`.
- An app-only tool is "callable by the app from the same server connection only", and cross-server
  calls are always blocked for app-only tools. The host enforces both.
- A host may prefetch and cache view documents, and a server may leave views out of
  `resources/list`.

The gateway today, verified in source at `dev@98d1be1`:

- The [extension registry](../../packages/core/src/protocol/extensions.ts) serves MCP Apps
  downstream only on the 2026-07-28 era and only for the gateway's own views
  ([ADR 0024](0024-gateway-owned-mcp-apps.md), #65). The 2025-11-25 era is not served, because
  stateless serving keeps no `initialize` capabilities for later requests. Upstream treatment is
  `not-forwarded` in both eras ([ADR 0016](0016-extension-registry-and-protocol-era-bridge.md), #6).
- The catalog stores no upstream tool `_meta`
  ([`catalog-model.ts`](../../packages/core/src/catalog/catalog-model.ts)), and the
  [tool fingerprint](../../packages/core/src/catalog/fingerprint.ts) covers name, title,
  description, input and output schema and annotations only.
- [Direct tool definitions](../../packages/core/src/modules/gateway/direct-tools.ts) are rebuilt
  from the catalog. They carry the gateway's own `_meta` (source server, upstream tool name and
  fingerprint), always set `readOnlyHint: false`, and pass through only the cautionary
  `destructiveHint` and `openWorldHint`. No upstream `ui://` reference reaches a host.
- Federated resources ([ADR 0008](0008-federated-resources-and-prompts.md), #14) are wrapped as
  `agentkit-mcp://upstream/<connection>/<percent-encoded original>` by
  [`resource-uris.ts`](../../packages/core/src/modules/gateway/resource-uris.ts). The first-party
  view namespace is `ui://agentkit-mcp/`.
- A view's `tools/call` reaches the gateway exactly like the model's own call. The server cannot
  tell them apart ([threat model, B16](../threat-model.md#b16-mcp-apps-view-in-the-host-to-gateway)).

Two consequences of the current state matter even if this record is rejected:

1. Because visibility is dropped with the rest of `_meta`, an upstream tool that its server marked
   app-only is listed to the model and is callable by it like any other tool. The specification
   forbids a host to do that. No live upstream with app-only tools has been observed through the
   gateway, so this is a source reading, not a reproduced defect.
2. Nothing in the resource federation path treats the `ui://` scheme specially. An upstream that
   lists its view in `resources/list` has it federated as an ordinary wrapped resource, which a host
   could read into model context as text.

Both consequences were fixed as a separate defect in #96, independent of this record: a tool its
upstream marks app-only is never catalogued
([`isAppOnlyTool`](../../packages/core/src/catalog/catalog-model.ts)), and `ui:` resources and
templates are not federated as ordinary resources
([`isViewUri`](../../packages/core/src/catalog/catalog-items.ts)).

The gateway is one MCP server connection from the host's point of view. A host that enforces "same
server connection" therefore sees every federated upstream as the same server. Forwarding upstream
views naively would let a view of one upstream ask the host to call tools of another upstream, which
the specification intends to prevent. That is the central problem this record addresses.

## Options

### Option A: keep upstream views unsupported

Keep `not-forwarded` and the text and structured fallback. Fix only the two consequences above as
ordinary defects.

- For: no new attack surface, no host contract, nothing to qualify.
- Against: an upstream App reaches no host through the gateway, so a user who routes servers
  through the gateway loses their views. The gateway stays a reason not to adopt MCP Apps.

### Option B: forward upstream metadata and views unchanged

Copy upstream `_meta.ui` onto listed tools and relay the upstream `ui://` URIs and documents.

- For: least code, and every host that supports MCP Apps would render upstream views.
- Against: rejected. URIs from different upstreams collide. The host sees one server, so the
  same-connection rule no longer separates upstreams. Upstream metadata would be trusted as
  authority, and a host cache keyed on an upstream URI could cross principals. It breaks
  [ADR 0016](0016-extension-registry-and-protocol-era-bridge.md)'s rule that the registry never
  claims support it does not enforce.

### Option C: mediated federation for model-visible tools, to qualified hosts only

The gateway reads an allowlisted part of upstream `_meta.ui`, binds it into the catalog, maps each
view to a gateway-scoped `ui://` handle and serves it through the existing resource path with every
check repeated at read time. Views are linked only to a request that declares both the standard
extension and a gateway federation capability (see the contract below). A qualified host promises
in that capability to scope a view's calls to the view's own upstream connection, using the
provenance the gateway already puts on every direct tool. App-only tools stay unsupported: they are
hidden from the model and refused when called.

- For: an upstream view renders in a qualified host with no new authority. Every call a view makes
  is an ordinary governed call that the model could also make, with the same policy, approval,
  budget and audit. It reuses the catalog, exposure, resource federation and approval continuation.
- Against: generic MCP Apps hosts get no upstream views, because the gateway cannot rely on them to
  separate upstreams. Views that depend on app-only tools degrade to their fallback.

### Option D: Option C plus app-only tools through a host-held app binding

As Option C, and in addition the gateway issues a short-lived, sealed app binding with each upstream
view it serves. The qualified host holds the binding outside the view and outside model context,
and attaches it to the request `_meta` of each `tools/call` that the view originates. The gateway
accepts an app-only tool call only with a valid binding for the same principal, connection, view
handle and catalog revision, and refuses every other call to an app-only tool.

- For: covers upstream Apps whose buttons call app-only tools, which the specification encourages.
- Against: the binding proves only what the trusted host asserts, not that the view really made the
  call. A host defect that leaks the binding into model context gives the model the app-only tools of
  that one connection, still under the same policy. It adds a sealed token format, a request `_meta`
  key and a second host promise to qualify.

## Recommendation

Option C first, with Option D as a separate later gate. The owner makes the go/no-go decision for
each. Independent of that decision, the two consequences listed in the context are recommended as a
separate defect issue: hide upstream app-only tools from model-facing discovery and invocation, and
stop federating `ui://` resources as ordinary resources. Both only remove exposure and need no host.

The rest of this record describes Option C, with the Option D additions marked.

## Contract between the gateway and the AgentKit host

### What the host declares

On every 2026-07-28 request that should see upstream views, the host declares in its per-request
client capabilities:

- `io.modelcontextprotocol/ui` with the `text/html;profile=mcp-app` MIME type, exactly as
  [ADR 0024](0024-gateway-owned-mcp-apps.md) requires today;
- the gateway federation extension `best.agentkit/apps-federation` (revision `2026-12-11`, pinned in
  the extension registry; settings without a revision are accepted). By declaring it, the host
  promises the obligations listed below. Only an OAuth client the operator allowlisted is served.

A request without both gets no upstream view links and no upstream view reads, and the gateway
answers as it does today. The 2025-11-25 era is not served, for the reason ADR 0024 records.

### What the gateway provides

1. **Allowlisted metadata, bound in the catalog.** At discovery, and only for a connection whose
   owner opted it in (rollout step 2), the gateway keeps only `_meta.ui.resourceUri` (and reads the
   deprecated `_meta["ui/resourceUri"]` key) and `_meta.ui.visibility` from an upstream tool. Each
   must be well formed and within a size bound, or the tool is cataloged without them. A tool that
   links no view keeps its visibility only when it is model-only (`["model"]`), so the host can
   refuse a view's call to it; any other tool without a view keeps nothing. Other `_meta.ui` keys
   are dropped. Upstream claims such as `readOnlyHint` or any approval hint are never trusted, as
   today.
2. **Fingerprint and revision.** The allowlisted fields join the fingerprint material only when
   present, the way `title` joined it, so tools without views keep their fingerprints and the
   approvals bound to them. A change to a tool's view or visibility changes its fingerprint, bumps
   its revision and invalidates approvals and bindings tied to the old one.
3. **Scoped view handles.** A linked direct tool carries `_meta.ui.resourceUri` set to a gateway
   handle in a namespace separate from `ui://agentkit-mcp/` and from `agentkit-mcp://`, for example
   `ui://agentkit-mcp-upstream/<connection>/<handle>`. The handle is an unkeyed SHA-256 digest over
   the owner, the connection id, the upstream tool, its fingerprint and the original URI (as
   proposed, a keyed digest; see [deviation 1](#implementation)). It is not a secret and grants
   nothing: every read and every view-marked call re-derives it from the caller's own catalog and
   rechecks it (item 4). It is opaque, carries no secret and no original URI, collides across
   neither connections nor owners, and is stable while those inputs are, so a host can cache per
   principal.
4. **Checks repeated at read time.** A `resources/read` of a handle succeeds only when every one of
   these holds on that request: the negotiation above; the caller is authenticated and holds
   `mcp:discover` and `mcp:invoke` (a read contacts the upstream, like every federated read); the
   connection belongs to the caller, is enabled and is opted in by its owner; the tool is exposable in the
   caller's effective profile and its current fingerprint matches the handle; and the stored
   resource URI is a `ui://` URI of that same connection. Anything else answers resource-not-found,
   like an unknown URI.
5. **Bounded upstream read.** The gateway reads the original URI from that one connection through
   the existing resource path and its SSRF-safe egress
   ([ADR 0003](0003-ssrf-safe-upstream-egress.md)). It never follows a URL taken from metadata. It
   requires exactly one content item with MIME type `text/html;profile=mcp-app`, refuses an oversized
   document rather than truncating it, and does not rewrite the HTML.
6. **Resource metadata.** The gateway validates the upstream `_meta.ui.csp` domain lists (origins
   only, no wildcards beyond what the specification allows, bounded counts) and relays them, so the
   host can enforce them. It always drops `permissions` and `domain` (owner decision 5; an owner
   allowlist would need its own threat review). It adds provenance: the connection name and the
   tool fingerprint.
7. **Not in model context.** View documents travel only in `resources/read` answers to a declaring
   host. Tool results are unchanged: the upstream `content` and `structuredContent` are relayed by
   the governed call path as today, so a host without MCP Apps still gets a meaningful result.
8. **App-only tools.** A tool whose visibility lacks `"model"` is never listed to the model, never
   returned by model-facing discovery and refused by every call path with a typed error naming the
   reason. Under Option C that refusal is unconditional. Under Option D it is lifted only for a call
   carrying a valid app binding (below).
9. **Every view call is governed.** A view's `tools/call` is an ordinary call. It passes exposure,
   policy, the per-owner rate limit, the run budget, audit and the approval hold. A view can never
   satisfy an approval: a held call keeps its existing continuation, the `approval_required` result
   with its approval page or the in-band URL elicitation, decided by a person on the authenticated
   page.
10. **Caching and revocation.** The gateway keeps no shared cache of view documents. Answers are
    marked private. Revoking a connection, turning its owner's opt-in off, disabling or
    quarantining a tool, changing the profile or policies, or changing the fingerprint makes the
    next read of the old handle answer resource-not-found.

### What the host provides

1. Render upstream views only in its qualified sandbox: a separate origin with no privileged
   bindings, cookies or storage, a Content-Security-Policy enforced by the host from the relayed
   domains, and the specification's deny-by-default permissions. The host owns the sandbox and the
   gateway cannot verify it.
2. Scope each view to its upstream connection. A view served from handle connection `X` may call
   only direct tools whose gateway `_meta` names server `X`. The host refuses any other call itself,
   including calls to `mcp_call_tool` and other gateway meta-tools, and calls to tools of another
   connection. A call that needs another connection is a separate operation the person starts.
3. Never hand the view the user's gateway token or a generic transport. The host relays individual,
   validated requests.
4. Treat `ui/message`, model-context updates and any other view output as untrusted data. They never
   become a user instruction, never start a turn on their own and never count as consent or approval.
5. Make no call on mount, refresh, reopen or replay. A call happens only on a person's action in the
   view.
6. Show the view's origin (connection name) in host chrome the view cannot draw over.
7. Fall back to the tool's text and structured result whenever a view cannot be shown, and never
   claim to render HTML in a terminal or headless client.
8. Mark every `tools/call` a view originates with `_meta["best.agentkit/view"]` set to the view's
   handle, so the gateway can refuse a marked call outside the view's connection as well.

Option D adds: the host keeps each view's app binding outside the view and outside model context,
attaches it only to calls that view originates, and discards it when the view closes.

### Option D additions on the gateway

The app binding is sealed with the gateway's data keys, carries no credential, and names the owner,
connection id, view handle, tool fingerprint and an expiry of minutes. The gateway verifies all of
them on each call, accepts it only for a tool of that same connection, and still applies the full
governed path. A replayed binding after expiry, revocation or a fingerprint change is refused.

## Security and threat-model impact

Option C adds the boundary
[B18](../threat-model.md#b18-upstream-mcp-apps-view-in-the-host-to-gateway) beside
[B16](../threat-model.md#b16-mcp-apps-view-in-the-host-to-gateway). The threats and the mitigations
planned for them were:

| Threat                                                 | Planned mitigation                                                                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| S: a guessed or cross-owner handle reads another view  | Handles are digests bound to owner and connection (unkeyed, deviation 1); reads recheck ownership and answer resource-not-found |
| E: a view of one upstream drives another upstream      | Host scopes calls to the view's connection by gateway provenance; views link only to hosts that promise it                      |
| E: a view or click satisfies an approval               | View calls are ordinary calls; approvals stay on the authenticated page (#3 continuation), unchanged                            |
| E: an app-only tool is invoked by the model            | Visibility is cataloged; app-only tools are hidden and refused (Option D: only with a valid host-held binding)                  |
| T: malicious metadata or an oversized document         | Allowlisted keys, size and format bounds, exact MIME type, refusal instead of truncation                                        |
| I: SSRF, redirect or traversal through a view URI      | Only `ui://` URIs of the same connection, read through the existing egress; no URL from metadata is fetched                     |
| I: view HTML or secrets enter model context            | Documents only in `resources/read` to a declaring host; tool results unchanged; no credential in handles                        |
| I: a cached view crosses principals or outlives revoke | No shared gateway cache; private answers; handle invalidated by revoke, disable, profile or fingerprint change                  |
| T: render, refresh or replay mutates state             | Reads call no tool; the host makes calls only on a person's action                                                              |
| R: telling a view's calls from the model's             | A marked call's invoke audit names the handle digest; an unmarked view call still looks like the model's                        |

Diagnostics stay metadata only, through the existing observability surface (#60): connection,
handle digest, outcome and sizes, never HTML, prompts or arguments.

The residual risk the owner accepts with Option C is that the separation of upstreams inside one
gateway connection rests on the qualified host. The gateway can only make every call a call the
user's own authority already allowed. Option D adds the residual risk of a leaked binding, bounded to
one connection's app-only tools for minutes.

## Rollout behind a flag

1. The flag `MCP_APPS_FEDERATION_ENABLED`, off by default, needs the gateway module and
   `MCP_APPS_ENABLED`, and is refused at startup otherwise. With it off, behavior is exactly
   today's, apart from the separate defect fix recommended above.
2. A per-connection owner setting, off by default, opts each upstream into view federation
   (`appsFederation` on the connection, see [Implementation](#implementation)). With the flag on,
   only opted-in connections catalogue view links, so turning the flag on changes no fingerprint
   and forces no re-approval for an owner who did not opt in.
3. The federation extension's registry entry is `translated` upstream on the 2026-07-28 era and is
   served only while the flag is on, to an allowlisted client; the MCP Apps entry stays
   `not-forwarded`. The compatibility matrix and support matrix say which host qualification it
   depends on. The entry stays `verified: false` until a live host run is recorded.
4. Order of evidence: a controlled fixture upstream with a direct host fixture; then one authorized
   real upstream App in the qualified AgentKit host; then, separately, Option D. Gateway-owned views
   (#65) keep their own evidence. AK Render (bestagentkits/ak-render#131) is one candidate producer
   to qualify when ready, never a requirement.
5. Rollback is turning `MCP_APPS_FEDERATION_ENABLED` off for the instance, or a connection's
   `appsFederation` off for one upstream. Handles then answer resource-not-found and tools list
   without view links: the connection setting is rechecked on every read and marked call and its
   stored links are cleared at once, while the instance flag stops every link, read and marked-call
   check at once. No stored data needs migrating back. The next refresh catalogues the affected
   tools without their link, so their fingerprints return to the pre-federation value, which no
   longer matches the re-approved one: rollback needs one more re-approval of those tools
   ([deviation 4](#implementation)). Tools without a view link are never affected.

## Non-goals

- Serving upstream views to generic MCP Apps hosts that do not declare the federation capability
  (reversed by the owner on 2027-01-01, see [Generic hosts](#generic-hosts-2027-01-01)).
- The 2025-11-25 era.
- Rendering, sandboxing, CSP enforcement or AppBridge code in the gateway. The host owns them.
- Fetching arbitrary URLs, rewriting HTML, injecting credentials, or a public or shared view cache.
- A view that decides an approval, or any view action that grants a capability.
- Cross-connection actions from one view.
- Duplicating gateway-owned views (#65), general resource federation (#14), project tasks (#59) or
  quota views (#78), and any new catalog, management app or cloud dependency.
- Making the gateway depend on the AgentKit host, or the host on the gateway. Standalone gateway
  deployments and clients without MCP Apps keep working unchanged.

## Owner decisions

The open questions as written in the proposal were:

1. Go or no-go for Option C, and separately for Option D.
2. Should the defect fix ship now, independent of this decision?
3. Is a vendor extension the right way for a host to declare federation support, and is
   `best.agentkit/apps-federation` an acceptable name?
4. Which hosts may declare it?
5. Should an owner be able to allow upstream `permissions` and `domain` in resource metadata?
6. Is a one-time fingerprint change, and so a re-approval, acceptable for upstream tools that
   already declare views when the flag first discovers them?
7. Which pinned versions qualify?
8. Size bounds for a view document and for metadata, and the binding expiry under Option D.

The answers (owner decision of 2026-12-08 for question 1, proposals adopted on 2026-12-11 for the
rest, both on #84):

| #   | Decision                                                                                                                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Option C: go, to qualified hosts only, behind the rollout flag. Option D: no-go for now; app-only tools stay hidden and refused.                                                                            |
| 2   | Yes, as its own change first. Shipped in #96.                                                                                                                                                               |
| 3   | Yes: the vendor extension `best.agentkit/apps-federation`, not a key inside the standard extension's settings.                                                                                              |
| 4   | Only the AgentKit host after joint qualification, enforced by an allowlist of OAuth client ids in configuration, empty by default. A public qualification suite is a later step.                            |
| 5   | Upstream `permissions` and `domain` are always dropped in this version.                                                                                                                                     |
| 6   | Acceptable; announce it in the release notes and the console.                                                                                                                                               |
| 7   | Spec: stable `2026-01-26`. Host SDK: `@modelcontextprotocol/ext-apps` 2.0.4 (npm latest today). Gateway: upgrade `@modelcontextprotocol/server`/`client` 2.4.0 → 2.5.0 (latest today), all rechecked at G0. |
| 8   | View document at most 512 KiB, `_meta.ui` at most 16 KiB, larger refused with a typed error. Option D binding expiry: not applicable now; if Option D is reopened, 5 minutes, one connection, one owner.    |

The implementation departs from decision 7 on one pin (ext-apps 2.1.0, [deviation 6](#implementation))
and widens decision 6 to model-only tools ([deviation 5](#implementation)); both wait for the owner's
confirmation on #84.

## Implementation

What the gateway now does, with the executable owners. Anything this section does not list is as the
contract above describes.

- **Configuration** ([`config.ts`](../../packages/core/src/config.ts)). `MCP_APPS_FEDERATION_ENABLED`
  (default off) needs `MCP_APPS_ENABLED` and is refused at startup without it.
  `MCP_APPS_FEDERATION_CLIENTS` is the comma-separated allowlist of qualified OAuth client ids (at
  most 32, empty by default) and is refused without the flag.
- **Extension** ([`apps-federation.ts`](../../packages/core/src/apps/apps-federation.ts),
  [registry](../../packages/core/src/protocol/extensions.ts)). `best.agentkit/apps-federation`,
  stage experimental, settings revision `2026-12-11`, advertised on the 2026-07-28 era only to an
  allowlisted client, with `verified: false`. Its settings name the request `_meta` key a host marks
  view calls with. A host declaring another revision is not served.
- **Per-connection opt-in** ([`rest-connections.ts`](../../packages/core/src/modules/gateway/rest-connections.ts),
  migration `0030_upstream_app_views`). `appsFederation` on the connection (column
  `upstream_connections.apps_federation`, default off) is set with
  `PATCH /api/v1/connections/{id}` or the console's connection detail. Only a person may turn it
  on; anyone with `mcp:manage` may turn it off. While the flag is on, changing it refreshes the
  catalog at once, so the response names the tools that now wait for approval. Turning it off also
  clears the connection's stored links in the same transaction, and every read and marked call
  rechecks it, so a failed refresh never leaves a link served. With the flag off it is stored and
  has no effect.
- **Catalog** ([`upstream-view.ts`](../../packages/core/src/catalog/upstream-view.ts), migration
  `0030_upstream_app_views`). With the flag on, a refresh of an opted-in connection keeps
  `_meta.ui.resourceUri` (or the deprecated key) and `visibility` of a model-visible tool in
  `catalog_tools.ui_view`, only as a well-formed `ui://` URI within 16 KiB of `_meta.ui`; otherwise
  the tool is catalogued without a view. A tool without a view keeps its visibility only when it is
  model-only (`["model"]`, [deviation 5](#implementation)). What is kept joins the fingerprint only
  when present; `catalog_tools.ui_base_fingerprint` stores the fingerprint without it. The
  management API's tool detail and the console show it as `view`, and `viewLinkChanged` is true
  when a tool waits for approval only because the link joined its fingerprint.
- **Console** ([`connection-detail.tsx`](../../packages/console/src/app/pages/connection-detail.tsx)).
  The connection panel shows and toggles the opt-in. A tool held only because of its view link is
  labelled "MCP Apps view link added since approval", and the tools panel announces how many tools
  wait for approval for that reason (owner decision 6).
- **Handles and reads** ([`upstream-views.ts`](../../packages/core/src/modules/gateway/upstream-views.ts)).
  As in the contract, with these details: the handle is
  `ui://agentkit-mcp-upstream/<connection name>/<tool name hash>.<digest>`; a read needs
  `mcp:discover` and `mcp:invoke` (it contacts the upstream, like every federated read); it takes the
  federated read's governed path; and every refusal of the answer is a typed `-32010` error naming
  `invalid_view`, `invalid_view_mime_type`, `view_too_large`, `view_metadata_too_large`,
  `invalid_view_metadata` or `view_contains_credential`. CSP lists are relayed only as https or wss
  origins (an optional leading `*.` label and port), at most 32 per list.
- **Call scoping.** A host marks every call a view originates with `_meta["best.agentkit/view"]`
  set to the view's handle. With the flag on, the gateway refuses a marked call to a direct tool of
  another connection, to a tool whose catalogued visibility lacks `"app"`, to any gateway or
  meta-tool, or with a handle that no longer resolves for the caller (`view_scope_violation`,
  audited as a denied invoke with the reason). An allowed marked call's `gateway.tool.invoke` audit
  detail carries `view`, the handle's digest (never the upstream URI), so a view's call is
  identifiable. The marker only restricts: an unmarked call is an ordinary call. A qualified host
  also receives a model-only tool's visibility in its `_meta.ui`, so it can refuse such a call
  itself.
- **Fixture.** The [fixture upstream](../../apps/fixture-upstream/src/index.ts)'s `add` tool links
  a small static sum view (`ui://fixture/sum`, left out of `resources/list`) for the staging check.
- **Tests.** [`gateway-apps-federation.test.ts`](../../packages/core/test/gateway/gateway-apps-federation.test.ts)
  covers the go/no-go fixture cases: two upstreams with colliding tool names and `ui://` URIs and two
  principals, guessed, malformed, stale, expired and revoked handles, malformed and oversized
  metadata and documents, wrong MIME type, app-only tools hidden and refused, approval replay, a
  cross-connection call, a view call to a model-only tool, the view digest in the invoke audit,
  handles refused after a profile or policy change and while the tool is quarantined, the
  per-connection opt-in (off, on, off again, and its recheck), an explicit 2025-11-25 client that
  declares both extensions, gateway-owned views served beside federated ones, payload canaries,
  and no change with the flag off.

Deviations from the contract as proposed, each a deliberate choice:

1. **The handle digest is not keyed** (accepted deviation). It is a plain SHA-256 over owner,
   connection id, tool, fingerprint and upstream URI. Its security never rested on secrecy: every
   read and every marked call re-derives it from the caller's own catalog after rechecking the
   connection, the owner's opt-in, the profile, policies, state and fingerprint, so a correctly
   guessed handle of another owner still resolves nothing. What remains is that someone holding a
   handle could confirm a guessed (owner, connection id, tool, fingerprint, URI) tuple offline;
   handles go only to the owner's own qualified host, which already has all of them. A key would
   add rotation handling without adding a property.
2. **The view-call marker is new.** The contract left per-connection scoping wholly to the host. The
   marker lets the gateway enforce the same rule for every call a cooperating host marks, so a host
   defect that forgets to filter is still caught; it cannot tell an unmarked view call from the
   model's.
3. **A credential inside a view document is refused, not scrubbed**, because the gateway does not
   rewrite HTML.
4. **Rollback changes fingerprints too.** Turning the flag or a connection's opt-in off makes the
   next refresh catalogue the affected tools without their link, so their fingerprints return to the
   pre-federation value, which no longer matches the re-approved one: they need one more
   re-approval. Tools without a view link are never affected.
5. **Model-only tools join the one-time re-approval.** Question 6 named tools that link a view. A
   model-only tool (`visibility: ["model"]`) that links no view is catalogued with its visibility too,
   because the specification makes the host refuse a view's call to it, which a host cannot do once
   the gateway drops the visibility; the gateway refuses such a marked call as well. Its fingerprint
   therefore changes once when its connection is opted in. Tools whose visibility is absent or
   includes `"app"` keep theirs. To be confirmed by the owner on #84.
6. **Host SDK pin.** The owner's decision names `@modelcontextprotocol/ext-apps` 2.0.4, which the
   npm `latest` tag names. The repository pins 2.1.0, and that pin predates this change: `dev` has
   pinned and tested 2.1.0 since #96. Observed on the npm registry on 2026-12-11: `latest` is 2.0.4
   and `release-2.0` is 2.0.3; 2.1.0 was published on 2026-10-27, 75 minutes after 2.0.4, and is not
   deprecated, but no dist-tag names it. To be confirmed by the owner on #84; until then the
   decision row stays as the owner wrote it.

Pinned versions, rechecked on 2026-12-11:

- Specification: MCP Apps stable `2026-01-26`, at
  [`87bcdc8`](https://github.com/modelcontextprotocol/ext-apps/blob/87bcdc8cb626d214917f7485595169d1540db61d/specification/2026-01-26/apps.mdx).
- Host SDK: `@modelcontextprotocol/ext-apps` 2.1.0, as `dev` has pinned for the reference host
  since #96 ([deviation 6](#implementation): the owner's decision names 2.0.4, which npm `latest`
  still names; 2.1.0 was published on 2026-10-27 and is not deprecated).
- Gateway SDK: `@modelcontextprotocol/server` and `client` 2.5.0, the latest release, upgraded in a
  separate change after the whole typecheck and test suite passed unchanged. 2.5.0, like 2.4.0, has
  no MCP Apps helper; the implementation needs none.

## Go/no-go criteria

The owner says go for Option C only when all of these are recorded with an exact commit, the
commands run and the versions used, with fixture and live evidence kept apart:

- The pinned specification and SDK versions, and a compatibility table of supported and unsupported
  paths for both eras.
- The AgentKit host's qualification of its sandbox and of per-connection call scoping, accepted
  jointly with the AgentKit client host work. If either is unproven on a platform, that platform gets
  no upstream views.
- A fixture run with two upstreams whose tool names and `ui://` URIs collide, and two principals,
  showing no wrong-connection and no cross-owner read or call.
- Tests for guessed, stale, expired and revoked handles; malformed and oversized metadata and
  documents; wrong MIME type; app-only tools hidden and refused; approval replay; and a view that
  tries to call another connection's tool.
- One authorized real upstream App, rendered in the qualified host, with a mapped view read, one
  reversible authorized action with its audit record, and close and reopen without a repeated call.
- Payload canaries showing no credential and no HTML in model context.
- The per-connection owner opt-in (rollout step 2) in place and tested, so turning the flag on
  changes no fingerprint and forces no re-approval for an owner who did not opt in, and the console
  announces the one-time re-approval of the owners who did.
- The audit record of every allowed view-marked call naming the view's handle digest.
- Existing behavior unchanged: gateway-owned views, skills, tasks, resources, artifacts, auth and
  both protocol eras.
- No open High or Critical finding in the qualified scope, and disable and rollback documented.

Option D needs, in addition, the binding format and its tests for replay, expiry, cross-connection
use and leak containment, and the host's proof that the binding never reaches the view or model
context.

A no-go leaves Option A in place. Nothing in this record is carried out automatically, and no
implementation, release or deployment follows from it without the owner's decision.

## Generic hosts (2027-01-01)

Owner decision, on a card that stated the cost: a view of an enabled server may ask to call another
server's tool. `MCP_APPS_FEDERATION_CLIENTS=*` serves any 2026-07-28 client that declares
`io.modelcontextprotocol/ui` with `text/html;profile=mcp-app`, still only for connections whose owner
opted in. The hosted gateway sets it; the code default stays empty. This supersedes, for generic
hosts only, the rule above that a host without per-connection call scoping gets no upstream view.

A generic host neither scopes nor marks a view's calls, so the gateway narrows them through the one
rule the MCP Apps specification obliges every host to enforce (a host must refuse a view's call to a
tool without `"app"`; not verified in any live host): when a listing links an upstream view, every
tool outside the servers whose views it links, gateway tools included, is listed with
`_meta.ui.visibility: ["model"]`, and a tool listed for apps only is left out. A qualified client
that declares the vendor extension is still served as one, or not at all on another revision. In
`hybrid` mode the listing also includes up to 20 view-linked tools of opted-in connections, because a
host learns a view from the listing. An `on_demand` profile lists no direct tool and so no view.

Accepted residual risks, each resting on the host or on the owner's policies:

- A view can ask to call the direct tools of another server whose view is listed too; visibility is
  per tool, not per view. Policy, approvals, limits and audit apply as to the model's calls, so under
  the automatic permission preset a write runs.
- A host that ignores visibility, or forwards a view's call to a name the listing does not carry,
  is not stopped by the gateway, and the call cannot be told from the model's.
- Resources have no visibility: a host that relays a view's `resources/read` lets it read what the
  owner's model could read.
- A view may send `ui/message` as the user, or `ui/update-model-context`. A host that adds them to
  the conversation, with or without asking, lets a view steer the model into any tool, which no
  visibility prevents. A generic host does not promise to treat view output as untrusted or to call
  nothing on mount.
- For these owners, the gateway's own views (ADR 0024) cannot call tools in a generic host.
- Hosts are not qualified for sandboxing, and the extension stays `verified: false`. Whether ChatGPT
  declares the MCP Apps capability on each request is unverified; if no view shows there, check that
  first.

Rollback: remove `*` from `MCP_APPS_FEDERATION_CLIENTS`. Views stop being served at once. With no
other client listed, the next catalog refresh also drops the view links, so the fingerprints of the
tools that had one change back and each waits for one re-approval, as when
`MCP_APPS_FEDERATION_ENABLED` is turned off.
