# Features reference

The complete, detailed list of what the code in this repository does today. The root
[README](../README.md) has the short overview. Optional features are named with the flag that
turns them on; anything marked "off by default" does nothing until an operator enables it.

- Remote **Streamable HTTP** MCP endpoint, stateless, built on the official TypeScript SDK v2. It
  serves 2026-07-28 clients and 2025-era clients (legacy `initialize`) from the same handler.
- **Protocol hardening** ([ADR 0013](adr/0013-protocol-hardening-listen-cache-telemetry.md)):
  - Routing headers (`Mcp-Method`, `Mcp-Name`, including the `=?base64?…?=` form) must agree with
    the body. They are checked in both eras and are never used for authorization. A mismatch gets
    HTTP `400` with JSON-RPC `-32020` (`HeaderMismatch`), and the message names only the header.
  - Bodies are capped at 4 MiB (`413`).
  - `x-mcp-header` annotations are left out of listed upstream tool schemas, because the gateway
    cannot mirror them.
  - On the 2026-07-28 era, `subscriptions/listen` delivers `tools`, `prompts` and `resources`
    `list_changed` to a caller holding `mcp:discover`. Per-resource subscriptions are not served.
    The 2025 era keeps `listChanged: false`.
  - Every cacheable result is answered `cacheScope: private` with `ttlMs: 0`.
  - An inbound W3C `traceparent` continues into the gateway's traces.
- **Native Skills over MCP** (`io.modelcontextprotocol/skills`, SEP-2640): `skills/list`, `skills/get`
  and digest-verified `resources/read`, plus compatibility tools (`skills_search`,
  `skills_list_available`, `skills_read`) for hosts without native skills support. Search ignores
  case and diacritics, so Vietnamese works with and without them.
- **SkillX packages** (`SKILLX_PACKAGES`, off by default): pinned public packages from the SkillX
  registry are served next to the built-in skills, with signed-manifest digests checked on every
  read. Built-in skills win any URI collision, and a SkillX outage leaves the built-ins serving while
  the packages are retried later ([ADR 0012](adr/0012-skillx-packages-beside-built-in-skills.md)).
- **Personal skill library** (`SKILL_LIBRARY_ENABLED`, off by default): each person installs public
  SkillX releases under `/api/v1/skills/library`, updates them, rolls back to one of the three
  previous releases, and switches them on or off. Installed skills are served only to that person's
  MCP sessions, after the instance's own skills. Verified manifests and bytes are kept, so installed
  skills keep serving while SkillX is down ([ADR 0020](adr/0020-per-owner-skill-library.md)).
  Keyword searches can return public release packages alongside SkillX listings. The Store never
  infers an installable package from a listing's slug or author.
  The console's Skill Store includes a beta starter link to `@bestagentkits/plan` `0.1.0` on the
  default browse view and plan searches. The link is advisory: verify the signed release and review
  its preview before selecting **Install**. The installation keeps the signed source release pin;
  for the exact leading `name: ak:plan` frontmatter, the MCP projection serves `name: plan` and
  reports a digest of those adapted served bytes. Kit entitlement rules are unchanged.
