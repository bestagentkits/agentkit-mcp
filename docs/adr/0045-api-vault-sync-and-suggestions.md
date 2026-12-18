# ADR 0045: Sync sources and suggested fixes for REST collections, proposed and never applied on their own

Status: accepted for #174 on 2026-12-17 by the owner-directed run that implemented it. It ships
**disabled** behind `API_VAULT_SYNC_ENABLED`, which needs `API_VAULT_ENABLED`; periodic checks also
need `GATEWAY_MONITORING_ENABLED`. The owner may revise any decision below before an operator turns
it on. Revised the same day after an independent QA review: §4 to §8 and §10 now bound inference,
keep payload-derived names from agents and bind a proposal's review to a person.

## Context

Issue #174 (epic #158, "API over MCP") asks REST collections ([ADR 0033](0033-api-vault-rest-execution.md))
to keep up with the API they describe: watch an OpenAPI URL or a file in Git, accept HAR files and
network logs a user uploads, infer schemas and suggested fixes from responses and call history, and
let a person review the difference before anything changes. Three sources of change are untrusted:
a remote document, a log a user captured (which typically holds cookies, bearer tokens and personal
data), and the answers of the API itself. None of them may change the registry silently, and no
secret in them may be stored.

The pieces this builds on already exist: the import pipeline with its preview, diff, breaking-change
detection, digest-bound apply and versions ([ADR 0035](0035-api-vault-import-export-versions.md)),
call history with opt-in payloads ([ADR 0036](0036-api-vault-policy-and-history.md)), agent
authoring drafts and their separation of duties ([ADR 0037](0037-api-vault-agent-authoring.md)),
the interface parity of the management API, the MCP tools and the console
([ADR 0038](0038-api-vault-interface-parity.md)), and connection monitoring with its dependency
impact ([ADR 0031](0031-connection-monitoring-impact.md)).

## Decision

1. **One flag, one migration.** `API_VAULT_SYNC_ENABLED` mounts the `/connections/{id}/sync/` routes
   ([`rest-api-sync.ts`](../../packages/core/src/modules/gateway/rest-api-sync.ts)) and serves the
   `api_sync` MCP tool; without `API_VAULT_ENABLED` startup fails. Migration `0055_api_vault_sync`
   adds `api_sync_sources` and `api_sync_proposals`; a trigger forgets both with their connection.
   Migration `0057_api_vault_sync_review` adds who stands behind a proposal (§8) and whether only a
   person reads it (§6).
   Off, no route is mounted (404), no tool is listed, the scheduled step does not run and nothing is
   fetched; stored rows are kept and read by nothing.
2. **Sync owns sources, sanitized evidence and proposals; the import owns changes.** Every producer
   (a source check, an uploaded log, call history) yields at most a **proposal**: the import preview
   of the operations it would change (diff, conflicts, breaking changes, omissions, digest), the
   suggestions behind it with evidence counts, its dependency impact, and the collection version it
   was computed against. A proposal carries operations only: a remote document or log never sets an
   environment, a base URL, a credential or an auth scheme. Nothing is written to the collection
   until `POST .../proposals/{proposal}/apply`, which is the import apply path
   ([`rest-api-vault-import.ts`](../../packages/core/src/modules/gateway/rest-api-vault-import.ts)):
   digest-bound, one batch with its version and audit record, and a catalog rebuild in which every
   written operation starts quarantined.
3. **Sources are public documents fetched with one GET.** A source is `openapi_url` (any public
   HTTPS URL) or `git`: a file of a public GitHub or GitLab repository at a branch, tag or commit id,
   read from the provider's raw-file endpoint (`raw.githubusercontent.com/<repo>/<ref>/<path>`,
   `gitlab.com/<project>/-/raw/<ref>/<path>`) — no git binary, no clone, no API token. A commit id
   pins the source. The URL is checked against the destination policy with DNS, and refused when it
   holds userinfo, a fragment, or a query parameter or path segment that looks like a credential
   (`secret_in_url`), since it is stored, listed and fetched again; private documents are out of
   scope. A check is one conditional GET (the stored ETag or Last-Modified), no redirect, the
   import's 2 MiB cap and a 15-second wait; `304` or an unchanged body digest records `unchanged`, a
   document equal to the collection records `in_sync`, a difference stores a proposal. An
   unreachable source, an unexpected status or a document that does not parse records the error on
   the source, backs the next check off, and changes nothing. A collection follows at most 5 sources
   and an owner 50.
