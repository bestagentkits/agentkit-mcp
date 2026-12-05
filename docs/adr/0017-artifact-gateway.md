# ADR 0017: Artifact gateway and MCP file transfer

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

Agents need to hand files to the gateway and get files back: a report to attach, a dataset an
upstream should read, a file fetched from a known host. MCP has no stable file primitive. Tool
results can carry base64 `blob` content, but that puts whole files through the JSON-RPC channel,
the model context and the request body cap (4 MiB), and gives no integrity check, retention or
access control beyond the call itself.

The gateway is stateless per request ([ADR 0001](0001-portable-stateless-gateway.md)): every
durable fact lives in D1 (Workers) or SQLite (Node). It runs within the Workers Free budget of 50
external subrequests and 50 D1 queries per invocation, and its scheduled run spends one budget
across its steps (`run-budget.ts`). Bytes do not belong in D1, so the feature needs object storage:
R2 on Workers, a directory on Node.

The draft MCP File Transfer extension (`io.modelcontextprotocol/files`, published in
`modelcontextprotocol/experimental-ext-file-uploads`, `specification/draft/file-uploads.md`)
describes how a tool takes a file argument (`FileInput` with the `x-mcp-file` schema annotation),
how a server asks the host to upload out of band (`resultType: "upload_required"` with upload
targets and a `requestState`), and how a result offers download targets
(`_meta["io.modelcontextprotocol/files"].downloads`). It is a draft and may change.

## Decision

1. **Off by default, two flags.** `ARTIFACTS_ENABLED` turns the artifact gateway on; it also needs a
   storage adapter, so without one the feature reports `enabled: false` in the capability registry,
   registers no tool and answers `artifacts_unavailable`. `MCP_FILE_TRANSFER_ENABLED` turns on the
   draft extension and is refused at startup without `ARTIFACTS_ENABLED`. Both are validated in
   [`config.ts`](../../packages/core/src/config.ts), with `ARTIFACTS_MAX_BYTES` (default 10 MiB,
   at most 32 MiB) and `ARTIFACTS_TRANSFER_HOSTS` (at most 32 DNS names, `*.` allowed; IP literals,
   ports and schemes refused).
2. **One storage interface, two adapters**
   ([`storage.ts`](../../packages/core/src/artifacts/storage.ts),
   [`fs-storage.ts`](../../packages/core/src/artifacts/fs-storage.ts)). Keys are fresh 256-bit
   random hex chosen by the gateway, never derived from a name or an id, and every adapter refuses
   any other key, so no caller input reaches a path or object name. R2 objects are written with
   their SHA-256 (R2 refuses mismatched bytes) and always as `application/octet-stream`. The
   filesystem adapter lays objects out as `<root>/<2 hex>/<key>`, owner-only (0700 directories, 0600
   files), builds every path from the resolved root and a validated key and checks it stays under
   that root, writes to an exclusive temporary file and renames it into place, and reads with
   `O_NOFOLLOW`, so a symlink planted at an object path is refused. The R2 binding
   (`ARTIFACTS`) is optional; the local `wrangler.jsonc` config binds none, and staging binds
   `agentkit-mcp-artifacts-staging` with `ARTIFACTS_ENABLED`.
3. **A row per artifact** (migration `0013_artifacts`,
   [`artifact-store.ts`](../../packages/core/src/artifacts/artifact-store.ts)). The id is 32 random
   bytes (base64url); the row binds owner, OAuth client and grant (and an optional connection of the
   owner), holds size, digest, declared type, status (`pending`, `ready`, `quarantined`,
   `deleted`), quarantine reason, retention and expiry. The filename and, for a pull, the source URL
   are sealed with the data encryption keyring, bound to the owner and artifact id; only the source
   host is shown. The storage key never leaves the server.
4. **Visibility.** Over MCP an artifact is the caller's only when owner, client and grant all match
   the token; anything else answers `artifact_not_found`, so an id never confirms another
   principal's artifact. The management API (`mcp:manage`) sees every artifact of the token subject,
   since that is the person who owns them. Every metadata read, finalize, download target and byte
   transfer re-reads the row and re-checks this binding.