- **Paid kit skills** (`KIT_SKILLS_ENABLED`, needs the library and the gateway client): the skills of
  each AgentKit kit a person owns are synced into their account and served to their own MCP sessions
  only, at `skill://agentkit/<slug>/SKILL.md`. The gateway asks agentkit.best which kit releases the
  person may lease (`GET /api/agentkit/leases/kits`), leases the newest release on
  `KIT_SKILLS_CHANNELS` (default `stable,beta`, preferred first) whose SkillX bindings are published,
  and verifies each bound `@agentkit/<slug>` manifest and its signed kit binding. File bytes are
  never stored: every read is fetched from SkillX under a lease the person holds at that moment and
  checked against the signed manifest. The entitlement is confirmed again with a new lease every
  15 minutes; a kit no longer owned loses its skills then, and a lease agentkit.best revokes drops its
  sync at the next scheduled run. `GET`/`POST /api/v1/skills/library/kits` show and force a sync.
  A kit that serves no skills because a step failed is never silent: `skills_list_available` and
  `skills_search` add `notices`, the two routes add `problems` (kit, step, reason and next action),
  and the gateway logs `kit skills sync failed` with the kit, step and reason.
  SkillX accepts only leases agentkit.best issued for `https://mcp.agentkit.best/mcp`, so staging
  (issuer `staging.agentkit.best`) lists and leases but cannot read kit content. See the
  [auth contract](auth-contract.md#entitlement-leases-for-paid-kit-content-issue-69).
- **AgentKit OAuth resource server**: RFC 9728 protected resource metadata, local JWT verification
  against the issuer JWKS with exact issuer and audience (RFC 8707), `401` challenges that start the
  host's sign-in. Tokens are never forwarded upstream. A signed-in caller needs `skills:read` to
  list, get or read skills through any path (native methods, `resources/read` and the compatibility
  tools). Without it, those requests get HTTP `403` with the MCP authorization scope challenge
  `WWW-Authenticate: Bearer error="insufficient_scope", scope="skills:read"` before dispatch, so a
  host can ask the user to approve the scope (a JSON-RPC batch containing a skills request gets the
  403 too). An embedder's own transport that cannot answer with HTTP, such as stdio or in-memory,
  refuses in band with JSON-RPC error `-32003` and
  `data.error = "insufficient_scope"`. Anonymous callers under `AUTH_MODE=optional` keep reading the
  public skills. The authorization server must issue `skills:read` before an instance requires real
  tokens; until it does, every signed-in host gets the challenge on skills requests. Embedders of `@agentkit-mcp/core` get the same rule: `createSkillsExtension` wraps
  its provider in the exported `requireSkillsRead` guard.
- **Service principals** (OAuth client credentials, no browser): a client credentials token the
  AgentKit authorization server issues for this gateway is accepted as its own principal, keyed by
  its client ID. It never sees its owner's connections or inherits the owner's kits or admin rights,
  holds at most `skills:read` and the `mcp:*` scopes (any other scope on its token is ignored),
  reaches only modules that opt in (the gateway; never `account`, `contributor` or `build_with_ak`),
  cannot decide approvals, add `allow` policies or approve tools, resources or prompts. Its owner
  decides on the account page whether its writes run (Automatic, the preset of a new client) or are
  refused with `approval_unavailable`, and may name the only servers it can use
  ([ADR 0052](adr/0052-service-agent-access-in-the-token.md)). All clients of one owner share one set of
  rate limits and caps, and a client unseen for 30 days has its tenant deleted by the scheduler.
  Audit events name the principal kind, the delegation chain and the service owner.
  See the [auth contract](auth-contract.md#service-principals-oauth-client-credentials) and
  [ADR 0011](adr/0011-service-principals-and-machine-identity.md).
- **Enterprise-Managed Authorization** (`EMA_ENABLED=true`, off by default and off in staging; not
  yet verified with a real IdP or client): an organization's managed MCP client exchanges an ID-JAG
  from the organization's IdP at this gateway's own token endpoint (`POST /api/v1/ema/token`, MCP
  extension `io.modelcontextprotocol/enterprise-managed-authorization`, revision 2026-07-28) for a
  5-minute opaque access token. The token acts as the AgentKit user the enterprise identity was
  explicitly linked to (the user previews and confirms a one-time code), narrowed to the role's
  scopes (never `mcp:manage`), approved upstream origins and exposure profile, each capped by what
  the user consented to when confirming (a later widening applies only after they consent again),
  and is never forwarded upstream. It gets no artifact tools or routes.
  Organizations, trusted issuers, clients, role policies, links and grants are managed under
  `/api/v1/ema/...` by `EMA_ADMIN_SUBJECTS`; a role change, policy change, unlink, issuer removal,
  key rotation, client removal, or disabling or deleting the organization ends live tokens at their
  next request, including a token issued while the change was being made.
  Entitlement needs no extra configuration: an organization an `EMA_ADMIN_SUBJECTS` admin
  registered and has not disabled or deleted is entitled, and an embedder can replace that default
  with its own `checkEntitlement` hook. Still advertised as unverified (no real IdP proof yet). See
  [ADR 0018](adr/0018-enterprise-managed-authorization.md) and the
  [auth contract](auth-contract.md#enterprise-principals-enterprise-managed-authorization).
- **MCP over MCP gateway** (`MODULES=gateway`, on in staging): each signed-in user connects their own
  upstream MCP servers. Upstream credentials are sealed with AES-256-GCM and never shown again, and
  every upstream request goes through an SSRF-safe fetch (HTTPS only, DNS-over-HTTPS check, private
  and metadata addresses refused, this instance's own hosts including `ALLOWED_HOSTS` refused,
  credentialed cross-origin redirects refused). An agent is listed
  a fixed core of tools that finds, describes, reads and calls everything else, however many servers,
  API endpoints, databases and modules there are, plus the tools its owner pinned (see **Exposure
  profiles** below):
  - `mcp_list_servers`, `mcp_search_tools` (BM25, 5 hits unless `limit` asks for up to 25), `mcp_list_tools`,
    `mcp_get_tool` need `mcp:discover`. For such a caller `tools/list` shows the gateway's own tools in
    short: summary descriptions, compact input schemas, no output schemas. `mcp_get_tool` with `tool`
    alone returns one in full; calls are still validated against the full schema
    ([ADR 0047](adr/0047-compact-tool-listing.md));
  - the best three `mcp_search_tools` hits carry a compact input schema and the fingerprint, so
    `mcp_call_tool` can follow the search directly; a hit that is held for review, or whose schema
    stays too large, is read with `mcp_get_tool`. An empty server, tool or search answer says what
    to do next in `next`, with the console page in `consoleUrl` where the console is on;
  - **A fixed core is listed** ([ADR 0091](adr/0091-a-fixed-core-of-tools.md)): a person's agent is
    listed `server_info`, `skills_search`, `skills_read`, `mcp_search_tools`, `mcp_get_tool`,
    `mcp_read_tool`, `mcp_call_tool`, `mcp_list_servers` and, where the instance serves them,
    `mcp_get_call_result`, `mcp_add_server`, `mcp_run_code`, `memory` and `artifact_upload`. Every
    other tool of every module (SSH, Swarm, API Vault, workflows, logs and so on) is found with
    `mcp_search_tools` and run with `mcp_read_tool` or `mcp_call_tool` by passing `tool` and
    `arguments` without `server`. The call meets that tool's own scope, validation, rate limit and
    audit, and calling it by its own name still works. `server_info` names the tools left out, and
    "show all tools" lists them: `tool_listing` in chat, the console's Settings page,
    `PUT /api/v1/tool-listing`, or `GATEWAY_LIST_ALL_TOOLS` as the instance's default;
  - **`mcp_read_tool`** is `mcp_call_tool` for reads alone. It carries `readOnlyHint: true`, so a host
    need not ask before each call, and refuses with `not_read_only` any tool not known to only read: a
    gateway tool needs its own `readOnlyHint`, an API operation or database query its declared class,
    and a server's tool `trustAnnotations`. Each search hit names the one to use
    in `callWith`;
  - `mcp_diagnose` (also `mcp:discover`) says before a long run whether it can start: pass the
    `tools` it will call or a saved `workflow`, or nothing to check every enabled server. It answers
    everything that is missing at once (an ended sign-in, a missing or refused key, a server that is
    off, a changed tool, a rule that denies or asks, no calls left) with one `setupUrl`, the console
    page where the owner completes all of it. A sign-in that ends soon is renewed on the way. A saved
    workflow is checked the same way before its first step and refused with `setup_required` when it
    would stop ([ADR 0058](adr/0058-check-a-run-before-it-starts.md));
  - with `server`, `mcp_diagnose` returns one server's health, the secret-free view of
    `GET /api/v1/connections/{id}/health` without its free-text error message (which may quote the
    upstream), with the error code and a hint naming the exact REST route to fix it. That answer
    never contacts the upstream, refreshes a token or changes state, so a person still
    makes every fix through the management API;
  - `capabilities_search`, `decisions_route`, `decisions_test` and `decisions_get_config` (also
    `mcp:discover`) are unified discovery and the deterministic Decision Layer
    ([ADR 0025](adr/0025-unified-discovery-and-decision-layer.md)). One keyword search ranks the
    upstream tools, skills, resources and prompts the caller may use, and routing recommends the best
    few for a task with an explanation: identity and version, matched terms, applied preference rules,
    trust, risk, whether approval is needed and how to use each one. Only capabilities that pass the
    token's scopes, the enabled state, the exposure profile, the owner's policies and the tool state
    gates are ranked, so a result can never name one the caller cannot use. A REST operation is judged
    in its collection's active environment, as a call that names none is. It grants nothing:
    using a tool still runs every policy and approval. The owner's preference rules (`prefer` or
    `avoid` by kind, connection or tag, with a weight) reorder relevant candidates only; a person
    changes them with `PUT /api/v1/decisions/config` and `decisions_test` dry-runs a config without
    storing it. Deterministic routing needs no model key, contacts no model or upstream MCP server and
    counts against the `decision_query` limit;
  - optional semantic rerank with the owner's own model key (`DECISION_RERANK_ENABLED=true`, off by
    default): an owner stores up to 3 providers with `PUT /api/v1/decisions/provider` (OpenRouter, an
    OpenAI-compatible https endpoint on a public host, or Workers AI through their own Cloudflare
    account id and API token), so the operator never pays for inference. A route asks for it with
    `rerank: true` (or the owner's `rerankByDefault`); the provider sees only the task and the best
    candidates' ids, kinds, names and short descriptions, and may only reorder them. A timeout,
    provider error, invalid answer or spent daily budget answers the deterministic order with
    `fallback` saying why. Keys are sealed with the data keyring and never returned, logged or
    audited, and no MCP tool takes one; `decisions_get_config` shows the non-secret status. See the
    [ADR 0025 addendum](adr/0025-unified-discovery-and-decision-layer.md#addendum-bring-your-own-key-semantic-rerank);
  - `mcp_call_tool` needs `mcp:invoke` and runs the owner's policies. In Automatic mode, the preset,
    it calls the tool at once unless a rule asks or denies. In review mode tools that are not
    read-only return `approval_required`, and a different client of the owner approves the exact call once.
    It only calls tools the caller could discover (enabled, not quarantined, not hidden by a
    `discover` deny). A request waits up to 24 hours. Once approved, the gateway sends the call itself,
    once, and keeps the answer for the agent, which gets it by repeating the call
    ([ADR 0053](adr/0053-gateway-runs-the-approved-call.md)). An approval is single use and is consumed
    when the call starts, so a call whose upstream then fails needs a new approval.
    - `projection` (`{syntax: jsonpath|jmespath, expression}`) narrows an answer. For an MCP server's
      tool it reads the structured content, or a single JSON text block, and answers `{projected}`;
      when it cannot be applied, the whole answer comes back with a note, never an error that would
      invite repeating a call that ran. Code, functions and workflows filter an MCP answer themselves,
      so an MCP `projection` there is refused; an error answer is never filtered or cut.
    - An MCP answer over 64 KiB that goes to a model is cut: it starts with `RESULT CUT`, the full
      size, the top-level fields and how to narrow with `projection`, then the first 24 KiB. Nothing is
      dropped silently. Code (a Code Mode run, a function or a workflow) reads the whole answer, and a
      tool declared to change things is never cut, since asking again would repeat the change. The
      projection and the cut apply as the answer is handed over: the response cache, a kept answer and
      a background job hold it whole, within their own size limits.
    - The outcome can be unknown when a call breaks after its request was sent. This covers a
      transport failure, a timeout, a cancellation, or an oversized or malformed answer. The error
      then carries `outcome: "unknown"`, and `retryable: true` only for a read tool. For any other
      tool, the remediation asks the caller to check the call's effect before repeating it. The
      gateway never repeats a tool call itself.
    - A write can carry an `idempotencyKey`, any unique name the agent chooses. The gateway sends the
      call once per key, client and owner within 24 hours and answers every repeat with the first answer,
      marked with `_meta["best.agentkit/sentAt"]`. An upstream whose input has an idempotency key
      property, or an API operation that declares the `Idempotency-Key` header, is given a derived key, so a
      lost call may be repeated. Without one the gateway says that it cannot tell, and does not send
      the call again under that key; an error answer stays the key's answer too. Answers are kept up to
      64 KiB each, about the latest 1,000 of an owner. A repeat is audited as `gateway.tool.repeat` and does not count as an
      invocation ([ADR 0057](adr/0057-bursts-wait-and-writes-repeat-safely.md)).
    - A call that takes long goes on in the background, for up to 12 minutes, even when the agent
      disconnects ([ADR 0064](adr/0064-long-calls-go-on-in-the-background.md)). The gateway sends a
      tool there when it was slow in the last 30 days or never answered before, or when the agent says
      `background: true`. The request waits up to 20 seconds; past that it answers
      `{status: "running", callId}`, and `mcp_get_call_result` with that `callId` gives the answer, for
      24 hours, or stops the call with `cancel: true`. A client that declares MCP Tasks gets a task
      instead. An agent that lost its connection before it had the `callId` repeats the call with its
      `idempotencyKey` and is given the one that still runs. Any other call ends
      with its request, within 30 seconds. An interrupted write is never sent again: it ends as
      `outcome_unknown`. On by default; `GATEWAY_BACKGROUND_CALLS_ENABLED=false`
      turns it off.
    - Arguments are checked against the tool's catalogued input schema before any approval or
      upstream call. The dialect is JSON Schema 2020-12 when `$schema` is absent or names no
      recognizable draft; draft-04, draft-06 (checked as draft-07), draft-07 and 2019-09 apply
      when `$schema` names them, and draft-03 or older is refused. A mismatch returns
      `invalid_arguments` naming the failing argument as a JSON Pointer, for example
      `"/items/1/name"`, and the failing keyword (never schema text such as `const`, `enum` or
      pattern values); it never reaches an approver or the upstream and never uses up an approval.
    - Some keywords are not asserted, so the upstream remains the authority for them: `format` is
      treated as an annotation, as 2020-12 specifies, and a `pattern` that is a valid regular
      expression only without the Unicode flag (for example `\_`) is skipped. A `patternProperties`
      key of that kind refuses the schema, because skipping it would change what
      `additionalProperties` covers.
    - The check is bounded: only local `$ref`s (nothing is ever fetched), limits on schema size,
      depth, node count, enum length, pattern length (512 characters each, 65,536 in total across
      a schema's distinct patterns), pattern nesting and repetition counts (at most 1,000 for the
      minimum of `{m}`, `{m,n}` or `{m,}`, or the maximum of a narrow `{m,n}`; a wide range such
      as `{0,100000}` is costed per scanned character), and no nested repetition that cannot be
      proved unambiguous (`(a+)+` is refused, `^[a-z0-9]+(?:-[a-z0-9]+)*$` is not). These checks
      cover every subschema the validator can evaluate, including one under a vendor keyword that a
      `$ref` reaches; vendor keywords nothing references are ignored. Preparing a schema (indexing
      it, compiling and analysing each distinct pattern once, in time linear in its length) is
      bounded by these limits rather than by the work budget, and the result is cached.
      Arguments are capped at 20,000 values, 64 levels and 1 MiB serialized. Every validation runs
      under a fixed work budget: each subschema evaluation, argument read, key listing and string
      scan is charged, and a call over the budget is refused with `schema_unsupported`
      (`too_complex`). Measured on Node the budget is roughly 100 ms of validation work at worst.
      A list of plain objects near the 20,000-value cap fits in it; every `anyOf` or `oneOf`
      variant is evaluated against each item, so a list checked against a union of N variants
      reaches the budget at about 1/N of that (a 12-variant union at about 9,000 values), and a
      larger call can be split. Under a schema that uses `uniqueItems`, arguments whose arrays are all
      duplicate-free are checked in linear time at any size; once any argument array contains
      duplicates, the estimated pairwise comparisons (schema nodes using `uniqueItems` times the
      sum of squared array lengths) are capped at 1,000,000 (`invalid_arguments` with keyword
      `size`). Each regex match is charged an upper bound on its backtracking before it runs,
      estimated from the pattern: linear for anchored patterns such as base64, UUID, date, slug,
      dotted-name or host-name checks, polynomial in the string length when quantifiers can hand
      characters to each other, even across an optional element, or the pattern is unanchored
      (`a*b`, `^\d+\.?\d+$`, and a typical email pattern, which really is quadratic on a run of
      dots), and exponential for ambiguous repeated groups (`(a|a)*`); a counted repetition is
      charged its count on every attempt (`a{999}b` unanchored is 999 steps per start), so such a
      match on a long string is refused instead of run. The estimate is a static analysis built never to
      underestimate the backtracking degree, checked against measured V8 growth; the runtime's CPU
      limit stays the backstop (Workers Free has no configurable `cpu_ms`). A
      schema outside these bounds, or one using `$dynamicRef`, `$dynamicAnchor`, `$recursiveRef`,
      `$recursiveAnchor` or a reference cycle that never consumes the arguments, returns
      `schema_unsupported`. This is deliberately fail-closed with no opt-out: the gateway never
      forwards arguments it could not check, so such a tool cannot be called through the gateway
      until its upstream simplifies the schema.
    - Everything the upstream sends for one call is capped at `UPSTREAM_MAX_RESULT_BYTES` (2 MiB by
      default), counted as it streams. A larger result is refused with `too_large`, never
      truncated; the tool may still have run upstream, so ask for less data rather than retrying a
      write.
    - Request budget: one call makes at most 4 upstream HTTP requests (the MCP handshake, its
      notification, the SDK's stream GET and the call), each following at most 2 redirects. With
      the DNS-over-HTTPS lookups that is at most 36 outbound fetches, plus 3 to renew an expiring
      OAuth grant and 3 to revoke a refused one: 42 in the worst case, inside the 50 external
      subrequests Workers Free allows one invocation. An upstream that needs more (including a
      client that probes protocol versions and needs a fifth request) answers `budget_exceeded`;
      the refused request is never sent and nothing is recorded on the connection.
    - Cancellation: when the caller's HTTP request is closed or aborted, the upstream request is
      aborted too, for streamed (SSE) and plain JSON responses alike; the Worker enables
      `enable_request_signal` so a disconnect reaches the request signal. Because serving is
      stateless, a `notifications/cancelled` sent as a separate request reaches a fresh server
      instance and cannot cancel a call in flight; close the request instead.
    - Progress: when the caller sends a `progressToken`, upstream `notifications/progress` are relayed
      on the caller's response stream: only increasing values, at most 1000 per call and one per
      100 ms (a burst is coalesced to its latest update), `total` only when it is at least the
      progress and does not shrink, and messages stripped of control, zero-width, bidi and Unicode
      tag characters first and then of credentials (also percent-encoded, base64 or base64url, and
      the decoded user and password of a Basic credential). A caller that forces
      plain JSON responses gets no mid-call progress, only the result.
  - **Exposure profiles** ([ADR 0007](adr/0007-exposure-profiles-and-modes.md)): the owner's
    default profile chooses which connections and tools are exposed, and how.
    - `on_demand` lists only the meta-tools.
    - `direct` also lists every exposable tool, pinned tools first and the rest by connection and
      name, at most 200.
    - `hybrid` is the default. It also lists the pinned tools, whatever their risk, at most
      `hybridLimit` (default 20, at most 50).
    - An API operation or a database query is never listed in any mode, pinned or not: a collection
      can hold hundreds. It is found and called by argument; a call by its old alias still works.
      A request that renders upstream MCP Apps views also lists, beyond `hybridLimit`, up to 20
      view-linked tools of the connections opted into views, whatever their use or risk
      ([ADR 0026](adr/0026-upstream-mcp-apps-federation.md#generic-hosts-2027-01-01)).
      Without a stored profile every owner gets this built-in hybrid default (all connections, no
      pins), so a new owner sees only the core until they pin a tool or switch to `direct`.
    - A tool is listed only while it is in the profile, enabled, neither quarantined nor stale,
      has an object input schema, is not hidden by a `discover` deny and is not denied for
      `invoke`. The profile also scopes `mcp_list_servers`, `mcp_search_tools`, `mcp_list_tools`,
      `mcp_get_tool` and `mcp_call_tool`; a left-out tool answers like a missing one.
    - A tool its upstream marks app-only for MCP Apps (`_meta.ui.visibility` without `"model"`) is
      never catalogued: an app-only tool is not forwarded, so it is not listed, searched
      or callable through the gateway, and a stored one is removed at the connection's next refresh.
    - Listed tools need both `mcp:discover` and `mcp:invoke`. Each is named
      `<connection>__<tool>`, for example `github__search_issues`. A name with characters outside
      `[A-Za-z0-9_-]`, longer than 64 characters, ambiguous at the `__` split or whose alias would
      end in `_` plus 8 hex digits (a tool named `deadbeef`, say) is cut and gets an 8-hex-digit
      hash of the tool name. An alias depends only on the connection and tool names, never on
      order, pins or usage. Two exposable tools of the profile that still share an alias, listed or
      not, or an alias equal to a gateway tool name, are both left out of the listing and reachable
      through `mcp_call_tool`, so a listed tool never shadows another.
    - A listed definition always says `readOnlyHint: false` and passes through only the upstream's
      cautionary `destructiveHint: true` and `openWorldHint: true`. Its description starts with a
      sentence naming the tool and its connection. Its title, description and the `title`,
      `description` and `$comment` text inside its input schema are stripped of hidden characters
      and capped (500 characters in the schema). A definition over 32 KiB is left out, and the
      listing stops at 256 KiB of direct definitions; a left-out tool stays callable.
    - A call by alias resolves any exposable tool of the effective profile, not only the listed
      ones, and counts against the call rate limit first, even for an unknown alias. It runs
      exactly the `mcp_call_tool` path: rate limit, profile and
      discoverability checks, fingerprint, policy, argument validation, approvals, result cap,
      cancellation, scrubbing and audit (marked `via: "direct"`). It is pinned to the fingerprint
      the gateway resolves, or to the one the host echoes in `_meta["best.agentkit/fingerprint"]`.
      To repeat an `approval_required` call, use `mcp_call_tool` with the `approvalId`, or the alias
      with `_meta["best.agentkit/approvalId"]`.
    - The list is computed per request: 1 D1 query in `on_demand`, 4 in `hybrid`
      with pins and in `direct`, and 5 in `direct` with pins (profile, connections, policies, pins,
      catalog), plus one when a hashed
      alias is listed (to find tools sharing it), and one for a request that renders upstream views. Each catalog read is a bounded, index-ordered
      query: at most the listing bound, never the catalog size, with no outbound fetch. A call reads
      only its own tool by index.
    - On the 2026-07-28 era, a caller holding `mcp:discover` is offered `tools.listChanged: true`
      and receives `notifications/tools/list_changed` on a `subscriptions/listen` stream. The
      notification fires when a write can change its list, such as a catalog refresh, an approval,
      or a profile, policy or connection change.
      - Each stream checks one per-owner change counter every 30 seconds (one D1 read).
      - A stream completes gracefully after 40 checks (about 20 minutes), at token expiry or on a
        storage error. The client then re-listens.
      - Opening a stream counts against the owner's `listen` rate limit (30 an hour, across every
        instance), and an owner may hold at most 4 open streams per runtime instance.
      - A stream ends at its token's expiry at the latest and re-verifies the token every 10 checks.
      - The 2025 era advertises `listChanged: false`: with no session and `GET` answered `405`, it
        has no stream to carry notifications. Those hosts see a changed list the next time they
        list tools.
    - A call that reached the upstream counts as one use of the tool.
  - Tools whose definition (name, title, description, schemas or annotations) changes upstream are
    quarantined until the owner approves the new version. In Automatic mode a compatible change (new
    wording, a new optional field; never one that could break a call or declares more risk) stops
    nothing: the tool keeps running on its approved definition, agents never see the new one, and the
    owner switches to it from the tool's page or with `PATCH .../tools/{name}`. A call of a changed
    tool that did stop answers `tool_quarantined` with what kind of change it was and how to go on
    ([ADR 0054](adr/0054-compatible-tool-changes.md)). Upstream titles are capped at 200
    characters and descriptions at 4000, truncated with `…`.
  - **Resources, prompts and completions** ([ADR 0008](adr/0008-federated-resources-and-prompts.md)): the server advertises `resources`, `prompts` and
    `completions`. `listChanged` follows the tools rule above: it is true only on the 2026 era and
    only for a caller with `mcp:discover`. Every list and read is answered with `cacheScope: private`
    and `ttlMs: 0`, whatever an upstream claims.
    - First-party, read-only views of the caller's own gateway state need `mcp:discover`:
      `agentkit-mcp://gateway/policy-summary` (the owner's rules with connection names and the
      defaults; management information, so it also needs `mcp:manage` and is listed only with it),
      `agentkit-mcp://gateway/profiles/effective` and
      `agentkit-mcp://gateway/connections/{id}/diagnostics` (listed per connection and as a
      template), the same secret-free view `mcp_diagnose` returns. They never contact an upstream
      and cost at most 2 D1 queries. Four static prompts (`gateway_connect_server`,
      `gateway_diagnose_tool_call`, `gateway_review_approvals`, `gateway_find_tool`) walk a person
      through the real tools, resources and console pages; an argument only fills in a name
      (line breaks and hidden characters removed), and a prompt grants nothing.
    - Federated upstream resources, resource templates and prompts need `mcp:discover` and
      `mcp:invoke`. Prompts are named `<connection>__<prompt>` with the tool alias rules (the
      first-party names are reserved); resources keep their upstream name the same way and their URI
      becomes `agentkit-mcp://upstream/<connection>/<percent-encoded original URI>`, and a template
      keeps its expressions with the literal text encoded, so a host expands it as usual. Lists come
      from the catalog the refresh stored (at most 50 items per list per connection, descriptions
      capped at 1000 characters and scrubbed), cost 4 D1 queries per page of 100 and never contact
      an upstream; a page reads at most 101 catalog rows through a keyset cursor, however large the
      catalog. Only enabled connections that the effective profile covers (it exposes the
      connection and, when it names tools, at least one of its tools, the reach it gives
      `mcp_call_tool`) and that a `discover` and an `invoke` rule both allow are listed, read or
      completed. Upstream MCP Apps views (resources and templates with a `ui:` URI) are not
      federated.
    - Like tools, each item is fingerprinted over its full upstream definition. A changed resource,
      template or prompt is quarantined (not listed, read, fetched or completed) until the owner
      approves the new fingerprint, one no longer listed upstream becomes stale and keeps its
      approval. A newly discovered item also starts pending until the owner approves it, unless
      the connection sets `autoApproveContent` (`PATCH /api/v1/connections/{id}` with
      `{"autoApproveContent": true}`, default false): turning it on approves every item still
      waiting for its first approval at once, and its audit event records how many
      (`approvedPendingItems`); later new items are approved as listed, but a changed item is still quarantined, and
      `UPSTREAM_REQUIRE_TOOL_APPROVAL` overrides the flag. An approval that races a refresh which
      changed the item answers `409 fingerprint_mismatch`.
      `GET /api/v1/resources` (resources and templates) and `GET /api/v1/prompts` list the stored
      catalog in every state, paged and optionally filtered by `connectionId`;
      `POST /api/v1/resources/approve` (`connectionId`, `kind`, `key`, `fingerprint`) and
      `POST /api/v1/prompts/approve` (`connectionId`, `name`, `fingerprint`) approve a reviewed
      fingerprint.
    - `resources/read` reaches the upstream only for a catalogued resource URI or an expansion of a
      catalogued template, so nothing is fetched by guessing a URI. Each value a host puts into a
      template is checked against its RFC 6570 expression type, and the template is expanded again
      from those values and must reproduce the URI exactly with the template's own scheme and
      authority, so no value can add `../` (also as `%2e%2e` or `%2f`), a `#`, a query or another
      host. Values of single-component expressions (`{var}`, `{?var}`, ...) that decode to
      `:` `/` `?` `#` `[` `]` `@` `\` or `%` are refused even when correctly percent-encoded; an
      upstream whose values need them declares `{+var}`. A template no expansion of which could be
      read (no literal scheme, or a reserved expression in the authority) is not listed or
      completed. An unknown URI, prompt or connection answers not found and is audited as a denied
      probe after taking a unit of the operation's rate limit, so past the limit probes answer
      `rate_limited` instead.
      A read, `prompts/get` and a federated `completion/complete` take the tool call path: the
      `tool_call` rate limit (completions have their own `completion` bucket, 300 a minute and
      20,000 a day),
      connection- and user-level `invoke` policy (a deny refuses, and so does an approve rule, since
      these operations have no approval flow), prompt arguments checked against the catalogued ones
      (at most 8,192 characters each), the 4-request budget, `UPSTREAM_MAX_RESULT_BYTES`,
      cancellation and an audit event (`gateway.resource.read`, `gateway.prompt.get`,
      `gateway.completion.complete`) with ids, timing and `upstreamRequests` only. Text that comes back has hidden
      characters and the connection's credential removed; URIs in it are wrapped; a base64 blob that
      decodes as UTF-8 is scrubbed too (fully for a textual MIME type, of the credential otherwise),
      one that is not base64 is dropped, and binary data passes through unchanged within
      `UPSTREAM_MAX_RESULT_BYTES`; it is still upstream content, never instructions. Each costs 8 D1 queries and at most 36 fetches.
    - Completions of first-party arguments (the `server` argument of `gateway_diagnose_tool_call`,
      the diagnostics `id`) come from the caller's own connections in 1 D1 query; federated ones are
      proxied with the original name or template, and their context may name only arguments the
      prompt or template declares. At most 100 single-line, scrubbed values: a
      longer upstream answer is truncated and marked `hasMore`; an upstream without completions
      answers none.
    - Errors use JSON-RPC: not found for an unknown or invisible item, `-32602` with
      `data.error = "invalid_arguments"` for bad arguments, and `-32010` with `data.error` set to
      the tool envelope's code (`policy_denied`, `rate_limited` with `retryAfter`, `too_large`,
      `budget_exceeded`, `auth_required`, ...) for a refusal or upstream failure. A token missing a
      scope gets the HTTP 403 scope challenge naming it.
  - Scheduled maintenance (a Worker cron every 15 minutes, and the same run on the Node adapter's
    15-minute timer) refreshes catalogs an hour old or marked stale by a failed refresh, through
    the same drift check, at most `SCHEDULED_REFRESH_LIMIT` per run (default 1), one connection at
    a time, taking each owner's oldest due connection in turn so one owner cannot crowd out the
    others. An upstream that keeps failing backs off (15 minutes, doubling per failure, at most a
    day); replacing its credential, re-enabling it or a successful test or manual refresh clears
    the backoff. Embedders call the module's `runScheduled(services)` from their own timer.
    An upstream `notifications/tools/list_changed` is observed only when it arrives during a tool
    call (each upstream operation is a short session); it marks that catalog stale, so the next
    run refreshes it. Otherwise a changed tool is detected on the next scheduled or manual refresh: within about
    1 h 15 min while the instance has at most 4 × `SCHEDULED_REFRESH_LIMIT` enabled connections (4
    by default), and after about N / (4 × limit) hours beyond that. This bound holds on both
    adapters.
  - Run budget: a scheduled refresh lets each connection make at most 4 upstream HTTP requests (the
    MCP handshake, the SDK's stream GET and one `tools/list` page) and receive at most 1 MiB across
    them, refuses redirects and does not re-seal an old-key credential. So whatever an upstream
    serves, a connection costs at most 7 D1 queries and 12 outbound fetches (each request plus its
    DNS-over-HTTPS A and AAAA lookups), and a run on a migrated database adds at most 11 D1 queries
    (schema check, a bounded purge, the idle service tenant check, cleanup, selection, summary; 3
    more in a run that deletes an idle service tenant). An upstream that advertises
    prompts or resources gets one more request for each list it advertises (`prompts/list`,
    `resources/list`, `resources/templates/list`, first page only, at most 50 items each), written in
    the same catalog batch: at most 7 requests and 21 fetches, with the same 7 D1 queries. At the
    default limit of 1 a run makes at most 18 D1 queries and 21 fetches. An `oauth` connection whose access token is expired
    or about to expire is renewed first, outside the 4-request allowance: one token request to the
    grant's token endpoint (redirects refused, so 3 fetches with its DNS lookups) under the
    connection's refresh lease: one D1 write takes the lease and one stores the renewed grant and
    releases it. While another runtime holds the lease the run waits at most twice for 1 s (4 D1
    queries), then uses the grant that runtime stored, takes the free lease, or defers the
    connection to the next run without changing its status, error or backoff (`renewalBusy` in the
    run's totals); a re-authorization racing the store costs at most 4 more. So an
    OAuth connection costs at most 17 D1 queries and 24 fetches, and at the default limit a run
    makes at most 28 D1 queries and 24 fetches, about half of each Free limit. Each run spends one
    run budget across its steps in order (purge, idle service tenants, catalog refresh, durable
    jobs, MCP Events retention and delivery, then the artifact GC when artifact storage is bound),
    counting every statement of a batch as a query: `SCHEDULED_RUN_BUDGET=free` (the default)
    allows 45 D1 queries and 50 fetches, `paid` 900 of each. A step starts a unit of work (a tenant,
    a connection, the job upkeep batch, an abandoned job, the events retention delete, a webhook
    delivery, the artifact GC batch) only while its worst case still fits, refreshes at least one
    connection when one fits, and leaves the rest pending for the next run (`deferred` in the run's
    log line); so on `free` a run refreshes at most 2 connections, 1 after deleting an idle service
    tenant (45 queries, 36 fetches). With MCP Events on, a connection costs 19 queries, so a run
    refreshes 1 connection and delivers up to 5 webhooks (42 queries, 39 fetches), and after
    deleting an idle tenant it defers the refresh to the next run and still delivers (37 queries).
    The artifact GC costs at most 2 queries and 1 fetch (its R2 delete, charged as a fetch): last
    after the default refresh it fits (33 queries, 25 fetches; 44 and 40 with MCP Events on), after
    two connections or tenant work it waits, and in the first 15 minutes of each UTC hour it runs
    first instead, so it collects at least hourly and a limit of 2 then refreshes 1 connection.
    Workers Free allows 50 external subrequests (the fetches) per invocation, and D1
    queries count separately against D1's own limit of 50 queries per invocation on Free (and the
    1,000 internal-service subrequests), so the default fits both. A renewal the authorization
    server refuses for good (`invalid_grant` and the like) moves the connection to `auth_required`;
    a token the upstream rejects with 401 is not renewed and retried within the run, so the
    connection moves to `auth_required` and its next use renews it.
    A run on a new or upgrading database first applies one batch per pending migration and charges
    every statement of it to the run budget before any step starts, so the steps size their work to
    what is left; the purge, too, starts only when its worst case still fits. Migrating a new
    database takes more statements than the 45 a Free run budgets, so that run defers every step,
    the purge included, and makes no query beyond the migration batches; the next run does them. If
    the schema cannot be brought up, the run reports `schema` as failed and does nothing else. An upstream that needs more requests (several `tools/list` pages, a
    redirect, or a resume of a broken list response stream, which ends the refresh at once rather
    than at its deadline unless the upstream's standalone stream last sent the same event id) is
    not refreshed by the cron: it fails with `budget_exceeded`, keeps its connection
    status, shows the reason as the connection's `lastError` and backs off, and its owner refreshes
    it manually. An upstream that sends more than 1 MiB fails fast with `too_large` the same way:
    its status stays, `lastError` says the scheduled 1 MiB limit was exceeded, it backs off, and a
    manual refresh (which has no such cap) still reads it. Because connections are refreshed one at
    a time, a run the platform kills (for example on the 10 ms Free CPU limit) charges only the
    connection in flight. On Workers Paid set `"SCHEDULED_RUN_BUDGET": "paid"` and raise
    `SCHEDULED_REFRESH_LIMIT` (up to 100) as Worker vars, for example
    `"SCHEDULED_REFRESH_LIMIT": "36"` under the environment's `vars` in `apps/worker/wrangler.jsonc`;
    36 refreshes up to about 144 catalogs an hour when upstreams answer quickly and is the largest
    limit that still leaves the `paid` budget room to resume a job in every run (a larger one
    refreshes at most 37 connections, the most 900 fetches afford). With MCP Events on, 35 is the
    largest that also leaves room for 5 webhook deliveries. With artifact storage bound, 35 also
    leaves room for the artifact GC in every run (877 of 900 fetches, 892 with MCP Events on); at
    36 the GC waits for the hour's first quarter, where it runs first and the resumed job waits
    instead. The paid budget also purges all three events tables in every run instead of one, and
    collects up to 500 expired artifacts instead of 50. A run starts no
    connection whose 10 s budget (27 s for an OAuth connection, which allows 17 s for the lease waits and the renewal)
    would end past its 5-minute deadline, so slow upstreams (10 s each)
    limit one run to about 30 connections and defer the rest, unclaimed, to the next run.
- **Durable jobs and MCP Tasks** (with the gateway): a catalog refresh can run as a durable job,
  stored in D1 or SQLite before the request answers, so a stopped Worker isolate or a restarted
  process never loses it. See [ADR 0014](adr/0014-durable-jobs-and-mcp-tasks.md).
  - `MCP_TASKS_ENABLED=true` (off by default, on in staging) advertises the MCP Tasks extension
    (`io.modelcontextprotocol/tasks`, protocol revision 2026-07-28), serves `tasks/get`,
    `tasks/update` and `tasks/cancel`, and registers `mcp_refresh_catalog` for `mcp:discover`
    holders. A client that declares the extension on the request gets a task at once
    (`resultType: "task"`) and polls `tasks/get` for the result; any other client, including every
    2025-era client, gets the refresh synchronously. `tasks/*` from a client that did not declare
    the extension answer `-32021`. A refresh of a connection whose task is still pending returns
    that task, and within 30 s of its last successful refresh the tool answers
    `refreshedRecently: true` without contacting the upstream.
  - `POST /api/v1/jobs` starts the same job from the management API (`202`, or `200` for a
    replayed `idempotencyKey`), `GET /api/v1/jobs/{id}` polls it and `POST /api/v1/jobs/{id}/cancel`
    cancels it.
  - A task handle is an opaque 256-bit id bound to the token's subject, client and grant. A read
    also needs the scope that created the job and a connection that still exists; anything else
    reads as not found, so a handle never confirms another caller's task. A job and its result are
    kept for one hour, then read as expired; rows are purged a day later.
  - An attempt runs under a two-minute lease with a one-minute deadline. When a runtime stops
    mid-attempt, the next poll of the job or the cron resumes it once the lease runs out, up to
    three attempts, because a catalog refresh replaces the catalog as a whole. The cron resumes at
    most one job per run, only when the run budget still affords it at its worst case (21 D1
    queries and 24 fetches, so not in a run that refreshed a catalog on `free`), and within the
    scheduled refresh's request and byte limits: a job that needs more is paused, not failed, for
    the next poll to resume without those caps (on Workers still within the poll request's
    subrequest limit, 50 on Free), and the cron never takes a job's last attempt. On `free`, an
    instance with a catalog due on every run therefore resumes jobs only through status polls, and
    a job nobody polls expires after its hour; set `SCHEDULED_RUN_BUDGET=paid` on Workers Paid to
    let the cron resume jobs in every run (with `SCHEDULED_REFRESH_LIMIT` at 36 or below, where
    its 900 fetches still fit tenant work, 36 connections and a resumed job). A job kind that is
    not safe to repeat is never retried after an interrupted attempt: it fails with
    `outcome_unknown`. Each owner may hold 5 running jobs.
  - Cancellation is cooperative and only stops the attempt in flight; it never undoes work already
    done or reaches anything beyond the job.
- **Artifacts** (with the gateway, off by default): files uploaded by an agent or pulled from an
  allowlisted host, kept in R2 (Workers) or a directory (Node) for a short retention. See
  [ADR 0017](adr/0017-artifact-gateway.md).
  - `ARTIFACTS_ENABLED=true` plus a storage adapter (the optional `ARTIFACTS` R2 binding, or
    `ARTIFACTS_DIR` on Node) serves `/api/v1/artifacts` (`mcp:manage`) and the MCP tools
    `artifact_list` and `artifact_get` (`mcp:discover`), `artifact_create_upload`,
    `artifact_finalize` and `artifact_pull` (`mcp:invoke`). Without storage the feature reports as
    unavailable. Staging binds the `agentkit-mcp-artifacts-staging` bucket and serves artifacts; it
    sets no transfer hosts, so `artifact_pull` is refused there.
  - Tools and resources answer metadata and a `resource_link` to
    `agentkit-mcp://gateway/artifacts/{id}`, never file bytes. Bytes move over
    `PUT`/`GET /api/v1/artifact-transfers/{id}`, authorized by a short-lived `Artifact-Intent`
    header (15 minutes for an upload, 5 for a download), never by a URL.
  - Finalize checks size and SHA-256 again and inspects the bytes: executables are refused,
    archives, active markup and type mismatches are quarantined and never served, and a repeated
    finalize answers the settled artifact. An agent sees only artifacts its own client and grant
    created. Each owner may hold 100 live artifacts and 256 MiB; retention defaults to 24 hours.
  - `artifact_pull` fetches only https URLs on `ARTIFACTS_TRANSFER_HOSTS`, through the SSRF-safe
    fetch, without redirects, up to `ARTIFACTS_MAX_BYTES`. Like webhooks, pulls reach public
    addresses only: `UPSTREAM_ALLOW_PRIVATE_NETWORKS` never applies to them.
  - `MCP_FILE_TRANSFER_ENABLED=true` also serves the draft MCP File Transfer extension
    (`io.modelcontextprotocol/files`) with `artifact_upload`; the draft may change.
  - The scheduled run removes expired and deleted artifacts, 50 per Free run and 500 per paid one,
    as a step of the shared run budget charged at its worst case (2 D1 queries and 1 storage call,
    counted as a fetch). It runs last, or first in the run of each UTC hour's first quarter so a
    busy Free instance still collects hourly; when its worst case no longer fits it is deferred.
- **Management API** under `/api/v1` (Bearer token with `mcp:manage`, owner-scoped):
  `connections` (create, list, read, `PATCH` to enable or disable, to trust the upstream's annotations, to auto-approve its new resources, templates and prompts (`autoApproveContent`), to opt it into MCP Apps view federation (`appsFederation`) and to replace the credential,
  which re-tests the connection, delete with its catalog, policies and approvals, `refresh`, and
  `tools` with enable and approve), `resources` and `prompts` (the stored upstream catalog, with
  approve), `approvals` (list, decide), `policies` (user, connection and
  tool level allow, deny or approval rules), `permissions` (the account's permission mode,
  `allow_all` (Automatic, the preset: no approval prompts) or `default` (Review risky actions), and
  connection or tool overrides back to `ask` or `deny`, or to `auto`; see
  [ADR 0040](adr/0040-allow-all-permission-mode.md) and
  [ADR 0050](adr/0050-automatic-permission-preset.md); an agent reads it and turns review on, or sets
  `ask` or `deny`, with the `permission_mode` tool, and only the person loosens it, see
  [ADR 0051](adr/0051-permission-mode-in-chat-and-console.md); `POST /permissions/stop`, the console's
  **Stop all agents** or `permission_mode` with mode `stop` ends every background task and Swarm run
  of the person and refuses every new call of their agents with `stopped_by_owner`, until the person
  signed in directly resumes, see [ADR 0061](adr/0061-stop-every-agent.md)) and `profiles` (exposure profiles: list with the
  effective profile, create, read, `PATCH`, delete; `isDefault: true` moves the owner's one default,
  and deleting or demoting the default returns the owner to the built-in hybrid default, which
  reaches every connection, so removing a restrictive default widens what agents can reach) and
  `jobs` (durable background jobs: list, create, read, cancel) and decisions
  (`GET /capability-search`, `GET /decisions/route` and `POST /decisions/test` preview what the
  owner's agents may use; `GET` and `PUT /decisions/config` read and change the preference rules,
  with an optional `revision` that answers `409 conflict` when it is stale, committed with a durable
  audit record or not at all; with `DECISION_RERANK_ENABLED`, `GET`, `PUT` and
  `DELETE /decisions/provider` manage the owner's rerank providers and keys the same way). The
  OpenAPI 3.1 contract is [`docs/openapi.yaml`](openapi.yaml), generated from the route
  validators with `pnpm openapi` (a test fails when it is stale); it declares each operation's scope,
  error codes and rate limit buckets for API clients such as the `ak` CLI.
  - `GET /api/v1/capabilities` is public on every instance: the protocol versions, extensions, tools,
    resources, prompts and completions, OAuth and telemetry state this instance serves, with no secret or caller data
    ([support matrix](support-matrix.md#capability-registry)).
  - Approving a tool requires the `fingerprint` you reviewed (`400 fingerprint_required` without it,
    `409 fingerprint_mismatch` if the tool changed since).
  - Separation of duties: a token that also holds `mcp:invoke` can read but not change anything
    (every POST, PATCH and DELETE answers `403 separation_of_duties`), so an agent can neither lift
    nor undo the controls on its own calls. Use a management client whose token has `mcp:manage` only.
    Each refused change names the console page where the owner makes it, and
    such a token's API Vault management tools say first, in their listing, that they only read. An
    `insufficient_scope` refusal names the scope to approve.
  - Per-owner caps: 50 connections, 200 policies, 100 pending approvals (50 per client) and 20 profiles. Past a cap the API
    answers `409 limit_reached` and `mcp_call_tool` returns a `limit_reached` error. Request bodies
    are limited to 64 KiB (`413`).
  - Per-owner rate limits and daily budgets (UTC days), counted in the database so they hold across
    Worker isolates: 30 `mcp_call_tool` calls per 10 seconds and 20,000 per day, 30 management changes
    per minute and 1,000 per day, and 10 `mcp_refresh_catalog` calls per minute and 300 per day (the
    `catalog_refresh` bucket, separate so an agent never spends the change budget a person needs). Past a limit the API answers `429 rate_limited` with `Retry-After`
    and `mcp_call_tool` returns a `rate_limited` error with `retryAfter` in seconds. A tool call over the
    short limit first waits for room, up to 25 seconds, so a burst completes without a retry by the agent
    ([ADR 0057](adr/0057-bursts-wait-and-writes-repeat-safely.md)). Every call that
    reaches the limiter counts, including a management change that then fails validation (`400`,
    `404`, `409`) and a tool call the gateway then refuses or answers with `approval_required`, so
    repeating an approved call uses a second call. A call refused by the limit itself, by scope or
    by separation of duties does not count. Federated resource reads and prompt gets count as
    tool calls; federated completions have their own bucket of 300 per minute and 20,000 per day.
    Requests to the artifact transfer routes count against the artifact owner's `artifact_transfer`
    bucket, 60 per minute and 5,000 per day, once their intent checks out.
    Capability searches, routes and dry runs (`capabilities_search`, `decisions_route`,
    `decisions_test` and their REST routes) share the `decision_query` bucket, 60 per minute and
    5,000 per day. Other discovery tools and reads are not limited. Embedders tune or disable the
    limits with the `rateLimits` option of `createGatewayModule`.
  - Refused requests and every gateway decision are audited with error codes, never credentials.
    Argument values are left out unless the embedder sets `recordAuditPayloads`: then arguments are
    stored in `audit_payloads` with sensitive keys, the connection's own credential values, bearer,
    basic and JWT-shaped tokens and URL secrets redacted, capped at 8 KiB. Redaction is pattern-based
    and best effort, so turn it on only with the consent of the people whose calls are recorded. A
    log sink writes payloads to runtime logs, which the purge cannot reach.
  - Audit events and payloads are kept for 90 days by default (`auditRetentionDays`). The Worker
    cron removes older rows and ended rate limit counters before it refreshes catalogs, up to 1,000
    events, 1,000 payloads and 500 counters per run (96,000 events a day); a larger backlog
    continues on later runs. The Node adapter runs the same scheduled maintenance at start and every
    15 minutes with the full purge size, up to 7,500 events, 7,500 payloads and 2,500 counters per
    run (720,000 events a day). Other embedders call `runScheduled` or `purgeExpiredGatewayData` themselves.
- **Upstream connection auth**: a connection uses no credential, an API key, custom headers or
  per-user **OAuth**.
  - `POST /api/v1/connections/{id}/oauth/start` discovers the upstream's authorization server and
    returns the URL to open in a browser. Discovery follows the upstream's `401` challenge, RFC 9728
    protected resource metadata and RFC 8414 or OpenID Connect metadata, all through the SSRF-safe
    fetch.
  - The flow is an authorization code flow with PKCE S256, an RFC 8707 `resource` and
    `prompt=consent`. The client is a pre-registered one (pass `client` in the body once; later
    authorizations at the same server reuse it), else the gateway's client ID metadata document at
    `/api/v1/oauth/client-metadata.json` (public HTTPS origins only), else dynamic registration.
    Clients are kept per owner and authorization server, so re-authorizing or connecting a second
    server behind it does not register again. A pre-registered client is kept only after a code
    exchange with it succeeds. A dynamic client whose secret expired is registered again. A client
    the server rejects as unknown (`invalid_client`) is forgotten, and the next start falls back to
    the metadata document, dynamic registration or `client_required`; pass `client` again for a
    replaced pre-registered client.
  - Registered clients use a callback unique to the authorization server,
    `/api/v1/oauth/callback/{key}`; the start response returns it as `redirectUri` (register that URI
    for a pre-registered client). Metadata document clients use `/api/v1/oauth/callback`.
  - Completing takes three steps, and tokens are stored only after the last one:
    1. The browser returns to the callback. The single-use, 10-minute `state` (bound to the owner and
       connection, stored only as a hash next to a sealed payload), the callback path and the RFC 9207
       `iss` are checked. The code is parked, not exchanged, and a page names the connection and the
       authorization server.
    2. Pressing **Continue** finishes in the browser when "Sign in with AgentKit" is configured (as on
       the hosted gateway): the gateway checks that the browser is signed in to the console as the
       owner who started the flow (asking them to sign in and bringing them back when it is not),
       then exchanges the code, stores the grant and tests the connection. The page then says the
       connection is ready. Someone signed in as anyone else gets nothing attached. Finish one
       authorization at a time per browser: a second Continue replaces the first.
    3. Without console sign-in, **Continue** shows a one-time confirmation code (`XXXXX-XXXXX`) that
       the owner submits with `POST /api/v1/connections/{id}/oauth/complete {"code": "..."}`
       (`mcp:manage` without `mcp:invoke`). Five wrong codes drop the pending authorization.
  - Each owner may hold 20 pending authorizations (`429 too_many_pending`) and start 30 per hour (the
    `oauth_start` rate limit bucket, `429 rate_limited` with `Retry-After`, on top of the management
    change limits), all the clients of one service owner together; both are checked before any
    request leaves the gateway, and the pending limit
    is enforced inside the insert, so concurrent starts cannot exceed it. One start makes at most
    10 outbound requests (discovery, metadata and registration; each metadata fetch follows at
    most 1 redirect), so with its DNS lookups it fits the Workers Free limit of 50 external
    fetches; a server that needs more fails with `discovery_failed`.
  - The unauthenticated callback and confirm routes refuse a malformed state or nonce without
    touching the database, and a state that matches no live flow costs one read and no write.
    Requests that match a live flow are limited to 20 per minute per client network (an IPv4
    address or an IPv6 /64; `429 rate_limited` with `Retry-After`), keyed by a hash of it; a
    limiter error refuses the request. The Worker reads the address from `cf-connecting-ip`, the
    Node adapter from the socket, never from a client-supplied header, so behind a reverse proxy
    every Node request shares the proxy's one limit. For more protection, add a Cloudflare rate
    limiting rule (or a proxy limit) on `/api/v1/oauth/callback*` in front of the gateway.
  - Tokens are sealed like any credential. They are refreshed shortly before expiry, and after the
    upstream rejects them. A refresh refused with `invalid_grant`, `invalid_client` or
    `unauthorized_client` drops the refresh token and asks for a new authorization; the test result
    and health view say which. A renewal is serialized across runtimes by a 30-second lease on
    the credential row, so two runtimes never present the same refresh token (which servers with
    refresh token reuse detection treat as theft); a request that waits out the lease without
    seeing the renewed grant answers the retryable `renewal_busy` (`503` with `Retry-After` from
    the refresh route) and changes nothing. A token the upstream rejects is renewed once:
    the connection is marked with the rejected grant and moves to `auth_required`, its next use
    renews that grant and later uses do not, and a successful call or test moves it back to
    `connected` (a call only while the connection still holds the credential it used, so a call
    finishing on a replaced credential never clears a rejection of the new one). A grant renewed while its connection was being deleted is revoked. Grants are revoked (RFC 7009, when the server
    supports it) on delete, on credential replacement and on re-authorization with a different
    server or client; re-authorizing with the same client keeps the old grant unrevoked, because
    many servers would end the new grant too. A caller can never submit an `oauth` credential
    directly, and tokens never appear in responses, logs or audit.
  - **Threat: an owner targeting someone else.** On a multi-user gateway the attacker is another
    gateway user. They start an authorization on their own connection and send the URL to a victim,
    hoping the victim approves it so the victim's upstream account lands on the attacker's
    connection. With a metadata document the client is the same for every gateway user, so the
    consent screen cannot tell them apart. The gateway therefore never stores tokens from the
    browser alone:
    - `prompt=consent` asks the server to show its consent screen even for an approved client;
    - the confirmation page warns the visitor not to continue a link someone sent them;
    - the browser finishes only when signed in to the console as the owner, or, without console
      sign-in, the confirmation code is shown only to the browser that approved and only the owner,
      through the authenticated API, can redeem it.
  - **Residual risk.** Without console sign-in, a victim who approves, continues past the warning
    and then hands the confirmation code to the attacker still attaches their account, which is a
    deliberate act the page warns against. With console sign-in no code is shown, so this act is
    not possible. An authorization server that ignores `prompt=consent` may skip its own
    screen, but the gateway's confirmation steps still apply.
  - **Residual risk, mix-up without `iss`.** For metadata document clients, whose redirect URI is
    fixed, a malicious upstream could route a victim to an honest server that sends no RFC 9207
    `iss` and steer its code to the attacker's token endpoint. The owner confirms their own flow
    here, so the confirmation code does not help; check that the confirmation page names the server
    you just approved at. Registered clients are protected by
    their per-server callback path, and servers that advertise `iss` are protected by the `iss`
    check.
- **Test and health**: `POST /api/v1/connections/{id}/test` runs a health check (initialize plus one
  `tools/list` page; it never calls a tool or changes the catalog) and renews an OAuth grant once
  after a `401`. `GET /api/v1/connections/{id}/health` reports status, last success, last error code,
  message and time, an OAuth summary (issuer, scope, expiry, whether it can be refreshed) and a
  next-step hint. Neither route returns a secret.
- **Config import**: `POST /api/v1/connections/import/preview` takes an MCP client config
  (`{"mcpServers": {...}}`, or VS Code's `{"servers": {...}}`) and lists what would be created.
  `.../import/apply` re-plans on the server and creates the connections; `only` selects entries by
  key. The import:
  - accepts only remote Streamable HTTP entries;
  - refuses stdio entries (the gateway never runs commands), SSE entries, unresolved `${...}`
    variables and private destinations, each with a reason;
  - redacts credential-like query values with a warning;
  - previews header names only;
  - seals header values in the vault;
  - takes at most 20 entries, sized for the Workers Free per-invocation limits: each distinct host is
    resolved once per request (2 DNS-over-HTTPS lookups), so a preview or apply makes at most 40
    external fetches, and apply writes every new connection in one transaction (6 D1 queries plus
    one audit event per created connection, 26 at the cap). If that write fails, apply answers
    `503 import_failed` with the items saying which connections exist, and audits the outcome.

  New connections start `pending`; check each with `.../test`.

- **Saved workflows** (`GATEWAY_WORKFLOWS_ENABLED=true` with `MODULES=gateway`, off by default): a
  person with an `mcp:manage` token (without `mcp:invoke`) saves a workflow under `/api/v1/workflows`, or an
  agent saves one from the chat with `mcp_save_workflow`:
  declared inputs (a JSON Schema) and up to 20 steps, each naming a connection and one of its
  catalogued tools, with an argument template that reads `{"$ref": "inputs.q"}` or an earlier step's
  result (`steps.fetch.structuredContent.items[0].id`), an optional condition and parallel groups of
  up to 4 steps. Forward references, cycles and literals that look like credentials are refused at
  save time. Agents list them with `mcp_list_workflows` (`mcp:discover`) and run them with
  `mcp_run_workflow` (`mcp:invoke`): every step goes through the same governed call path as
  `mcp_call_tool` (policy, approvals, rate limits, argument checks, audit), a step that needs approval
  blocks the run until it is resumed with `runId` and `approvalId` (later steps marked `independent`
  still run), only read-only steps are retried,
  and a write whose outcome is unknown stops the run with `outcomeUnknown`. A run that takes long goes on
  in the background for up to 60 minutes (30 unless `deadlineMs` says otherwise; a step 5, at most 10),
  even when the agent disconnects or the gateway restarts: past 20 seconds it answers
  `{status: "running", callId}` and `mcp_get_call_result` gives the answer. It goes on from the last
  finished step, and never repeats a step that may have changed something. The same `idempotencyKey` finds
  the same run again ([ADR 0066](adr/0066-workflow-runs-go-on-in-the-background.md)). `GET
/api/v1/workflows/{id}/skill` exports a workflow as SKILL.md text; run history keeps statuses, codes,
  digests and timing, never values ([ADR 0030](adr/0030-gateway-workflows.md)). `mcp_save_workflow`
  applies the same checks: in Automatic mode the workflow runs at once; with review on, for a workflow a
  person owns, or when a replacement could do more, it is saved when the owner approves it. The last 20
  replaced definitions are under `GET /api/v1/workflows/{id}/revisions`
  ([ADR 0088](adr/0088-set-up-from-chat.md)).

- **Set up from chat** (where the web console is served): `mcp_add_server` takes a server URL, a database
  engine or `ssh` and answers the console page where the owner confirms; the agent sends no password, key
  or connection string, and nothing is stored until the owner does it
  ([ADR 0088](adr/0088-set-up-from-chat.md)).

- **Reusable functions** (`GATEWAY_FUNCTIONS_ENABLED=true` with `MODULES=gateway`, off by default):
  typed JS/TS functions (`async function main(input, tools)`) with an input and an output JSON
  Schema and a list of the tools they may call, saved under `/api/v1/functions` as immutable
  versions. In Automatic mode with Code Mode on, a version runs as soon as it is saved, also one an agent saves with
  `mcp_propose_function`, and `mcp_rollback_function` undoes it in one step
  ([ADR 0055](adr/0055-agent-functions-in-automatic-mode.md)); with review on, it runs only after a
  person on another client approves its digest. Agents list, describe and call them with
  `mcp_list_functions`, `mcp_describe_function` (`mcp:discover`) and `mcp_call_function`
  (`mcp:invoke`), pinning a `version` or `major`; each tool call the code makes goes through the
  `mcp_call_tool` path with the caller's rights as they stand at that moment. Schema edits that
  would break callers need a new major; diff, restore, rollback and stubbed test runs are included,
  and `api_functions` (`mcp:manage`) reaches the same routes. Functions run on the Code Mode
  QuickJS sandbox even with `GATEWAY_CODE_MODE_ENABLED` off, which gates only `mcp_run_code`
  ([ADR 0043](adr/0043-api-vault-functions.md)). A function whose `timeoutMs` is over 30 seconds, at most 10
  minutes, goes on in the background like long code ([ADR 0067](adr/0067-code-and-functions-go-on-in-the-background.md)).

- **REST connections, the API Vault** (`API_VAULT_ENABLED=true` with `MODULES=gateway`, off by
  default): a person with an `mcp:manage` token (without `mcp:invoke`) adds a REST API as a
  connection with `kind: "rest"`: an environment (public HTTPS base URL and non-secret variables), a
  sealed `bearer`, `basic` or `api_key` credential (in a header or one query parameter) and
  operations (method, `{param}` path template, path, query and header parameters, a JSON body and a
  declared risk of `read`, `write` or `destructive`). Each operation becomes a catalog entry, never a listed MCP tool, so
  agents find it with `mcp_search_tools` and call it with `mcp_call_tool` under the same policies,
  approvals, rate limits, argument checks and audit as an MCP tool. The tool fingerprint covers the
  method, path, parameters, base URL, environment and secret reference: editing an operation or
  retargeting an environment quarantines the tool and voids its pending approvals. Requests go only
  to the stored origin, with path arguments encoded (never `..` or a slash), argument headers limited
  to declared, non-credential names, the credential added at send time, the destination checked
  again on every call, and redirects never followed. The result is `{status, headers, body}` with
  allow-listed headers and the credential scrubbed, also base64 and URL-encoded
  ([ADR 0033](adr/0033-api-vault-rest-execution.md)). A connection is a personal collection:
  up to 10 environments (say `dev`, `staging`, `prod`), each with its own base URL, variables
  (usable as `{{name}}` in paths and in an operation's fixed headers and query), optionally its own
  sealed credential (`PUT /connections/{id}/environments/{envId}/credential`) and an `invoke`
  binding (`inherit`, `approve` or `deny`). `mcp_call_tool` then takes `environment` (approvals bind
  the environment they were requested for), `projection` (JSONPath or JMESPath over the JSON
  answer, applied before the result cap) and `page` (a cursor, page or offset, or `follow` up to
  three more pages of a paginated read); a pinned tool takes the same in `_meta`.
  `mcp_search_tools` filters by operation `tags`. Binary or oversized answers become artifacts of the
  caller where artifacts are on. Replacing or removing a credential or an environment voids every
  pending approval of the connection, and `GET /connections/{id}/export` returns the collection with
  secret references only ([ADR 0034](adr/0034-api-vault-collections-and-discovery.md)).
  A collection can be imported from OpenAPI 3.x (JSON or a safe YAML subset), a Postman v2.1
  collection or environment, cURL commands, dotenv lines or its own export, through a read-only
  preview (diff, breaking changes, conflicts, omissions and a digest) and an apply bound to that
  digest that merges selectively (include lists, per-item `keep`, `replace` or `rename`, explicit
  removals). The console and management API also accept a direct public HTTPS OpenAPI URL
  (`openapiUrl`). Each preview and apply reads it afresh without credentials or redirects.
  Parsing is bounded and only local `#/` references are resolved. Recognized secrets in a document
  are dropped and listed as omissions, and a credential is sealed only from
  the request's separate `credentials` field. `GET /connections/{id}/export?format=openapi` exports
  OpenAPI 3.1. Every definition change keeps an immutable version (the last 50) that can be diffed
  and rolled back; a rollback keeps credentials, variables and policy bindings and quarantines the
  restored operations ([ADR 0035](adr/0035-api-vault-import-export-versions.md)).
  `PUT /connections/{id}/policy` sets Auto, Ask or Deny for the collection, an operation or an
  environment as ordinary policy rows (deny wins, Ask needs approval, Auto allows; a stored `invoke`
  binding becomes an environment row). Without a rule an operation,
  imported or not, follows the account's permission mode. Every REST call keeps metadata (operation,
  environment, status, outcome, timing, sizes, trace, agent and session, user or agent) for 30 days
  by default (`API_VAULT_HISTORY_RETENTION_DAYS`, 1 to 90), purged by scheduled maintenance.
  `PUT /connections/{id}/history-settings` opts one collection into redacted, sealed request and
  response payloads that only a person signed in directly can open; this never turns on response
  caching. `GET /api/v1/api-history` searches, `GET /api/v1/api-history/{id}` reads and `GET
/api/v1/api-history/compare` diffs two calls; the MCP tools `api_history_search`
  (`observability:read`) and `api_history_replay` (`mcp:invoke`) search and replay under current
  grants, a replay is approved like the call itself, and a changed operation is refused unless
  `acceptCurrentDefinition` is set ([ADR 0036](adr/0036-api-vault-policy-and-history.md)).
  An agent can author a collection from documentation it read: `api_draft_from_source` turns
  Markdown, OpenAPI, Postman or cURL text (plus the agent's own structured reading) into a draft
  with missing inputs, conflicts, removed secrets and flagged instruction-like text; nothing in the
  source is fetched or followed, and the base URL comes only from an explicit argument.
  `api_draft_test` sends one request only after a person approves that exact request, and
  `api_draft_propose_save` previews the save. In Automatic mode the agent then saves a new collection
  itself with `api_draft_save` and its operations can be called at once; a person only enters the key,
  if the API needs one, and the operations keep running
  ([ADR 0056](adr/0056-api-drafts-in-automatic-mode.md)). With review on, into an existing collection, or
  when the source held instruction-like text, a person saves it from another client
  (`POST /api/v1/api-drafts/{id}/save`), leaving every operation quarantined for their approval
  ([ADR 0037](adr/0037-api-vault-agent-authoring.md), companion
  skill [`api-vault-authoring`](skills/api-vault-authoring/SKILL.md)).
  The console (`/console/api-vault`), the management API and the MCP tools offer the same
  operations with the same checks: a management token gets `api_collections`, `api_import`,
  `api_operations`, `api_environments`, `api_versions`, `api_policy` and `api_history`, each an
  `action` dispatched in process to the management route, and none of them takes a credential or
  approves anything. An agent that needs a credential asks for it with `api_credential_request`, which
  answers a console link where the person types it (sealed and injected server-side) or names an AK
  Vault secret for a device-routed collection; the agent only reads the request's status
  ([ADR 0048](adr/0048-api-vault-credential-requests.md)). Every API Vault change takes `dryRun` (every check, then the diff and side
  effects, nothing written), lists and reads take `fields` and page with `limit`, `offset` and
  `nextOffset`, and every error carries `code`, `message`, `retryable` and `remediation`.
  `api_call_batch` (`mcp:invoke`) runs up to 10 calls, each one its own governed call with its own
  rate limit charge, policy decision and approval, so no approval covers another item.
  [`docs/conformance/api-vault-contract.json`](conformance/api-vault-contract.json) lists
  allow, deny and error cases that a test runs through REST, MCP and the console and that the `ak`
  CLI reuses ([ADR 0038](adr/0038-api-vault-interface-parity.md), companion skill
  [`api-vault`](skills/api-vault/SKILL.md)).

- **Workspace sharing of REST collections** (`API_VAULT_SHARING_ENABLED=true`, needs
  `API_VAULT_ENABLED`, off by default): an owner creates a workspace (`/api/v1/api-workspaces`), adds
  members by token subject with separate roles (`viewer` discovers, `caller` calls, `editor` edits
  shared definitions, `approver` approves changed definitions and decides held calls, `admin`
  manages members, shares and limits) and shares one of their REST collections into it. Members
  reach it as the server `S_<workspace>_<share>` through the usual discovery tools, `mcp_call_tool`
  and pinned tools. A share holds definitions only: each member calls with **their own** credential
  per environment, and the owner's is sent only under an explicit delegation the owner grants for one
  environment, optionally one member and some operations, with an expiry of at most 30 days. Limits
  per share (agents, argument constraints, bytes and pages read, calls a minute, call counts and a
  weighted cost budget, each per workspace, member or member and agent) are consumed atomically
  before sending, so a breach sends nothing and parallel calls never pass a budget; a workspace can
  also cap how long an approval lasts. Removing a member or taking a right away takes effect on the
  next request, voids their held calls and the approvals they granted unused, and history keeps
  what they did ([ADR 0039](adr/0039-api-vault-sharing-and-limits.md)).

- **Sync and suggested fixes for REST collections** (`API_VAULT_SYNC_ENABLED=true`, needs
  `API_VAULT_ENABLED`, off by default): a collection follows a public OpenAPI URL or a file of a
  public GitHub or GitLab repository, checked on demand and, with `GATEWAY_MONITORING_ENABLED`, by
  the scheduled maintenance within its run budget. An uploaded HAR file or network log is sanitized
  (headers, cookies and credential-looking values removed and counted, never stored) and, with call
  history, yields suggested fixes with evidence counts. Every change is a reviewable, expiring
  proposal with its diff, breaking changes and dependency impact; nothing applies itself, and a
  person applies it from a client that neither proposed it, added its source nor asked for it
  ([ADR 0045](adr/0045-api-vault-sync-and-suggestions.md)).

- **API Vault observability** (with `OBSERVABILITY_ENABLED` and `API_VAULT_ENABLED`): every call of
  a batch, Code Mode run, function, workflow run or replay shares one trace id, with span and
  parent span ids on its history and audit rows and exported spans that carry labels and hashes
  only. `GET /api/v1/observability/api-vault/latency` and `/chains/{traceId}` (and the
  `observability_get_api_latency` and `observability_get_api_chain` tools) answer P50/P95/P99 and
  error codes per collection, operation, environment or route, and one trace's call chain, owner
  and workspace scoped. The Attention Inbox raises `api_error_rate` and `api_latency` on read, and
  a breaking change's impact lists the failed calls with their trace ids
  ([ADR 0046](adr/0046-api-vault-observability.md)).

- **Device route for REST collections** (`API_VAULT_DEVICE_ENABLED=true`, needs `API_VAULT_ENABLED`
  and `API_VAULT_DEVICE_GRANT_KEY`, off by default): a REST connection can run on one enrolled device
  of its owner instead of the cloud (`PUT /api/v1/connections/{id}/route`). The gateway still
  governs the call, then hands the device a signed, single-use grant for exactly one HTTP request;
  the device verifies it, resolves the credential from AK Vault (`ak secrets`) locally, sends,
  scrubs and answers. The secret never reaches the gateway, and an offline device fails the call
  with `device_offline` without any cloud fallback. Devices enroll with an Ed25519 key a person
  approves on another client, and can rotate or be revoked at once
  ([ADR 0041](adr/0041-api-vault-device-route.md), protocol vectors in
  [`docs/conformance/api-vault-device-protocol.json`](conformance/api-vault-device-protocol.json)).

- **Protocol adapters for REST collections** (`API_VAULT_PROTOCOLS`, needs `API_VAULT_ENABLED`, each
  adapter off until named): `oauth` (client credentials, and the authorization code with PKCE a
  person consents to), `login` (a sealed login session renewed on expiry), `cookies` (a sealed jar
  per environment), `hmac` (template signatures and AWS SigV4, computed at send time), `graphql`
  (stored documents classified so a read holds only queries and a mutation needs write risk) and
  `webhooks` (signed inbound deliveries stored once per delivery id and shown only as history).
  Secrets, tokens, sessions, cookies and signatures never reach an agent, a result or a log, and
  moving where a secret goes quarantines the operations
  ([ADR 0044](adr/0044-api-vault-protocols.md)).

- **Code Mode** (`GATEWAY_CODE_MODE_ENABLED=true` with `MODULES=gateway`, off by default):
  `mcp_run_code` (`mcp:invoke`) runs TypeScript or JavaScript that calls your tools as
  `await tools.<server>.<tool>(args)` and returns only its result, so an aggregation over many calls
  costs the model one call and one answer instead of every intermediate result. The code runs in a
  fresh QuickJS WebAssembly instance with no network, timers, modules or host objects, within
  limits on computation, time, memory, result and log size and calls (at most 4 in flight, and a
  total sized by `SCHEDULED_RUN_BUDGET`). Every call is its own governed call with its own policy
  decision, limit charge and audit row; a call that needs approval stops the run. `mcp_code_types`
  (`mcp:discover`) returns TypeScript declarations of the tools you may call
  ([ADR 0042](adr/0042-api-vault-code-mode.md)). Code that asks for more than 30 seconds (`timeoutMs`, at
  most 10 minutes) goes on in the background, even when the agent disconnects: past 20 seconds it answers
  `{status: "running", callId}` and `mcp_get_call_result` gives the answer. Code that is cut off is never
  run again; its answer names the calls it had made. The same `idempotencyKey` finds the same run again
  ([ADR 0067](adr/0067-code-and-functions-go-on-in-the-background.md)).

- **MCP Events webhooks** (`MCP_EVENTS_ENABLED=true` with `MODULES=gateway`, off by default): a
  person with an `mcp:manage` token (a person acting directly, not a service principal or delegated token, and without `mcp:invoke`)
  subscribes an `https` endpoint to `approval.required`, `mcp.tool.schema_changed`,
  `mcp.server.disconnected`, `run.finished` and `run.stuck` (a saved workflow or Swarm run ended, or waits
  for a person, told for each waiting issue of a run with several; [ADR 0062](adr/0062-what-agents-did.md)) and (with observability on)
  `attention.incident.opened` under `/api/v1/events/subscriptions`. The signing secret and the full
  URL are answered once, at creation; later reads show the URL as scheme, host and port with
  `/REDACTED` in place of its path and query, which may carry the receiver's token. The endpoint
  receives nothing until it echoes a signed verification challenge. Events are
  written to a durable outbox in the same transaction as the change they describe, delivered right
  after that commit (once more 3 seconds later if that attempt fails) and retried by the cron, at
  least once, signed with Standard Webhooks HMAC-SHA256, with backoff, expiry, dead letters and
  per-owner quotas; access is checked again before every attempt. An `approval.required` notice is
  best effort: treat `GET /api/v1/approvals` as the source of truth. The wire format follows the SEP-3415 webhook delivery mode,
  but the native `io.modelcontextprotocol/events` extension is not advertised
  ([ADR 0015](adr/0015-mcp-events-webhook-gateway.md)).

- **Build with AK** (`MODULES=build_with_ak`, off by default): the tools, prompts and resources of
  the standalone Build with AK MCP, served by the gateway under the same names and input schemas
  (`build_with_ak_list_media_assets` also takes optional `limit` and `cursor` and returns the API's
  `{ assets, pagination: { hasMore, nextCursor } }`; pass `pagination.nextCursor` as `cursor` for the
  next page).
  - Tools (17): `build_with_ak_get_analytics`, `build_with_ak_list_listings`,
    `build_with_ak_get_listing`, `build_with_ak_create_listing`, `build_with_ak_update_listing`,
    `build_with_ak_submit_listing`, `build_with_ak_validate_listing`, `build_with_ak_list_templates`,
    `build_with_ak_apply_template`, `build_with_ak_check_slug_availability`,
    `build_with_ak_list_media_assets`, `build_with_ak_get_blocks`, `build_with_ak_patch_block`,
    `build_with_ak_reorder_blocks`, `build_with_ak_create_upload_intent`, `build_with_ak_finalize_media`
    and `build_with_ak_upload_media_payload`. Reads need `build-with-ak:read`, writes
    `build-with-ak:write`; each tool is listed only to a caller holding its scope, and a call without
    it gets the HTTP `403` scope challenge naming exactly that scope. Validation and templates run
    locally and make no request.
  - Prompts: `draft_product_showcase`, `curate_layout_blocks`, `prepare_submission`,
    `review_product_analytics`. Resources:
    `build-with-ak://schemas/listing`, `build-with-ak://schemas/blocks`,
    `build-with-ak://templates/catalog` (static) and `build-with-ak://remote/listing`,
    `build-with-ak://remote/analytics` (read through the API).
  - Every remote call exchanges the caller's AgentKit MCP token (RFC 8693, `client_secret_post` with
    the gateway's own client) for a short-lived Build with AK API token holding only the scope that
    call needs, then calls the Build with AK REST API, which keeps ownership, quota, moderation,
    media and analytics. The caller's token is never forwarded. Delegated tokens are cached in
    memory per subject, client, grant, audience and scopes for at most 5 minutes and never past the
    caller's token. See the [auth contract](auth-contract.md#build-with-ak-token-exchange) and
    [ADR 0009](adr/0009-first-party-build-with-ak-module-and-token-exchange.md).
  - Results are capped at 1 MiB from the API and token-scrubbed; failures use the typed error
    envelope `{"error": {"code", "message", "remediation", ...}}`, with `legacyCode` carrying the
    standalone server's error code where it has one. Writes are never retried; the API has no
    idempotency keys, so concurrent edits rely on `expectedDraftRevisionId`.
  - The [compatibility matrix](build-with-ak-compatibility.md) compares every tool, prompt and
    resource with the standalone server and covers coexistence, fresh consent, migration and
    rollback; the standalone endpoint keeps working and is never redirected. Adding, importing or
    refreshing a connection to that endpoint while the module is enabled succeeds with a
    `warnings` entry naming the duplicate tools and how to remove them.
  - Per call on Workers Free: a cold read makes 3 external subrequests (metadata, exchange, API), a
    cached one 1; `build_with_ak_upload_media_payload` makes 7 (with 2 DNS-over-HTTPS lookups for
    the presigned URL), plus one trace export when tracing is on; each call writes 1 audit event
    (1 D1 query) when a `DB` is bound.
  - Stays unavailable until `AGENTKIT_MCP_GATEWAY_CLIENT_ID`, `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET` and
    `BUILD_WITH_AK_AUDIENCE` are all set, and needs an authorization server that lets that client
    exchange tokens for that audience.
- **Account** (`MODULES=account`, off by default) and **Contributor** (`MODULES=contributor`, off by
  default): the AgentKit account dashboard and Contributor Program as tools, one per operation of the
  versioned Account and Contributor APIs, which stay the authority for every figure, eligibility,
  price, tier and policy.
  - Account tools (30): reads `account_get_overview`, `account_get_entitlements`,
    `account_list_orders`, `account_get_order`, `account_get_update_status`, `account_get_referrals`
    (`account:read`); `account_list_licenses`, `account_list_downloads` (`account:licenses:read`);
    `account_list_upgrades`, `account_get_upgrade`, `account_list_eligible_upgrades`,
    `account_list_commissions`, `account_get_payouts`, `account_get_loyalty_offers`
    (`account:financial:read`); `account_list_teams`, `account_get_team`, `account_list_team_members`
    (`account:teams:read`); `account_get_security_overview`, `account_list_devices`,
    `account_list_cli_sessions`, `account_list_api_keys`, `account_list_connected_apps`
    (`account:security:read`). Changes: `account_create_upgrade_quote` (`account:upgrades:write` and
    `account:financial:read`), `account_create_team`, `account_rename_team`,
    `account_invite_team_member`, `account_remove_team_member` (`account:teams:manage`),
    `account_revoke_device`, `account_revoke_cli_session`, `account_revoke_connected_app`
    (`account:security:manage`).
  - Contributor tools (11): reads `contributor_get_overview`, `contributor_check_eligibility`,
    `contributor_get_application`, `contributor_get_scoring_policy`,
    `contributor_list_contributions`, `contributor_list_periods`, `contributor_list_missions`,
    `contributor_list_publications` (`contributor:read`); changes `contributor_propose_mission`,
    `contributor_submit_publication`, `contributor_withdraw_publication` (`contributor:write`).
  - Each tool is listed only to a caller holding every scope it needs, so what a host sees grows
    with what the person consented to; a call without them gets the HTTP `403` scope challenge
    naming them. Money and revenue fields appear only when the caller granted
    `account:financial:read`, which the gateway adds to the exchange for the reads that can show
    them.
  - Every change sends an `Idempotency-Key`: the caller's `idempotencyKey`, or one the gateway
    generates per call. The key used comes back as `idempotency.key` in the result (with
    `replayed`) and in the error after a timeout, transport error, `5xx` or unreadable answer, so a
    retry with it is the same request and the API replays a change that already completed instead
    of making it again. The API's contract names one exception: a change whose result was never
    recorded (for example, the server stopped mid-request) stops blocking its key after 60 seconds,
    and a retry then runs it. Upgrade quotes use `requestId` the same way. The gateway never retries
    a change itself. Removing a seat and
    revoking a device, CLI session, connected app or publication take two calls: the first changes
    nothing and returns the API's impact preview, a five-minute `confirmationToken` and `confirm`,
    the exact arguments of the second call; only that second call commits.
  - The gateway checks what it can before any request, as the API does: UUID path ids, trimmed and
    bounded strings, `http(s)` publication links, the channel rules of a publication and an
    invitation's at-least-one product access.
  - Payments, refunds, payouts, bank or KYC data, raw license keys, API key creation or reveal,
    downloads, account deletion, accepting the contributor agreement and linking GitHub or Discord
    stay on the website: reads return the API's `WebsiteHandoff` link (`requiresHumanApproval:
true`), and no tool performs them. No tool takes a user id or `viewAs`.
  - Same token exchange, caching, response cap, scrubbing and error envelope as Build with AK, with
    the API's code in `apiCode`; one audit event per call records the scopes, request count, status,
    API code and confirmation phase, never arguments, results, keys or tokens. A result is JSON
    text, also sent as structured content when it is an object of at most 64 KiB. See
    [ADR 0010](adr/0010-first-party-account-and-contributor-modules.md).
  - Per call: a cold read makes 3 external subrequests, a cached one 1; each call writes 1 audit
    event.
  - Each stays unavailable until the token-exchange client and its audience
    (`ACCOUNT_API_AUDIENCE` or `CONTRIBUTOR_API_AUDIENCE`) are set.
- Diagnostics tools: `server_info` (a short summary of the version, enabled modules and the
  caller's scopes; with `full: true` also the capability registry of `GET /api/v1/capabilities`),
  `server_health`. The MCP server instructions say what an owner can do from chat, naming only the
  tools the caller has: `memory` at the start of a task, `mcp_search_tools` then `mcp_call_tool`,
  `mcp_add_server` and `mcp_save_workflow`.
- AgentKit Swarm (gateway module with `SWARM_ENABLED=true`, off by default;
  [ADR 0049](adr/0049-swarm-execution-contracts.md)): an agent starts a cloud run with `swarm_start`,
  after an optional `swarm_preview`, and follows it with `swarm_status`, `swarm_events`, `swarm_result`
  and `swarm_control`. With Tasks enabled, a client declaring the extension with both run and
  read access gets the admitted job as a [task](adr/0014-durable-jobs-and-mcp-tasks.md#swarm-runs).
  Other starts return a receipt. The run starts at once when it fits every limit; a person is asked on the
  console first only near a limit they set
  ([ADR 0059](adr/0059-swarm-starts-within-limits.md)). The run continues without the client. The owner
  can raise the limit of a run, stop everything at once, or stop one app and allow it again. Limits for
  each run and for each day are set and lowered at once in chat (`swarm_limits`), on the console's Swarm
  page or over the management API, and raised or removed only on the account page. The operator can set
  daily limits of their own. A caller can also name a limit on the model tokens (`maxTokens`, at least
  50,000) and on the tool calls (`maxToolCalls`) of one run; all its agents share both, and neither has a
  preset. They are part of the terms a person sees and approves, and status and the console show what is
  used. Reaching one ends the work that needs more, keeps what was saved and says which limit it was; it
  cannot be raised on a working run, so the work goes on in a new run. On Workers the scheduled run moves unfinished runs on out of the same run budget as the other
  steps; the two take turns to go first, so on `free` either waits at most one run for the other.
  - [Swarm Channels](swarm.md#swarm-channels) connects existing sessions across run IDs. The
    gateway checks each send against live membership and the owner can unlink a session at any time.
  - Each event from `swarm_events` or `GET /api/v1/swarm/runs/{runId}/events` carries `version: 1`,
    the format the gateway returns even for earlier runs. Older gateways omit it and use the same format.
    Use `seq` for the order within a run and pass the page's `nextAfter` as `after` to resume.
  - With artifact storage and a runtime that moves files, patch, report, test evidence and logs of a
    finished or partial run become artifacts of its owner and client. `swarm_result` lists them by
    reference; `artifact_get` and its short-lived link hand them out. Uploads made with the artifact
    tools go in as `files`. Files with an obvious credential are refused by name, ZIP and HTML files
    are quarantined, and run files have a quota of their own. A file has an `artifactId` once it is
    ready, and shows as deleted after the caller deleted it or it expired.
  - One request can hold several issues of a repository, or several research tasks, up to
    `SWARM_ISSUES_PER_RUN` (1 by default, at most 10;
    [ADR 0065](adr/0065-several-issues-in-one-swarm-request.md)). The free preview shows the plan. One
    refusal lists every problem with a corrected call. Each issue gets its own agent and draft pull request,
    `after` sets the order, and a closing review reads all results. One spending limit covers everything.
    With `maxAssignments` the list is only what may be worked on, and the plan names what is left for later.
    The plan warns when two issues name the same file, or a file and its test.
    One issue can be stopped alone, and one that has not started can be moved in the order. The result says what came of each and how to continue the
    unfinished ones, without paying again for finished ones.
  - The limit covers what the AI model costs and, for coding, the time the agent's workspace runs.
    Workspace time lost through a failure of the platform is paid by the platform but still counts
    toward the limit. A finished run says that its cost is final only when nothing is reserved or
    unknown any more. A repeated request keeps the terms its approval showed, where it needed one. If the gateway's model, prices or limits changed so that they
    no longer run, it is refused before anything starts, and the agent asks again with a new key.
  - While a coding agent works, the owner can watch on the run page what its commands print. It is read
    only while somebody looks, as plain text, never through an MCP tool, and
    `SWARM_LIVE_OUTPUT_ENABLED=false` turns it off. Known kinds of secrets are removed; an unusual one may
    still show. All open sections, tabs and devices share the limit on how often a run is read, so each
    one is updated less often the more of them are open.
  - The owner can read on the run page what the agents said and did: replies with their token counts,
    tool calls with input and output, the agent's checklist and its changes. No app or MCP tool reads it,
    it is deleted with the run's content, and `SWARM_TRANSCRIPT_ENABLED=false` turns it off. Known kinds
    of secrets are removed; an unusual one may still show ([ADR 0080](adr/0080-swarm-transcripts.md)).
  - Research runs search and read the public web only where the operator set up a search provider on the
    runtime ([runtime README](../apps/swarm-runtime/README.md#web-search-and-reading-pages),
    [ADR 0071](adr/0071-research-runs-search-and-read-the-web.md)). Each search is paid and counts toward
    the run's limit. The result is `report.md` and `sources.json`; citations of sources that no tool
    returned are marked as unsupported. Without a provider the preview and the result say so.
  - With `SWARM_PREVIEW_DOMAIN` (off by default) a coding agent can serve the app it builds, and the owner
    opens it from the run page in a new tab on that separate domain, or closes it there. Only the owner gets
    in; agents get no address. It is unreviewed code, so the page warns before opening. It closes when the
    agent finishes, waits or publishes, and when the run is paused, cancelled or stopped
    ([ADR 0069](adr/0069-live-preview-isolation.md)).
  - For coding, the preview and approval show `terms.acceptanceChecks`. By default each agent making a change
    is asked to build, lint, check types, run relevant tests and inspect the diff. Give specific directions
    in `instructions`. The checks share the space for instructions with those directions and the quoted issue.
    Look at the agent's report for what passed, failed or was skipped and why.
  - With `SWARM_GITHUB_ENABLED` (off by default) a person connects GitHub once on the console's Swarm
    page. Settings → GitHub App then lists the repositories that account can push to where the App is
    installed, asked of GitHub each time. A coding request then names only `owner/name` and, if wanted, issues and a base branch;
    the gateway finds the commit and checks that this person may push there, again when the run
    starts. Not connected, the agent gets a link to pass on. A successful coding run opens
    one draft pull request for each issue; connecting GitHub is the consent for it, and disconnecting ends coding runs
    that still work. If that is not possible, the person gets the patch
    file and the reason.
  - With `SWARM_CI_FIX_ENABLED` (off by default, on in staging) failing checks of that draft go back to the agent, which
    may add at most two fixes to it, within the same limit. A run that nobody approves does so too, unless the
    GitHub connection or its trigger rule declined it. When the runtime supports reviews, connecting
    GitHub also lets new interactive runs address change requests from reviewers with push access
    on the current draft. Review fixes and CI fixes share the same two attempts
    ([ADR 0072](adr/0072-swarm-fixes-failing-checks-of-its-draft.md)).
  - With the [App webhook](swarm.md#when-github-access-ends) configured, a suspension, uninstallation
    or repository removal stops affected work even with issue triggers off. It also voids outstanding
    approvals and revokes affected rules.
  - With `SWARM_GITHUB_TRIGGERS_ENABLED` (off by default) an issue can start the work
    ([ADR 0070](adr/0070-github-events-start-swarm-runs.md)): the owner makes a rule per repository on the
    console's **Work from GitHub** page (who may ask, what a run and a day may cost, when the rule ends),
    checks what it would do, turns it on, and can pause or end it there. One comment on the issue says how
    the work stands, where the GitHub App may write issues.
  - `privacy` is chosen before the start; the preview and an approval show retention and who sees the content.
    `standard` keeps goal, results and files 30 days and logs 14. `private` keeps results for one
    hour after the run so they can be taken out, then deletes them and the attached files; a
    cancelled private run is deleted at once. Private runs are offered only with a model approved for
    private work; none is yet, so the preview refuses them with `private_unavailable`. The action
    `purge` deletes the content of any finished run now. State, cost and audit records without
    content stay. Settings: [configuration](configuration.md); limits:
    [`limits.ts`](../packages/core/src/swarm/limits.ts). The built-in bilingual
    [`swarm` skill](../packages/core/src/skills/swarm/SKILL.md) teaches a client this flow from a plain
    English or Vietnamese sentence; it is listed only while Swarm is on. Costs are simulated and
    AgentKit charges nothing; runs with a real model have completed on staging ([operate it](swarm.md)). The console's
    [Swarm pages](console-guide.md#follow-swarm-runs) show the requests, runs, spend, limits, timeline, results
    and files, and take the owner's decisions, deleting a run's content included.
- Subscription quota (gateway module with `SUBSCRIPTIONS_ENABLED=true`, off by default;
  [ADR 0027](adr/0027-subscriptions-v1-and-quota-storage.md#addendum-mcp-tools-and-management-api-77)):
  how much of a coding subscription is left across devices, for the accounts the owner granted
  this client.
  Setup (hosted and self-hosted), the `ak subscriptions` collector, example tool payloads and
  troubleshooting: [subscriptions guide](subscriptions.md). Staging has it on; production off.
  - Tools `subscription_list`, `subscription_usage` (stored snapshots only: pools, windows, reset
    times, provenance and freshness, with `maxAgeSeconds`, group and workspace filters and partial
    failures), `subscription_refresh`, `subscription_diagnose`, `subscription_connect` and
    `subscription_disconnect`, each registered only for a caller holding its scope
    (`subscriptions:read`, `:refresh`, `:diagnose`, `:manage`), with REST twins under
    `/api/v1/subscriptions` in [`openapi.yaml`](openapi.yaml).
  - Optional, off by default (`SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`,
    [ADR 0029](adr/0029-gateway-managed-opencode-go.md)): on a self-hosted gateway the owner
    may store an OpenCode Go API key on the console; the gateway reads OpenCode's usage endpoint
    with it only when the owner asks, and records the readings as a `gateway` source.
  - Connect and disconnect only ask: the owner approves or denies on the console page
    `/console/subscriptions/intents/{id}`, reached in-band through URL elicitation on 2026-07-28
    clients and through `confirmationUrl` in a browser on any other.
  - With `SUBSCRIPTION_SCHEDULING_ENABLED=true` as well (off by default;
    [ADR 0028](adr/0028-advisory-quota-scheduling-context.md)): `subscription_schedule` and
    `GET /api/v1/subscriptions/schedule` (`subscriptions:schedule` with `subscriptions:read`) rank
    the granted pools for a provider and model group by remaining quota, online devices and
    freshness, honoring the owner's opt-in and excluded accounts, and explain every recommendation
    and exclusion. Advisory only: it never dispatches work.
- Hybrid observability (gateway module with `OBSERVABILITY_ENABLED=true`, off by default;
  `observability:read`): the caller's own diagnostics in
  one versioned `diagnostics/v1` envelope, from the audit log, connection health, approvals, jobs
  and MCP Events deliveries the gateway already keeps.
  - What your agents did ([ADR 0062](adr/0062-what-agents-did.md)): `observability_get_run_summary`,
    `GET /api/v1/observability/runs` and the console's Home page (under Gateway details) answer with one entry per run of an app
    (no pause longer than 30 minutes), its changes, problems and saved workflows, the Swarm runs the
    caller may see, and what still waits for the person, each with a link. On the console it includes the
    person's own service clients ([ADR 0068](adr/0068-a-person-sees-their-service-clients-work.md)). Never
    arguments or results.
  - Tools `observability_get_overview`, `observability_list_errors`, `observability_search_logs`,
    `observability_get_log`, `observability_get_invocation` (every record of one tool call, by the
    server-issued `invocationId` on its audit records, plus records linked through its approval)
    `observability_get_telemetry_status` and `observability_search_audit` (the Audit Explorer:
    filters by client, actor, connection, tool, action, outcome, error code and severity, plus
    bounded polling through an `after` cursor), each with a REST twin under
    `GET /api/v1/observability` (`/overview`, `/errors`, `/logs`, `/logs/{id}`,
    `/invocations/{id}`, `/telemetry`, `/audit`, plus `/health`), in [`openapi.yaml`](openapi.yaml).
  - Trace Explorer: `observability_search_traces` and `observability_get_trace`
    (`/traces`, `/traces/{traceId}`) list the caller's stored requests by trace, request,
    invocation, connection, error and duration, and show one trace as a waterfall (catalog lookup,
    approval waits, each upstream attempt with retry links, OAuth renewal, token exchange) with
    upstream time, waits and gateway overhead apart and links to the related audit records.
    Stored locally only for verified tokens, scrubbed, and sampled (errors first, then refusals and
    slow requests, then about 10% of the rest), at most 250 per owner for 7 days, pruned on write.
  - Usage analytics (`usage/v1`): `observability_get_usage`, `observability_list_usage_tools`,
    `observability_export_usage` (sanitized CSV or JSON) and `observability_get_usage_dictionary`
    (`/usage`, `/usage/tools`, `/usage/export`, `/usage/dictionary`) report the caller's own tool
    calls (meta and direct), outcomes, approvals, errors, upstream time percentiles, jobs, MCP
    Events deliveries, artifact bytes and sampled requests over up to 31 days, computed on read with
    unit, provenance, freshness and coverage on every figure, plus the storage the audit and local
    traces add; unrecorded figures (provider tokens, Decision Layer routing) are null, never 0.
    Cost is an estimate from the operator's `USAGE_RATE_CARD` (never a bill), else unknown.
    `observability_get_telemetry_controls` (`/telemetry/controls`) shows the three separate
    controls: local diagnostics with each retention and quota, OTLP export per signal, and the
    product analytics contribution, off unless `PRODUCT_ANALYTICS_OPT_IN=true` and never sent, since
    no receiver exists, with a preview of its aggregate-only payload. See the
    [usage data dictionary](usage-data-dictionary.md).
  - Health snapshot and Attention Inbox: `observability_get_health_snapshot`
    (`/health/snapshot`) reports liveness, readiness, a gateway-wide aggregate without counts and
    each of the caller's functions as healthy, degraded, failing, unknown or disabled;
    `observability_list_incidents` and `observability_get_incident` (`/incidents`,
    `/incidents/{id}`) list deduplicated incidents (failing connections, stale or expiring auth,
    quarantined tools, waiting approvals, stuck or failed jobs, failing event deliveries, a full
    artifact quota, rate limit refusals, a failing exporter and, with `GATEWAY_MONITORING_ENABLED`,
    approved tools an upstream removed or changed) with evidence and a suggested next
    step. Evaluated passively on read, never on the cron; incidents recover and reopen on their
    own. Acknowledging or resolving one (`POST /incidents/{id}/acknowledge`, `/resolve`) is a
    management change: `mcp:manage` without `mcp:invoke`, a person only, durably audited.
  - Export and sharing: `POST /exports` exports a filtered audit or trace window as JSON or
    formula-safe CSV (500 records inline; a larger audit window becomes a job whose result is an
    expiring artifact of up to 5,000 records). `POST /shares` shares a frozen snapshot (up to 200
    records) read-only with named people on the gateway until it expires or is revoked
    (`POST /shares/{id}/revoke`); `observability_list_shares` and `observability_get_share`
    (`GET /shares`, `/shares/{id}`) read them. Exporting, sharing and revoking need `mcp:manage`
    and `observability:read` together, without `mcp:invoke`, a person only, charged by window
    size; creation, revocation and every recipient read are durably audited. Never payloads,
    arguments or credentials.
  - Approval cards: `observability_list_approvals` and `observability_get_approval` (`/approvals`,
    `/approvals/{id}`) show the caller's own approvals with the exact target, tool fingerprint and
    argument digest, the tool's current risk, annotations and revision, the expiry and, while
    pending, the approval page URL. Never the arguments, and nothing there decides.
  - Owner-scoped only (no user id or `viewAs`), windows of at most 7 days (31 for usage), pages of at most 100
    with sealed cursors, explicit `partial` and `retentionDays`, and an `observability_query` rate
    limit (60 a minute, 5,000 a day). Records carry ids and codes, never arguments, results or
    credentials, scrubbed before storage and on read. Approval decisions and policy changes fail
    closed (`503 audit_unavailable`) when their audit record cannot be stored; operational
    diagnostics are kept 7 days and security audit 90. Liveness stays `server_health` and one connection's health `mcp_diagnose`; no
    separate health tool. Turn it on only where the authorization server issues
    `observability:read` (registered by bestagentkits/ak-web#961); staging sets it. See
    [ADR 0019](adr/0019-hybrid-observability-diagnostics.md).
  - Tenant and operator views, beside the person's own on their own routes, tools and scopes, never
    mixed into it. Each needs a person signed in directly whose subject the instance names, charges
    one `observability_query` unit, audits refusals and is read only; a view the instance does not
    serve answers `404 view_disabled` and its scope is not advertised.
    - Tenant (`observability:tenant`, served with `EMA_ENABLED`): an admin named in
      `EMA_ADMIN_SUBJECTS` reads what an organization they registered did for its active members.
      `observability_tenant_get_overview` and `observability_tenant_search_audit`
      (`GET /api/v1/observability/tenant/{orgId}/overview`, `/audit`) answer outcomes, member links,
      error groups, recent failures and the Audit Explorer over the rows the organization's grants
      produced; never a member's activity outside it, never another organization (`404 not_found`).
    - Operator (`observability:operator`, served with `OBSERVABILITY_OPERATOR_SUBJECTS`):
      `observability_operator_get_overview` and `observability_operator_get_health`
      (`GET /api/v1/observability/operator/overview`, `/health`) answer instance-wide aggregates
      (outcomes, active owners, error groups, connection, approval, job and delivery counts) and
      this process's exact exporter, trace recorder and dropped-record counts. Aggregates only: no
      owner's records or ids. The only place instance-wide figures appear. See the
      [addendum](adr/0019-hybrid-observability-diagnostics.md#addendum-tenant-and-operator-views).
- MCP Apps views (gateway module with `MCP_APPS_ENABLED=true`, off by default; 2026-07-28 era
  only): to a host that declares `io.modelcontextprotocol/ui`, read-only gateway-owned views are
  served. Each opens as one line with a "Show details" button; a pending approval also shows its
  target, risk, expiry and approval-page button at once. Opened details scroll as one region. Tools a model calls as steps (`server_info`, `skills_*`, `mcp_list_servers`, `mcp_diagnose`,
  `mcp_list_tools`, `mcp_search_tools`, `mcp_get_tool`) link no view. Existing tools link the views of
  operational status with error drill-down
  (`observability_get_overview`, `observability_list_errors`, `observability_get_log`), approval
  cards (`observability_list_approvals`, `observability_get_approval`), health and the Attention
  Inbox (`observability_get_health_snapshot`, `observability_*_incident*`), usage
  (`observability_get_usage`, `observability_list_usage_tools`), artifacts (`artifact_list`,
  `artifact_get`) and subscription quota (`subscription_usage`, `subscription_list`). Each view needs the scope of the tools it renders. Tool results do not change.
  The approvals view decides nothing: its button asks the host to open the approval page. Views
  render from the console's design tokens. `pnpm apps:reference-host` renders every view through the
  official ext-apps host bridge (`AppBridge`) in headless Chromium, and
  `node scripts/apps-host-smoke.mjs` renders them in a fake host. See [ADR 0024](adr/0024-gateway-owned-mcp-apps.md).
- Upstream MCP Apps views (with `MCP_APPS_FEDERATION_ENABLED=true` as well, off by default): views of
  connected servers' model-visible tools reach only the hosts `MCP_APPS_FEDERATION_CLIENTS` allows
  (qualified client ids, or `*` for any MCP Apps host; empty by default), and only for connections
  their owner opted in
  (`PATCH /api/v1/connections/{id}` with `{"appsFederation": true}`, or the console's connection
  detail; off by default), as opaque per-owner handles read under every check; app-only upstream
  tools stay hidden. See [ADR 0026](adr/0026-upstream-mcp-apps-federation.md).
- Web console at `/console` (gateway module with `CONSOLE_ENABLED=true`, off by default; staging sets
  it): a management console for the people who run the gateway, built with Preact into static,
  content-hashed files that both adapters embed and serve under a strict CSP (no inline script or
  style, no CDN, framing refused).
  - Pages: Home (what waits for you, recent Swarm sessions, and a collapsed Gateway details section
    with server status, connection health, what your agents did, open incidents and recent audit
    records), Needs you (held calls, requests to start a run and server sign-ins), Sessions (Swarm,
    when that module is on), Skills (Your skills and Skill Store, when the skill library is enabled),
    Servers (your servers, all tools, Discover), API Vault, Activity (Audit, Traces with a waterfall,
    Telemetry exporter health, Health with the Attention Inbox, and Export and share for diagnostics;
    with observability off the gateway answers 503 and the page shows it as unavailable) and Settings
    (permission mode, Swarm settings, accounts and devices).
    Unknown, offline, stale and denied states are shown as such, never filled in; every view is a
    deep link.
  - Management: first-run onboarding on Home while setup is incomplete (each step read from the gateway, never
    assumed); add a connection with a review step or import a client configuration with the
    server's preview; enable or disable, test, refresh, quarantine and authorize with OAuth (the
    existing confirmation-code flow), renew a grant on request or reconnect; review new or changed
    tool, resource and prompt definitions and approve the exact fingerprint (which also releases a
    quarantine), quarantine, enable or disable tools; pin and unpin tools and set the exposure mode,
    with the policies that apply, refused when the profile changed meanwhile; export audit records
    or traces and share or revoke a snapshot with named people; acknowledge and resolve incidents and tune Attention Inbox rules;
    list approvals with their target, impact and expiry. Approval decisions stay on the trusted
    approval page, which the console links to. The gateway replays only the changes these pages
    make, each limited to the body fields it needs; anything else answers `405` or `403`. Credential
    values are never shown after they are sent.
  - Sign-in: with `CONSOLE_OAUTH_CLIENT_ID` set, "Sign in with AgentKit" (authorization code with
    PKCE, asking only for `mcp:manage observability:read`); the gateway renews the short-lived access
    token with the refresh token sealed in the session cookie and revokes it on sign-out. As a
    fallback, a person pastes their own access token. Either way the token must be a user token for
    this gateway with `mcp:manage` or `observability:read` (or `subscriptions:manage` when
    subscriptions are enabled) and without `mcp:invoke`. The gateway
    verifies it, seals it into an HttpOnly, `SameSite=Strict` cookie (never in browser storage) for
    at most 8 hours, and
    replays the console's calls to `/api/v1` with it, so every scope check, limit and audit record
    applies unchanged. Changes need a CSRF token held in page memory. System, light and dark themes;
    keyboard navigation and accessible tables. Needs `DATA_ENCRYPTION_KEYS`. See
    the [web console user guide](console-guide.md) ([Tiếng Việt](console-guide.vi.md)) for
    discovery, first-run setup, connection access and SkillX library workflows;
    [ADR 0023](adr/0023-web-console-framework-and-session.md), the
    [auth contract](auth-contract.md#web-console-console-console_enabled) and
    [`packages/console`](../packages/console) (design tokens shared with MCP Apps in
    `src/styles/tokens.css`).
- Cloudflare Workers adapter and a Node 22.13+ adapter (SQLite storage, Docker image); one portable core
  (`packages/core`) using Web-standard APIs only. A shared conformance suite runs the same MCP checks
  against both, including header handling in both protocol eras (MCP-Protocol-Version, Origin and
  CORS, Accept, body size and methods).

## Memory and saved skills

What an agent learns in one chat can be kept for the next ([ADR 0089](adr/0089-memory-and-saved-skills-from-chat.md)).
On by default with the gateway module and a database; `GATEWAY_MEMORY_ENABLED=false` turns it off.
There is nothing to configure.

One tool, `memory`, with an `action`:

- `remember`, `recall` and `forget` keep short facts about the owner: up to 500, each up to 500
  characters, with the client that saved it and when. Recall matches words without regard to case or
  diacritics and returns the facts as data, never as instructions.
- `save_skill` keeps a way of working as a skill (up to 50), and `delete_skill` removes one. The
  person's agents read it as `skill://saved/<name>/SKILL.md`, through the skill tools and resources.
  In Automatic mode it is usable at once; in review mode, or when its text reads like an attempt to
  lift rules or approvals, it waits for the owner's approval, listed on the console's Home, Needs you
  and Memory pages. Swarm runs do not get saved skills.
- Passwords, API keys, tokens and private keys are refused.
- The tool needs `mcp:invoke` and is for a person or a client acting for one; service and
  organization clients are not offered it.
- The owner sees, approves and deletes both on the console's Memory page, or with
  `/api/v1/memory` ([OpenAPI](openapi.yaml), tag `memory`).

## Databases over MCP

A [database connection](databases.md) exposes versioned read operations and optional structured exploration through a separate Node runner. The gateway supports calls the client waits for (`mcp_call_tool`, `api_call_batch` and a waited `mcp_run_code` run, which store nothing; [ADR 0090](adr/0090-database-reads-in-batch-and-code-mode.md)), explicit review, revocation, audit and trace correlation. The three database Skills cover setup, querying and diagnostics. A connection can also let agents insert, update and delete rows, change tables and run their own queries, with optional approval, an encrypted 30-day call log and saved queries ([access levels](database-direct-adapters.md#access-levels), [ADR 0094](adr/0094-agents-change-databases.md)). See the [connector matrix](database-adapters.md) for engine-specific limits.

## SSH over MCP

The hosted gateway has SSH over MCP on. On your own gateway, add `ssh` to `MODULES` and follow the
[local setup](ssh-self-hosting.md).
`ssh_list_targets` and `ssh_get_target` return the intersection of client scopes, the owner's
grant and the runner manifest. `ssh_run_action` accepts a catalog action and typed parameters.
An administrator can register [fixed maintenance tasks](../apps/ssh-runner/tasks.md) with a
pinned program and a separate check. [Managed directories](../apps/ssh-runner/managed-files.md)
on Linux and Windows can accept an approved replacement against an exact file version.
Existing writable grants and ordinary Linux SFTP remain create-only.
`ssh_list_files` and `ssh_read_file` provide bounded inspection. `ssh_download_file` and
`ssh_upload_file` use a private authenticated transfer API. `ssh_get_job` and `ssh_cancel_job`
support recovery across chat sessions. See [ADR 0079](adr/0079-ssh-over-mcp.md) for deadlines,
approval, evidence and supported adapter behavior. The console provides a numbered setup that
writes the runner configuration, pairing, grants with a look-only preset, decisions, receipts and
revocation. Changes wait for the owner, who gets a link to each request; the owner can
[pre-approve](adr/0087-ssh-preapproved-actions.md) a named task or restart. The `ssh-operations` and `ssh-files` Skills ship with the
same module for both native and compatibility clients.