4. **Logs are sanitized, reduced to types and never stored.** `POST .../sync/evidence` takes HAR 1.2,
   a JSON array or JSON lines of network entries, at most 4 MiB and 1000 entries, nesting bounded
   before parsing, every scan linear
   ([`evidence-log.ts`](../../packages/core/src/apivault/sync/evidence-log.ts)). Every header is
   dropped; cookies, credential headers, credential-looking query parameters, URL userinfo and
   secret-looking path segments are removed and reported in `secretsRemoved` by place and kind, never
   value (the rules of [`literal-secrets.ts`](../../packages/core/src/apivault/literal-secrets.ts) and
   [`authoring/source-url.ts`](../../packages/core/src/apivault/authoring/source-url.ts)). Only
   HTTPS entries to an origin and path of one of the collection's environments are read
   (`origin_mismatch` when none is). JSON bodies are read as types only (depth, property and sample
   bounds); form, multipart and text bodies are never read. A credential used as a JSON key or query
   name cannot be removed without losing the shape, so the whole log is refused (`secret_in_log`)
   rather than quarantined: there is nothing to keep. A key shaped like personal data or a record id
   (an email address, a phone number, a run of 6 or more digits, a UUID or a hex id) names a record,
   not a field, so it is dropped and reported in `truncated` instead
   ([`infer-schema.ts`](../../packages/core/src/apivault/sync/infer-schema.ts)). A removed header is
   reported by name only when it is a known credential header (`<redacted>` otherwise), since a log
   can put a token in a header's name. In `auto`, a text that is not one JSON document is read as
   JSON lines. The audit record holds counts only.
5. **Suggestions are deterministic.** No model is involved
   ([`suggest.ts`](../../packages/core/src/apivault/sync/suggest.ts)). From sanitized observations
   (a log) or redacted payloads (history) the gateway infers: an undeclared query parameter, a
   parameter now always sent (required) or of another type, an undeclared body or body property or a
   changed body type, an undeclared operation (method and generalized path), an undeclared error
   status, and the inferred response schema. Each names its evidence (`count` of `of`, `from`) and
   needs `minEvidence` observations (default 2). Only fixes an operation definition can express are
   folded into the proposal; the response schema, undeclared statuses and repeated client errors are
   informational, because operations store neither. The path of an undeclared operation keeps a
   literal segment only when it reads as a name: digits, UUIDs, hex ids and random-looking tokens
   (8 or more letters and digits, mixed case or interleaved) become path parameters, so a share
   token or short key never becomes part of a definition. Schemas merge in place and linearly: a
   merged object keeps at most 64 properties, a merged schema reads at most 200 samples, and one log
   or history read may add at most 10,000 schema nodes; what is cut is listed in
   `evidence.truncated`. One upload of 1000 distinct body shapes takes milliseconds, not the tens of
   seconds a copying merge took.
6. **History respects payload opt-in.** `POST .../sync/suggestions` reads statuses per operation
   from history metadata always, and the redacted payloads of up to 200 recent calls only when the
   collection opted in to payload history and the caller is a person signed in directly — who could
   read those payloads anyway ([ADR 0036](0036-api-vault-policy-and-history.md)). The answer says
   which (`evidence.payloads`). Names read from payloads are as private as the payloads: a proposal
   computed from them is stored `personOnly`, and `GET .../proposals/{proposal}` (and `proposal_get`
   over MCP) refuses it to a principal that may not read payloads (`person_only`, the rule of
   `payloadReadable`); its summary in the list holds counts only. Keys shaped like personal data are
   dropped before that (§4), so the flag guards the names that remain.
7. **Proposals are bound, expiring and capped.** A proposal is kept 7 days, holds at most 1 MiB of
   definitions (`proposal_too_large`), and a collection holds at most 20 pending ones; a newer check
   of the same source supersedes its pending proposal. `apply` is refused for an expired proposal
   (`proposal_expired`), one already decided (`proposal_closed`), another digest (`import_stale`) or
   a collection whose version moved since (`version_stale`); the preview answers `stale` so a
   reviewer sees it first. Every apply and dismiss takes `dryRun`. The apply closes the proposal as
   applied inside the import's own commit batch, pinned on the proposal still being pending: an
   apply that writes nothing (`changed: false`) leaves it pending, and one whose proposal expires or
   is closed while it runs writes nothing (`proposal_closed`).
