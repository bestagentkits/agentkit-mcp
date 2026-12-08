# ADR 0025: Unified capability discovery and a deterministic Decision Layer

Status: accepted (#91). Records the first increment: unified discovery and deterministic routing,
with a slot for a semantic reranker. The [addendum](#addendum-bring-your-own-key-semantic-rerank)
records the second: the optional rerank with the owner's own model key, behind its own flag.

## Context

An agent connected to the gateway can use four kinds of capability: upstream tools
(`mcp_search_tools`, direct tools), skills (`skills/*`, `skills_*`), and gateway and upstream
resources and prompts (`resources/*`, `prompts/*`). Each kind has its own listing and search, with its
own scope and filter rules. To pick the right capability for a task, an agent has to query every
surface and merge the results itself. It also has no way to know whether a hit is one it may actually
use: a tool a policy denies, a disabled connection or a resource outside the exposure profile is
refused only when it is called. Owners also want to steer the choice, for example to prefer one
connection over another or to favour skills, without that preference becoming a hidden security
policy.

## Decision

1. **One candidate set per caller, filtered before ranking.**
   [`capability-candidates.ts`](../../packages/core/src/modules/gateway/capability-candidates.ts)
   gathers tools, skills, resources and prompts from the sources and through the filters the serving
   paths already use. A capability becomes a candidate only when every gate passes:
   - the token's scopes, exactly as the serving paths decide them: upstream tools and upstream
     content need `mcp:discover` and `mcp:invoke`, gateway content `mcp:discover`, the policy summary
     `mcp:manage` too, and skills `skills:read`;
   - the connection is enabled, and the effective exposure profile (narrowed for an enterprise
     principal by its context) allows the connection and the tool;
   - the owner's `discover` policy allows the tool and its `invoke` decision is not deny. That decision
     also applies the state gates, so a disabled, quarantined, drifted or stale tool is never a
     candidate. A tool that needs approval is a candidate and says `approvalRequired: true`, except
     for a service principal: the invoke path refuses it every call that needs approval
     (`approval_unavailable`), so such a tool is left out of its set, over MCP and in the REST preview;
   - a tool has an object input schema, and resource templates are left out (they need arguments
     before they name anything usable).

   No upstream MCP server and no model is contacted, and nothing private leaves the gateway. Listing
   skills may warm installed library releases from the public skills registry, exactly as
   `skills/list` does (bounded per listing by the skill library's cold-build count and time budget),
   so a search or route that includes skills can wait on that fetch.

   A set holds at most 2,000 upstream tools, in connection and tool name order, and says
   `truncated: true` past that. Each tool's policy decision reads only the rules that can apply to its
   connection (user rules, the connection's rules and its tools' rules), selected once per connection.

   Queries per candidate set: 3 for the federation scope (only when a tool, resource or prompt is
   requested), one for tools, and up to 3 keyset pages each of upstream resources (one query a page)
   and upstream prompts (one query a page, plus one alias-ambiguity query when the page holds a
   hashed alias). Upstream content is read through `listCatalogItemPage`, which binds every
   connection id in one JSON parameter, so a large owner never reaches D1's limit of 100 bound
   parameters. Each MCP call adds the caller's context (for a service principal, a throttled tenant
   touch; for an enterprise principal, its grant policy and named profile reads), the
   `decision_query` consume (one statement per configured window, two by default, plus a release and
   a refusal mark when refused) and, for a route or a dry run without a supplied config, one config
   read (an enterprise principal reading a config with connection rules adds its connection list).
2. **Deterministic ranking, explained.**
   [`decision-engine.ts`](../../packages/core/src/decisions/decision-engine.ts) ranks the candidate
   set with the BM25 scorer `mcp_search_tools` already uses (name weighted twice, title and
   description). A candidate that matches no task term is never recommended. Relevance is scaled to
   the best match. Ties break by kind and id, so the same input always gives the same order. Each
   recommendation carries its identity (version and digest for tools), the matched terms, the rules
   that moved it, trust (source, risk, `approvalRequired`), compatibility (the native MCP method and
   the gateway fallback) and how to use it.
3. **Rules are preferences, never security policy.** The owner's config
   ([`decision-config.ts`](../../packages/core/src/decisions/decision-config.ts)) holds at most 32
   `prefer` or `avoid` rules matching a kind, a connection name or a tag (all named matchers must
   match), each weighted 1 to 10. It also holds the kinds routing recommends and the most
   recommendations (1 to 25). A rule adjusts the score of a candidate that already matches the task,
   so it cannot bring in an irrelevant capability, let alone an ineligible one. The schema has no
   allow, deny or scope field, and unknown fields are refused. A request can narrow the kinds and the
   number of recommendations but never widen them. A stored config that does not parse is read as the
   defaults and logged, which can make routing less specific but never wider.
4. **Every answer is validated against the candidate set.** Before results are returned, each id
   must be a member of the eligible candidate set, appear once and be a string. One unknown, foreign or
   repeated id refuses the whole answer. This is what keeps a future reranker from inventing or
   smuggling in a capability.
5. **A reranker slot with a deterministic fallback.** `routeTask` accepts an optional `Reranker`. It
   receives only the task and each of at most 50 candidates' id, kind, name and description, never a
   credential, schema, policy or owner data. Its answer must pass the validation in point 4 within
   3 s. A timeout, an error or an invalid answer falls back to the deterministic order and the result
   says why (`fallback: timeout | provider_error | invalid_output`). No reranker ships in this
   increment, so routing works with no model key and contacts no model.

   The public `strategy` and `fallback` response fields are accepted now, ahead of the reranker, so
   that adding it later is no contract change. Until then `strategy` is always `deterministic` and
   `fallback` always `null`. The [addendum](#addendum-bring-your-own-key-semantic-rerank) fills the
   slot and adds `fallback: budget_exhausted`.
6. **Surfaces.** The MCP tools
   ([`decision-tools.ts`](../../packages/core/src/modules/gateway/decision-tools.ts)) need
   `mcp:discover` and are read-only, idempotent and closed-world:
   - `capabilities_search` searches every kind at once;
   - `decisions_route` recommends capabilities for a task with the stored config;
   - `decisions_test` dry-runs a supplied config (or the stored one) and never stores anything;
   - `decisions_get_config` reads the config. For an enterprise principal, it and `decisions_test`
     without a supplied config leave out rules that name a connection outside the organization's
     approved list, so the linked user's other connection names are not revealed.

   The REST routes
   ([`rest-decisions.ts`](../../packages/core/src/modules/gateway/rest-decisions.ts), [OpenAPI](../openapi.yaml)
   tag `decisions`) sit behind the management API's `mcp:manage` gate:
   - `GET /capability-search` and `GET /decisions/route` preview what the owner's MCP sessions
     holding `mcp:discover` and `mcp:invoke` may use. Skills are included only when the token also
     holds `skills:read`;
   - `POST /decisions/test` is a change request like every POST: refused to a token that holds
     `mcp:invoke`, and charged to `api_mutation`;
   - `GET /decisions/config` reads the config, and `PUT /decisions/config` replaces it.
7. **Config changes are audited and fail closed.** The config lives in `decision_configs` (migration
   `0026_decision_configs`), one row per owner, absent while the defaults apply. `PUT` commits the
   row and its durable `gateway.decisions.config.update` audit record in one batch. When the record
   cannot be stored, nothing is applied (`503 audit_unavailable`). An optional `revision` makes the
   write apply only while the stored revision still equals it, in the same statement; otherwise the
   answer is `409 conflict` and nothing is applied or audited. The audit detail records counts and
   kinds only. There is no MCP tool that writes the config, so an agent cannot change its own
   routing. A service principal is refused (`403 principal_not_allowed`) and routes with the
   defaults: its tenant's rows are deleted by the scheduled run, and this table stays out of that
   run's budget.
8. **Rate limited.** Searches, routes and dry runs over MCP and REST share a new per-owner
   `decision_query` bucket of 60 a minute and 5,000 a UTC day. A refusal answers `rate_limited` with
   `retryAfter` and is audited once per window. Reading the config is not limited, like other reads.
9. **Measured.** [`routing-eval.test.ts`](../../packages/core/test/decisions/routing-eval.test.ts)
   scores the deterministic router on a synthetic dataset
   ([`routing-eval-dataset.json`](../../packages/core/test/decisions/routing-eval-dataset.json)): 40
   capabilities of every kind and 42 tasks. In-process on a development machine, it measured:

   | Catalog                            | Top-3 hit rate | MRR   | p95 per route |
   | ---------------------------------- | -------------- | ----- | ------------- |
   | 40 capabilities                    | 92.9%          | 0.917 | 0.8 ms        |
   | 10,000 capabilities (filler added) | 92.9%          | 0.905 | about 40 ms   |

   The test fails below a top-3 floor of 85%, an MRR floor of 0.75 or a p95 of 500 ms. The three
   misses are the tasks that share no word with their capability (for example "is it going to rain
   tomorrow in Paris" for a weather forecast tool). They measure the lexical gap a semantic
   reranker would close. The numbers cover ranking only; candidate gathering adds its few indexed
   queries.

Tests: [`decision-engine.test.ts`](../../packages/core/test/decisions/decision-engine.test.ts),
[`routing-eval.test.ts`](../../packages/core/test/decisions/routing-eval.test.ts),
[`gateway-decisions.test.ts`](../../packages/core/test/gateway/gateway-decisions.test.ts) (scope
narrowing, policy, disabled tool and connection, exposure profile, owner isolation, config audit,
fail-closed audit, conflicts, separation of duties, service principals, enterprise config narrowing,
the tool cap, rate limits),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).

## Rejected alternatives

- **Rank first, filter after:** a ranker that sees ineligible capabilities can leak their names
  through scores, truncation or explanations, and a bug in the later filter would expose them.
  Filtering first means the ranker never holds anything the caller may not use.
- **Rules that allow or deny:** the gateway already has one policy model (policies, profiles,
  approvals) with its own audit and separation of duties. A second one in routing would be easy to
  mistake for enforcement and hard to review.
- **A model-based router by default:** it would need a provider key, add latency and an outbound
  dependency, and make results nondeterministic. The deterministic router meets the quality floor
  on the dataset. The reranker slot lets an owner's key improve the lexical-gap cases later without
  changing the safety model.
- **Letting an agent write its own config over MCP:** an agent could steer itself toward a
  connection or kind. Config changes stay a person's management action, like profiles.
- **Separate searches per kind:** that is the current state, and it leaves the merging and the
  eligibility question to every agent.

## Addendum: bring-your-own-key semantic rerank

Status: implemented behind `DECISION_RERANK_ENABLED`, off by default (#91). It fills the slot of
decision 5 without changing the safety model: a model can only reorder what the deterministic layer
already allowed.

### Context

The routing evaluation's misses are tasks that share no word with their capability. A language model
closes that gap, but the operator must not pay for inference, owners must not have to trust a model
the operator chose, and nothing private may reach a model.

### Decisions

1. **Off unless three switches agree.** A route is reranked only when the instance sets
   `DECISION_RERANK_ENABLED=true`, the owner stored a provider, and the request says `rerank: true`
   (or omits it while the owner's `rerankByDefault` is on). With the flag off the provider routes are
   not mounted (404), `decisions_route` has no `rerank` field (an unknown field is refused, over MCP
   and REST), `decisions_get_config` has no `rerank` field, and no provider is ever contacted.
   Searches, dry runs (`decisions_test`) and every other operation never trigger inference.
2. **The owner's own provider and key.** One config per owner
   ([`decision-provider-store.ts`](../../packages/core/src/modules/gateway/decision-provider-store.ts),
   migration `0028_decision_providers`): up to 3 providers tried in order (the primary, then its
   fallbacks), each `openrouter`, `openai_compatible` (an https base URL) or `workers_ai` (the owner's
   Cloudflare account id and API token, through the Workers AI REST API). All three speak the OpenAI
   chat completions dialect, so one client serves them
   ([`rerank-provider.ts`](../../packages/core/src/decisions/rerank-provider.ts)). Inference is billed
   to the owner's account; the operator pays for none.
3. **Keys are write-only and sealed.** The keys are sealed together with the data keyring
   (`DATA_ENCRYPTION_KEYS`), bound to the owner and a purpose of their own, so they open for no other
   owner and as nothing else. No read returns a key: the status shows `keySet: true` and at most its
   last 4 characters (fewer for a short key). That hint is stored in clear in the config column so
   the status can show it without opening the keys; nothing else of a key is. When the data keyring
   rotates, the sealed keys are re-sealed under the current key the next time a route opens them, as
   connection credentials are, conditional on the row still holding what was opened. Keys are never
   logged, put in an error message or in an
   audit detail, which names provider kinds and limits only. A key is accepted only by
   `PUT /api/v1/decisions/provider`: no MCP tool takes or returns one. Omitting a provider's `key`
   keeps the stored one only while its provider, base URL and account id are unchanged, so a stored
   key never follows a new destination; such a write is conditional on the revision it read.
4. **Public destinations only.** An `openai_compatible` base URL must be https, without credentials,
   query or fragment, on a public host: it is checked like an upstream URL (with the DNS check) when
   stored, and private networks are refused whatever `UPSTREAM_ALLOW_PRIVATE_NETWORKS` says. Calls go
   through the SSRF guard with private addresses refused, no redirect followed (the key rides the
   `Authorization` header), a 256 KiB answer cap and the owner's timeout; the DNS check runs again on
   every call, so a host that later resolves to a private address is not called. On Node they use the
   pinned public egress of webhooks and artifact pulls. The request carries only `model` and
   `messages`: no `temperature` or token limit, which some models and gateways refuse, so the answer
   is bounded by the byte cap and the timeout instead.
5. **Only public metadata leaves.** The provider receives the task and, for each of at most
   `maxCandidates` (2 to 50, default 20) of the best deterministic candidates, its id, kind, name and
   description capped at 500 characters. Never a schema, a policy, a credential, another key, a skill
   body, a conversation or owner data. The system prompt tells the model that the task and the
   candidate text are data, not instructions.
6. **The answer is untrusted.** It must parse as a JSON id list and pass the validation of decision 4:
   one unknown, foreign or repeated id discards it. It must name at least as many ids as the route
   recommends (or every candidate shown, when fewer); candidates it does not name follow in their
   deterministic order. The owner's preference rules are then reapplied as a stable partition:
   preferred capabilities first, then neutral, then avoided, keeping the model's order within each
   tier. Prompt injection through candidate text can therefore at worst reorder capabilities of the
   same tier that the caller may already use, never lift an avoided one above another, and a result
   still grants nothing.
7. **Deterministic fallback, explained.** A timeout, a provider error (non-2xx, unreadable body,
   unopenable keys), an invalid answer, or a spent budget answers the deterministic order, and
   `fallback` says which: `timeout`, `provider_error`, `invalid_output` or the new
   `budget_exhausted`. The owner's `timeoutMs` (500 to 10,000, default 3,000) bounds the whole chain,
   fallback providers included. A failed provider hands over to the next one; the last failure is
   reported. The provider status keeps the last fallback as `lastFailure`: its reason code and the
   time rounded down to the minute, never provider error text, cleared when the config is saved.
8. **Cost is bounded per owner.** Each provider attempt counts against the owner's own daily budget
   (`maxCallsPerDay`, 1 to 10,000, default 100, UTC days), kept in the rate limit counter table with
   the same atomic conditional upsert. Before the first attempt a spent budget is `budget_exhausted`
   and contacts nothing; mid-chain it stops the fallbacks. The route itself still counts against
   `decision_query`. A route costs one extra query for the provider row (none with `rerank: false`)
   and, when the provider is called, one budget statement per attempt; nothing is added to the
   scheduled run.
9. **Who may rerank.** People and delegated actors acting on their own rows. Only a person signed in
   directly may store, replace or delete a provider: the config decides where the owner's task text
   goes and which account pays, so a delegated actor (an agent acting for the user) and a service
   principal are refused with `403 principal_not_allowed`, the rule webhook subscriptions and
   approval decisions follow. A delegated actor can still read the status and rerank its routes.
   An enterprise principal always routes deterministically and sees no provider
   status: its organization never approved the linked user's model provider, so its task text is
   never sent to it.
10. **Management.** `GET`, `PUT` and `DELETE /api/v1/decisions/provider` behind `mcp:manage`; the
    changes need a person signed in directly (decision 9) with a token without `mcp:invoke`
    (separation of duties) and count against
    `api_mutation`, commit with their durable audit record (`gateway.decisions.provider.update`,
    `gateway.decisions.provider.delete`) or not at all (`503 audit_unavailable`), and take an optional
    `revision` (`409 conflict`). `decisions_get_config` adds the same non-secret status under
    `rerank`, with today's budget use.

Tests: [`rerank-provider.test.ts`](../../packages/core/test/decisions/rerank-provider.test.ts) (endpoints,
input validation, prompt contents, answer parsing, the provider chain),
[`decision-engine.test.ts`](../../packages/core/test/decisions/decision-engine.test.ts) (fallback
reasons, candidate cap, rules reapplied over an injected description),
[`gateway-decision-rerank.test.ts`](../../packages/core/test/gateway/gateway-decision-rerank.test.ts)
(a fake provider through the injected fetch: reordering within the candidate set, invalid ids,
garbled output, 5xx, timeout, budget, fallback order, the last-failure status, keys absent from
every answer, audit row, log line and stored column, key reuse rules, re-sealing after a keyring
rotation, private base URLs, a host rebinding to a private address, a redirect not followed, owner
isolation, separation of duties, service principals and delegated actors, fail-closed audit, and
the flag off).

### Rejected alternatives

- **An operator-paid default model:** every route would become a cost the operator carries and an
  outbound dependency no owner chose.
- **Accepting keys over MCP tool arguments:** an agent's transcript and its host would then hold the
  key, and an agent could point routing at a provider of its choosing. Keys stay a person's
  management action.
- **Sending schemas or skill bodies for better ranking:** they can hold private detail; names and
  short descriptions already carry the meaning a reranker needs.
- **Trimming an invalid answer to its valid ids:** a model steered by injected text could smuggle an
  order in beside valid ids; the whole answer is discarded instead.