5. **Bytes move over HTTP, authorized by an intent, never over MCP.** `artifact_create_upload` (or
   `POST /api/v1/artifacts`) answers an upload target: `PUT /api/v1/artifact-transfers/{id}` with an
   `Artifact-Intent` header. A download target is the same URL with `GET`. The intent is an AEAD
   envelope sealed with the keyring
   ([`artifact-intents.ts`](../../packages/core/src/artifacts/artifact-intents.ts)) naming the
   action, artifact, principal, audience (the gateway origin), expiry (upload 15 minutes and never
   past the reservation, download 5 minutes) and a random nonce. The principal is bound as a
   SHA-256 digest of owner, client and grant, which the route compares with the digest of the row's
   principal: token claims have no length limit, and the digest keeps every intent (and the
   extension's `requestState`) the same size however long they are. It travels in a header, never a URL,
   so it does not reach access logs, referrers or browser history; the transfer routes take no
   bearer token, send no cookies, allow any origin (CORS `*`, since only the header authorizes) and
   answer `Cache-Control: private, no-store`. An upload intent is single-use: the upload claims a
   fresh storage key on the row with a conditional update, and a failed write releases the claim,
   so the same intent may retry an interrupted upload until one succeeds. A completed upload keeps
   its reservation for at least 15 more minutes, so an upload that finishes near the end of its
   intent can still be finalized. A download intent is
   tightly bounded rather than single-use (a browser or resumable client may need several GETs), and
   each GET re-checks that the artifact is still `ready`, bound to the intent's principal and
   unexpired, so a delete stops serving at once. Every transfer request whose intent checks out
   counts against the artifact owner's `artifact_transfer` rate limit (60 a minute, 5,000 a day,
   `429` with `Retry-After` past it, the first refusal per window audited), so a leaked download
   intent cannot be replayed without bound. A download intent is audited once, on its first
   successful GET (keyed by the intent's nonce until it expires), not on every GET.
6. **Verify on upload and again on finalize.** The upload reads exactly the declared size (a short,
   long or digest-mismatched body is refused and nothing is kept) and refuses executables at once.
   `artifact_finalize` re-reads the stored bytes, checks size and digest again
   (`artifact_integrity_failed` if they changed), inspects the content and settles the row as `ready`
   or `quarantined`; a repeated or concurrent finalize answers the settled artifact with
   `alreadyFinalized: true`. An upload never finalized expires with its reservation.
7. **Content inspection by magic bytes, not by trust**
   ([`content-inspection.ts`](../../packages/core/src/artifacts/content-inspection.ts)). Executables
   and scripts (ELF, PE, Mach-O, fat binaries, WebAssembly, DEX, `#!`) are refused whatever was
   declared. Archives and containers (zip, gzip, bzip2, xz, zstd, 7z, rar, OLE, tar) are quarantined
   without being opened, so a compression bomb is never expanded. Active markup (HTML, SVG, XML,
   `<script>`, also behind a byte order mark or whitespace) is quarantined. Bytes that do not match
   the declared type are quarantined (`mime_mismatch`). The declarable types exclude every active
   type. Quarantined artifacts are never served. Downloads are always an attachment with
   `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`.
8. **Upstream pull only from allowlisted hosts.** `artifact_pull` fetches an https URL on the default
   port, without credentials, whose host is in `ARTIFACTS_TRANSFER_HOSTS`, through the same
   SSRF-safe fetch as upstreams ([ADR 0003](0003-ssrf-safe-upstream-egress.md)): connect-time address
   checks, no redirects, a 30 s deadline and the `ARTIFACTS_MAX_BYTES` cap. Unlike upstream calls,
   a pull never honours `UPSTREAM_ALLOW_PRIVATE_NETWORKS`: it reads a whole response its caller can
   download, so, like webhooks, it reaches public addresses only (on Node through its own pinned
   connections that refuse private addresses). Pulls stay synchronous: the size and time bounds keep
   them within one request.
9. **Quotas.** At most 100 live artifacts and 256 MiB per owner, checked atomically inside the
   insert. Changing MCP tools spend the owner's `tool_call` budget; REST changes spend
   `api_mutation` like every management change.
10. **Retention and GC.** Retention after finalize defaults to 24 hours (5 minutes to 7 days). A
    delete marks the row deleted and expired and removes the bytes best effort; the scheduled run
    then removes the bytes and rows of expired and deleted artifacts, 50 per Free run and 500 per
    paid run. The GC is a step of the scheduled run's one per-invocation budget
    (`SCHEDULED_RUN_BUDGET`, shared with tenant cleanup, the catalog refresh, job upkeep and MCP
    Events retention and delivery): it starts only while its worst case still fits, else it is
    listed as `artifact_gc` under `deferred` and waits for the next run. Its worst case is 2 D1
    queries (the selection, and one row delete that passes the ids as one JSON parameter, since D1
    binds at most 100 parameters per statement) and one storage call, an R2 delete of up to 1,000
    keys charged as a fetch because binding calls count toward the Workers subrequest limits. The
    budget tests check that a run with the GC spends exactly that much more than the same run
    without it, on the free and the paid budget. The GC runs last, after MCP Events delivery, so it
    never displaces an existing step, except in the run of each UTC hour's first quarter, where it
    runs first: a Free run that refreshes two catalogs has no room left for it, and an instance with
    catalogs due on every run would otherwise never collect. That hourly run may refresh one catalog
    fewer. On Free, last after the default refresh and job upkeep it fits (33 queries, 25 fetches;
    44 and 40 with MCP Events delivering 5 webhooks). On paid, a refresh limit of 35 leaves it room
    in every run (877 of 900 fetches, 892 with MCP Events); at 36 it waits for the hour's first
    quarter, where the resumed job waits instead. Reads already ignore expired rows, so a deferred
    GC only delays freeing storage. The run that upgrades a database to this migration applies it
    (5 statements) before any step and charges them to the same budget, so the steps, the GC
    included, fit in what is left; a budget test checks that such a run spends and declares exactly
    those statements more than the same run on a migrated database. A run on a new database, whose
    migrations take more than a Free run's 45 statements, defers every step, the purge and the GC
    included, and makes no query beyond the migration batches; a budget test measures it.
11. **Purged service tenants.** A trigger on `service_tenants` marks the purged tenant's artifacts
    deleted and expired, so the GC removes their bytes before their rows. The artifact table is not
    added to the purge's per-table row deletes: deleting the rows would orphan the bytes, and one
    more statement would raise the tenant purge's worst case from 17 to 18 queries, pushing the Free
    run that purges a tenant past 45 and deferring its catalog refresh. The trigger costs the purge
    no query.
12. **MCP surface: metadata and links.** `artifact_list`, `artifact_get` (`mcp:discover`),
    `artifact_create_upload`, `artifact_finalize` and `artifact_pull` (`mcp:invoke`) answer metadata
    as JSON plus a `resource_link` to `agentkit-mcp://gateway/artifacts/{id}`; `resources/read` of
    that URI returns metadata only. Artifacts are not listed in `resources/list` (they are
    per-client and short-lived). No tool returns file bytes; `artifact_get` with `includeDownload`
    returns a download target instead.
13. **Draft MCP File Transfer extension**, behind `MCP_FILE_TRANSFER_ENABLED`
    ([`artifact-file-transfer.ts`](../../packages/core/src/modules/gateway/artifact-file-transfer.ts)).
    The server advertises `{upload: {}, maxInlineBytes}` (256 KiB, or `ARTIFACTS_MAX_BYTES` if
    smaller) and serves `artifact_upload`, whose `file` argument is a `FileInput` carrying
    `x-mcp-file` (`accept`, `maxSize`). Inline `data` is stored and finalized at once, and so is a
    file of `size` 0 without `data` (or with empty `data`): as the draft requires, an empty file
    never gets an upload target, whatever the client declared. Without `data`, a client that
    declared `upload` on the request gets `upload_required` with one upload target
    (`credentials: "omit"`, the intent header) and a sealed `requestState` binding the argument
    digest, artifact, principal and expiry; the retry with that state finalizes. Errors follow the
    draft's table: a client that did not declare `upload` for a non-empty file without `data`, or
    names an unknown draft `revision`, gets `-32021`; a file the tool cannot accept (type, size,
    name, digest, inline data that is oversized, null, undecodable or fails its size or digest
    check) and a retry whose bytes have not arrived, expired or fail a check get a tool result with
    `isError: true`, without running the tool; only a `requestState` that fails verification or
    does not match the tool, arguments or principal gets `-32602` (arguments that do not match the
    tool's schema at all also get `-32602`). Failed inline bytes release their reservation at once.
    Several files in one call and `form` targets are not served. `artifact_get` adds
    the extension's download target to `_meta` for a client that declared `download`. The SDK turns
    errors thrown by registered tools into tool results, so the extension's JSON-RPC errors are
    served by a wrapper around the SDK's `tools/call` handler, the same seam dynamic tools use.
    The extension is an entry in the versioned extension registry
    ([ADR 0016](0016-extension-registry-and-protocol-era-bridge.md),
    [`extensions.ts`](../../packages/core/src/protocol/extensions.ts)): stage `experimental`
    (a draft), revision `draft`, served natively on 2026-07-28 only, because the draft builds on
    that era's per-request client capabilities, and never forwarded to or from upstreams. The
    gateway module hands its upload limit to the registry through `extensionDeps` only when
    artifacts are served and the flag is on; the registry's adapter then advertises it, so a
    2025-11-25 `initialize` result never names it and the capability document lists it with
    `enabled: false` when it is off. Its fallback is the `artifact_create_upload` and
    `artifact_finalize` compatibility tools, served whenever artifacts are.
14. **Not wired to Tasks.** Every artifact operation is bounded (at most 32 MiB, 30 s for a pull)
    and completes within one request; a task would add a second state machine without making
    anything resumable that is not already retryable with the same intent.

## Limits

| Limit                     | Value                                             | Owner                       |
| ------------------------- | ------------------------------------------------- | --------------------------- |
| Largest artifact          | `ARTIFACTS_MAX_BYTES`, 10 MiB default, 32 MiB max | `config.ts`                 |
| Live artifacts per owner  | 100                                               | `artifact-service.ts`       |
| Bytes per owner           | 256 MiB                                           | `artifact-service.ts`       |
| Retention after finalize  | 24 h default, 5 min to 7 days                     | `artifact-service.ts`       |
| Upload intent             | 15 min, single successful use                     | `artifact-intents.ts`       |
| Finalize window           | at least 15 min after the upload completes        | `artifact-intents.ts`       |
| Download intent           | 5 min, repeatable, re-checked per GET             | `artifact-intents.ts`       |
| Transfer requests         | 60 per minute, 5,000 per day, per owner           | `limits.ts`                 |
| Pull                      | 30 s, no redirects, allowlisted hosts             | `artifact-service.ts`       |
| Inline upload (extension) | 256 KiB decoded                                   | `artifact-file-transfer.ts` |
| GC per run                | 50 (Free), 500 (paid or unbounded)                | `modules/gateway/index.ts`  |

An upload or a finalize holds the artifact's bytes in memory once: the upload body is copied into
one buffer as it streams, and finalize reads the stored object back once. The upload buffer starts
at 64 KiB and doubles, capped at the declared size, only when the bytes received need it, so a
request holds what its client actually sent, not what it declared: concurrent PUTs that declare 32
MiB and send nothing hold almost nothing. While it doubles, the old and new buffers briefly coexist,
so a complete upload peaks at about 1.5 times its size. A pull holds them up to twice while the
response body is assembled. Digesting and content inspection add almost nothing on top: text is
validated as UTF-8 in 64 KiB chunks with a streaming decoder, only the first 4 KiB is kept to look
for markup, and JSON is checked by a streaming syntax validator (`json-syntax.ts`, nesting capped at
512 levels) instead of `JSON.parse`. Measured on Node with a JSON document of mostly non-Latin-1
text, sampling live heap after a forced collection during the inspection: the earlier whole-file
decode and parse peaked at 27 MiB of heap for 8 MiB of JSON, 87 MiB for 25.6 MiB and 109 MiB for 32
MiB; the streaming inspection stays at 0.3 MiB for each (`content-inspection.test.ts` asserts under
8 MiB at 32 MiB). So one 32 MiB transfer needs about 32 MiB (48 MiB at the last doubling of an
upload, 64 MiB for a pull) of a 128 MB Worker isolate, and concurrent transfers in one isolate add
up; that is why the largest artifact is capped at 32 MiB and the default is 10 MiB.

## Not supported

- **Bytes over MCP.** No tool returns base64 file content, and resources expose metadata only. The
  only inline bytes are the extension's small `FileInput.data`, which is the extension's own design.
- **Several files in one `artifact_upload` call**, `path`-based targets, and download of an artifact
  as a tool argument: the draft allows them, the gateway has no tool that needs them yet.
- **Opening archives.** Archives are quarantined, not scanned; no malware scanning is performed.
- **Range requests and resumable uploads.** An interrupted upload is retried whole with the same
  intent.
- **Federated upstream files.** Upstream tool results are not converted into artifacts.

## Unverified

- **No real R2 bucket.** The R2 adapter is tested against an in-memory fake that mimics R2's digest
  check; behavior against a real bucket (digest refusal, batch delete, streaming bodies) is
  unverified. Staging binds the `agentkit-mcp-artifacts-staging` bucket, but no signed-in upload,
  finalize and download has run against it yet.
- **No real transfer host.** Pulls are tested against a synthetic fetch; no allowlisted host has
  been pulled from on a deployment.
- **No host implements the draft extension.** Its flow is tested with raw 2026-era requests only,
  and the draft may change its wire shape.
- **No host has uploaded or downloaded through a deployment.** CORS and intent handling are
  covered in-process only.

## Consequences

- One more table and trigger, one optional binding, and one more scheduled step that charges its
  worst case.
- A data encryption keyring is required (it seals intents and metadata), as for every gateway
  feature.
- Rotating the keyring invalidates outstanding intents and `requestState` values, at most 15 minutes
  of uploads.
- Turning the feature off stops serving at once; the GC keeps removing expired bytes while storage
  stays bound.