8. **Separation of duties as for drafts, and a person decides.** A proposal is attributed to the
   sync client (`agentkit-mcp-sync`) for a source and to the calling client for a log or history
   read, and it records the client that added its source (`sourceClient`: it chose the document)
   and the client whose on-demand or forced check, upload or history read produced it
   (`requestedByClient`; null for a scheduled check). `apply` is refused from every one of them
   (`separation_of_duties`), as ADR 0037 refuses the client that chose an untrusted document, and
   from a client holding an API draft. `apply` and `dismiss` are a person's act on every interface:
   a principal that cannot decide approvals (a delegated agent token, a service or enterprise
   principal) is refused with `person_only` over REST as over MCP, where the `api_sync` tool never
   offers them. This is what reviews removals: an apply's `remove` deletes operations at once,
   without quarantine (ADR 0035), so a removal an untrusted document proposes is reviewed by that
   person, from a client with no part in the proposal, and by nothing else. The applied additions
   and changes are recorded as edited by the applying client, so that client can never approve them
   and a third approval is needed before they run. A document or log an agent handled never
   registers an operation through that agent.
9. **Monitoring links proposals to their impact.** A proposal that removes or breaks operations
   carries the impact of [ADR 0031](0031-connection-monitoring-impact.md): each operation's use
   count and last use, the exposure profiles that pin, list or expose it, the skill dependency
   status, and the monitoring view's path. `GET /connections/{id}/impact` answers `sync` (pending
   proposals, the latest one and the proposals path) for a REST collection. Periodic checks run in
   the scheduled maintenance only with `GATEWAY_MONITORING_ENABLED`, as part of monitoring.
10. **Periodic checks fit the run budget.** The scheduled step selects due sources with owners
    taking turns (each owner's oldest due source, then each one's next), so one owner's many
    sources never hold a run's every slot, and checks each only while the run budget affords its
    pinned worst case
    ([`api-sync-schedule.ts`](../../packages/core/src/modules/gateway/api-sync-schedule.ts): 2
    queries for the step, 12 queries and 2 fetches per source, at most 1 source on Workers Free and
    20 on a paid budget). A run with nothing due spends only the selection; one without room lists
    `api_sync` in `deferred`. Scheduled checks are audited when they store a proposal; on-demand
    checks always.

## Consequences

- A REST collection can follow its documentation and learn from real traffic without any of it
  becoming active unreviewed: every path ends in a proposal a person applies from a client with no
  part in it, and every applied operation is quarantined until a third client approves it. An agent
  cannot apply or dismiss a proposal at all, even over REST with a delegated token.
- A removal a proposal carries is reviewed once, by the person who applies it; it is not
  quarantined, because a removed operation has nothing left to run.
- Logs are untrusted input handled like documents in drafts: secrets are removed by rule, values are
  never stored, and a log that cannot be sanitized is refused whole.
- On Workers Free the other maintenance steps leave little room: the sync step is usually deferred
  there, so periodic checks need the paid budget (or Node); on-demand checks work everywhere.
- Proposals cannot express response schemas or status declarations, because operations do not store
  them; those suggestions are informational until the operation model grows them.
- Private documents (an authenticated OpenAPI URL, a private repository) are not supported: a source
  never carries a credential. A user can upload such a document through the import preview instead.
- The Go CLI runs the same contract fixture; its `ak mcp gateway api sync …` commands are a follow-up.
  The fixture's sync cases need its `delegated` principal (a token with an `act` claim), the
  served `seed.syncDocument` and the `sync-source` and `sync-proposal` setup steps.
- Inferred names are filtered by shape: a key or path segment that looks like an ordinary word is
  kept, whatever it holds. Only a person reads a proposal built from payloads, so such a name never
  reaches an agent; a log an agent uploads was already that agent's to read.

## Rollback

Unset `API_VAULT_SYNC_ENABLED`: the routes and the tool disappear at once, the scheduled step stops,
and nothing else changes — operations already applied stay, with their versions, and can be rolled
back like any import ([ADR 0035](0035-api-vault-import-export-versions.md)). The two tables stay and
are read by nothing; deleting a connection forgets its sources and proposals.
