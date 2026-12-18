# ADR 0027: `subscriptions/v1` snapshots and quota storage

Status: accepted for the first slice (#74 of epic #73). The decisions below were made on 2026-12-11
by the owner-directed autonomous run that implemented #74, within the epic's stated boundaries; the
owner may revise them before grants (#75), ingestion (#76) or tools (#77) build on them. The scopes
and the access service came with the [grants addendum](#addendum-grants-consent-and-revocation-75),
the device pairing and ingestion API with the [#76 addendum](#device-pairing-ingestion-and-refresh-76),
the six MCP tools and `/api/v1/subscriptions` with the
[tools addendum](#addendum-mcp-tools-and-management-api-77), and opt-in quota history and alerts
with the [#80 addendum](#addendum-quota-history-alerts-and-privacy-controls-80); everything is behind
`SUBSCRIPTIONS_ENABLED`, off by default.

## Context

Epic #73 lets a person connect a coding subscription (Codex, agy, OpenCode Go and others) once,
grant a specific MCP client read access, and ask how much quota remains across devices. The answer
must carry the provider's real windows, reset times, provenance and freshness, and the same
subscription signed in on three machines must count once. Device collectors (`ak` CLI,
bestagentkits/agentkit#4270) report what the provider's official integration shows; later slices
add grants (#75), device pairing and ingestion (#76), the six MCP tools and management API (#77)
and the dashboard (#78).

All of them need one versioned document both languages agree on, and storage that keeps owners,
accounts, devices, pools and grants apart. This ADR fixes both before any of them is exposed.

## Decision

1. **One versioned document, `subscriptions/v1`**
   ([`snapshot.ts`](../../packages/core/src/subscriptions/snapshot.ts)). A snapshot is one provider
   account's quota as one source observed it at one moment: `provider`, `plan`, `accountKey`,
   `source` (`kind`: `device` or `gateway`, and the `integration`), `observedAt`, `status` (`ok`,
   `partial`, `unknown`, `unsupported`, `error`) and `pools`. A pool is a `workspace` and a model
   `group` with up to 8 windows; a window has `kind` (`session`, `five_hour`, `daily`, `weekly`,
   `monthly`, `other`), `durationSeconds`, `usedPercent`, `remainingPercent`, `resetAt` and `status`
   (`ok`, `limited`, `exhausted`, `unknown`). Every member is always present; the nullable ones are
   null when the provider does not say. Timestamps are RFC 3339 UTC with `Z`.
2. **The document never names its owner.** The owner is always the authenticated principal that
   submits or reads it, so a reporter cannot write into another owner's data by naming one.
3. **Unknown is not zero.** The remaining share is `remainingPercent`, else `100 - usedPercent`,
   else unknown. A window is `unknown` exactly when the share is unknown and `exhausted` exactly
   when it is 0, and both percentages, when present, must sum to 100 within 0.5. Readers therefore
   never have to guess whether a missing figure means none left or unlimited.
4. **Identifiers carry nothing personal.** Provider, integration, plan and group are lower-case
   slugs; `accountKey`, `workspace` and device ids are opaque (`[A-Za-z0-9_-]`), which leaves no room
   for `@`, `/`, `\`, `.` or whitespace, so an email, a host name or a local path is refused rather
   than stored. `accountKey` is the reporter's keyed digest of the provider's stable account id,
   never the id itself, in one fixed form: `akd1_` and the unpadded base64url of an HMAC-SHA-256
   under the reporter's key (exactly 43 characters, the last one canonical, 48 in all); a device
   collector's key is its owner's identity salt (device section, item 7).
   The fixed prefix and length set a digest apart from a raw provider id (`user-…`), a UUID or a
   bearer token, which are refused; a later digest form takes a new prefix (`akd2_`). Every id the
   gateway assigns is a kind prefix and 128 random bits.
5. **A fail-closed validator with stable codes.** The validator is hand-written and checks in a
   fixed order (size, JSON, schema version, then each object's unknown, missing and invalid members,
   then the cross-member rules), so the TypeScript gateway and the Go collector reach the same
   refusal code and JSON Pointer. A refusal names the member, never its value. Snapshots are capped
   at 16 KiB, 32 pools and 8 windows per pool. Serialized input that is not UTF-8 (a byte order mark
   included), is not one JSON value, or names one member twice in an object (after unescaping) is
   `malformed`, because parsers disagree on what a repeated member means. Numbers are judged by
   value, not spelling (`6.048e5` is the integer `604800`), so a Go consumer decodes them as
   `json.Number` or `float64` and checks the value; a number beyond a finite double is `type`.
6. **Published cross-language fixtures.** [`docs/conformance/subscriptions/v1/`](../conformance/subscriptions/v1/)
   is the source the Go collector copies byte for byte, as this repository copies the SkillX
   vectors. It covers weekly-only windows, a session window, multiple model groups, a true zero,
   unknown quota, `partial`, `error` and `unsupported` reports, workspace pools, gateway sources,
   document refusals (raw provider ids and malformed digests among them), raw-input vectors (size,
   UTF-8, repeated members, number spellings) and merge cases: one pool reported by three devices
   that counts once, both tie-breaks, and the retention rule of decision 7.
7. **One pool, many reporters, newest observation wins.** A pool is identified by account,
   workspace and group, and a window by kind and duration. Each binding's latest sample is kept per
   window; a read merges them so each window shows its newest observation (ties: later receipt, then
   smaller binding id) with its provenance (`sourceKind`, `integration`, `bindingId`, `observedAt`,
   `receivedAt`) and `reporters` counts the distinct bindings. Freshness is computed at read time:
   `expired` once `resetAt` has passed, `stale` past the maximum age (600 s unless the caller asks
   otherwise), else `fresh`. Figures are kept as observed; freshness tells the reader whether to
   trust them. A read never triggers a refresh.

   What a snapshot does to its binding's earlier samples depends on its status (`snapshotReplaces`
   in [`snapshot.ts`](../../packages/core/src/subscriptions/snapshot.ts)): `ok` and `unsupported`
   are complete reports and replace them all; `partial` replaces the samples of the pools it names
   and keeps the rest; `unknown` and `error` mean the source could not observe, so they keep every
   earlier sample, store none of the pools they carry, leave the account's plan alone and only record
   the binding's last status and times. A failed observation therefore never erases the last good
   figures: they stay, with their own observation time, and read as `stale` and then `expired`, as
   the epic requires ("offline or failed: stale or unknown"). Because `unsupported` erases them, it
   is a definitive answer: the integration cannot report this provider or plan at all. A reporter
   sends a transient or unexplained failure to read the quota as `error`, never as `unsupported`.
8. **Storage: migration `0029_subscriptions`** ([`sql.ts`](../../packages/core/src/store/sql.ts),
   [`subscription-store.ts`](../../packages/core/src/subscriptions/subscription-store.ts)). Five
   tables, each keyed by `owner` first: `subscription_accounts` (provider, optional identity digest,
   alias, plan), `subscription_bindings` (one per owner, device and provider: integration, source
   kind, account, status, generation and the last accepted observation), `subscription_pools`,
   `subscription_window_samples` (one row per pool, binding and window) and `subscription_grants`
   (account, client, `read`, `refresh` or `diagnose`, revocation time). Every statement binds the
   owner, and every table reference in a statement (joins and subqueries included) is bound to it,
   so another owner's id reads as not found. Lists travel as one JSON parameter through
   `json_each`, so no statement binds more than 16 values whatever the snapshot holds (D1 refuses
   over 100), and a snapshot write is two reads and one batch of five statements. Nothing runs on
   the scheduled path.
9. **Linking.** A binding whose reporter sends a stable identity digest is linked to the owner's
   account for that identity, created on first sight; a device whose signed-in account changes moves
   to the other account. Without one the binding stays `pending` until the owner links it by hand to
   an account (connecting a device pairing creates their first account of the provider or links to
   their only one; see the [#224](#addendum-one-approval-connect-and-no-provider-credentials-224)
   and [#226](#addendum-connect-on-request-226) addenda). The owner's decisions win: an unlinked binding stays unlinked, a manual
   link survives a later identity, and a manual link to an account of a different stable identity is
   refused (`identity_mismatch`).
10. **Generations refuse late writes.** Every link, relink and unlink, and every change of who
    reports for a binding (its integration, source kind or identity digest), increments the
    binding's generation and deletes its samples in the same batch; a pending or linked binding
    keeps its status. A snapshot is accepted only for a linked binding at the generation it names,
    for the same provider, source kind and integration (`source_mismatch`), and the same identity:
    its `accountKey` equals the identity the binding registered (none when it registered none), and
    the linked account's identity when that account has one (`identity_mismatch`), so a device the
    owner linked by hand can never report another subscription into the account. It must be newer
    than the last one stored (a retry is `stale` and changes nothing) and observed at most 300 s
    (`MAX_CLOCK_SKEW_SECONDS`) after the gateway received it (`skew`): a far-future observation
    would otherwise make every later report from that binding `stale` and win every merge. Five
    minutes absorbs ordinary clock drift between a device and the gateway without letting a
    reporter pin its figures. The write is guarded by a token the binding update sets, and that
    update re-checks the generation, link, provider, source kind, integration and identity, so a
    concurrent change between the read and the batch leaves the whole batch without effect. The
    account's plan follows its newest observation that names one: a snapshot sets it only when no
    other linked binding of the account has observed a plan later, so an older observation that
    arrives late does not overwrite a newer plan. Each binding keeps the time it last stated a plan
    (`plan_observed_at`) apart from its last observation, and `unknown` and `error` advance neither
    that time nor the plan, so a failed report can neither change the plan nor hold back a newer one
    from another device.
11. **Grants are stored, not yet enforced** (enforced since the
    [addendum](#addendum-grants-consent-and-revocation-75)). Granting the same access twice returns the existing
    grant; revoking keeps the row with its revocation time. Enforcing the owner, client and account
    intersection on every read, the scopes `subscriptions:read`, `:refresh`, `:manage` and
    `:diagnose`, and audit records belong to #75. The store's changes accept a `ChangeCommit`, so
    that slice commits durable audit evidence in the same batch.
12. **Behind a flag.** `SUBSCRIPTIONS_ENABLED` (off by default, needs the gateway module) is parsed
    now so later slices gate their routes, tools and discovery on it. While it is off nothing reads
    or writes the new tables.

## Rollback

The migration only creates tables and indexes; it alters, drops or rewrites nothing, so an older
build runs unchanged on the upgraded database and ignores the new tables, the same as every earlier
migration ([threat model](../threat-model.md)). Turning the feature off is unsetting
`SUBSCRIPTIONS_ENABLED`. An operator who wants the data gone after a rollback drops the five
`subscription_*` tables and deletes the `0029_subscriptions` row from `schema_migrations`; the next
start of a build that has the migration creates them again, empty.

## Rejected alternatives

- **One row per account and window, last writer wins.** Simpler, but a late or skewed device would
  overwrite a newer observation from another, and unlinking one device could not remove only its
  figures. Keeping each binding's latest sample and merging at read time costs one more row per
  device and keeps both properties.
- **Raw provider account ids or emails as the match key.** Matching would be trivial, but the
  gateway would then store personal identifiers it does not need. A keyed digest matches the same
  account across devices without revealing it.
- **A zod schema as the contract.** Convenient in TypeScript, but its error shapes do not map onto
  stable codes another language can reproduce. The hand-written validator and the fixtures are the
  contract; later slices can derive output schemas from the same types.
- **A versioned envelope with the owner inside.** It would let a reporter assert an owner, which the
  gateway would then have to check anyway; deriving the owner from the token removes the question.

## Open items

- Snapshot size enforcement at the transport and the device binding grant landed with #76
  ([addendum](#device-pairing-ingestion-and-refresh-76)); the read view's MCP and REST shapes,
  pagination and `maxAgeSeconds` landed with #77
  ([tools addendum](#addendum-mcp-tools-and-management-api-77)).
- Account deletion landed with #75 (addendum below). The removal of a last managed credential
  follows the epic's revocation sequence: since #79 the gateway may store an OpenCode Go key, off by
  default, and deleting the account deletes it in the same batch
  ([ADR 0029](0029-gateway-managed-opencode-go.md)).

Tests: [`snapshot-fixtures.test.ts`](../../packages/core/test/subscriptions/snapshot-fixtures.test.ts),
[`subscription-store.test.ts`](../../packages/core/test/subscriptions/subscription-store.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`modules.test.ts`](../../packages/core/test/modules.test.ts).

## Addendum: grants, consent and revocation (#75)

Decided on 2026-12-11 by the owner-directed autonomous run that implemented #75, within the epic's
boundaries. The scopes are advertised only with `SUBSCRIPTIONS_ENABLED`; the tools and routes that
call the service came with the [tools addendum](#addendum-mcp-tools-and-management-api-77) (#77),
the decision surface with #78.

1. **Four scopes, deny by default** ([`scopes.ts`](../../packages/core/src/auth/scopes.ts)).
   `subscriptions:read` (list granted accounts, read their stored quota), `subscriptions:refresh`
   (ask for a bounded refresh, #76), `subscriptions:diagnose` (binding and source health, #77) and
   `subscriptions:manage` (ask to connect a subscription; on a trusted surface, decide consent,
   link, unlink, delete). Adding them is a minor contract change. They are advertised in
   `scopes_supported` only with `SUBSCRIPTIONS_ENABLED`. Service and enterprise principals never
   hold any of them (their scope allowlists do not include them) and the service refuses those
   kinds again whatever their token says; `subscriptions:manage` is person only, so a delegated
   agent keeps read, refresh and diagnose but can never decide who sees the quota. None of them
   registers a tool, reaches an upstream or grants inference, shell or management rights.
2. **The owner, client and account intersection, in one service**
   ([`subscription-access.ts`](../../packages/core/src/subscriptions/subscription-access.ts)).
   Every surface calls it; none reads the store directly. A read, refresh or diagnosis needs the
   operation's scope and an active grant of that access to the token's `client_id` and session
   (`grant_id`) on that account of the token's subject. Without one the answer is `not_found`,
   identical for another owner's id, a missing id and an ungranted account, so a denial reveals
   nothing about the account. A `read` grant never stands in for `refresh` or `diagnose`.
3. **Consent through single-use, expiring intents** (migration `0031_subscription_intents`,
   [`subscription-intents.ts`](../../packages/core/src/subscriptions/subscription-intents.ts)).
   A client asks for exactly the access its token could use (the scope of each access asked for;
   `subscriptions:manage` as well to connect a new subscription). The intent is bound to the owner,
   the requesting client and session (the token's grant id), and optionally a device and a redirect
   target; it expires after 600 s, an owner holds at most 20 undecided ones and one client at most 5
   of those (so one client cannot block the others or the owner's own `connect`), and intents
   expired for a day are deleted when that owner asks again (nothing runs on the scheduled path).
   The redirect target is chosen by the requesting client, and the gateway cannot see the redirect
   URIs that client registered at the authorization server, so it accepts only `http` or `https`
   on a loopback host (a native client's local listener) or `https` on one of the gateway's own
   origins (its console or dashboard), without user info or fragment. **Rule for the decision
   surface (#78):** after the decision it may send the person only to a stored target that passes
   the same check again (`validRedirectUri`); it never redirects anywhere else, and a hosted client
   without a loopback listener follows its intent instead. Anything wider needs the client's
   registered redirect URIs from the authorization server first. Only the same owner, client and session
   can follow it. The owner decides it once: the decision and the grants commit in one batch, the
   grants guarded by the decision's own token, so a replay (`already_decided`), an expired intent
   (`expired`), a concurrent decision, an account deleted or a device unlinked in between grant
   nothing. An intent that names a device can be approved only while that device's binding is
   linked to the chosen account.
4. **Who may decide: a trusted surface, not the asking agent.** Deciding consent, linking,
   unlinking and deleting an account need a person (`user`) holding `subscriptions:manage` and
   none of `subscriptions:read`, `subscriptions:refresh`, `subscriptions:diagnose` or `mcp:invoke`
   (`separation_of_duties`, as [ADR 0005](0005-separation-of-duties.md) separates managing from
   invoking), from another client than the one that asked (`self_approval`). A token that can use
   quota access or invoke tools is an agent's token, so a client can never approve its own
   request with it. The dashboard (#78) and the console obtain such a token. The same surface is the
   only one that revokes another client's grants (item 5). **Residual risk, as in ADR 0005:** the
   rule identifies OAuth clients, not people. If the authorization server issues a
   `subscriptions:manage`-only token to an agent-controlled client, or the person authorizes two
   clients for one agent, that agent can approve its own request; the authorization server's side
   is [auth contract open item 12](../auth-contract.md#open-items)
   ([bestagentkits/ak-web#983](https://github.com/bestagentkits/ak-web/issues/983)). Hardening:
   the access service takes a list of decider client ids (`deciderClientIds`); when it is set,
   every decision, link, unlink, deletion and foreign revocation also needs the token's `client_id`
   to be one of them (`separation_of_duties` otherwise). The surfaces that wire the service (#77,
   #78) fill it with `CONSOLE_OAUTH_CLIENT_ID` and the dashboard's client id; since #76,
   `SUBSCRIPTIONS_ENABLED` is refused at startup without `CONSOLE_OAUTH_CLIENT_ID`, so it is never
   empty on a served instance. Pin only a confidential client, or a public client
   whose registered redirect URIs are all on the gateway's own `https` origins (such as
   `{resource origin}/console/callback`, never loopback): a public client id identifies a client
   without authenticating it, so under any other public client id any app can obtain a token. The
   console is a public client ([auth contract](../auth-contract.md)), so its pin holds only while its
   redirect URI stays on the gateway's origin.
5. **Revocation is immediate and scoped.** There is no cache between a grant and a read: every
   call reads the grant, so a revocation applies to the next call. Revoking one grant, revoking
   every grant of one client (client revocation), unlinking a binding (device removal: its samples
   go and its generation grows, so a late write is refused) and deleting an account are distinct
   operations that preserve unrelated grants. A client may give up its own grants with any
   subscription scope. Revoking another client's grant or grants needs the trusted decision surface
   of item 4; any other caller gets `not_found` for a grant id (identical for a missing one) and
   the decision gate's refusal for a client id, whichever client it names, so only that surface
   learns which clients hold grants or how many. Deleting an account, in one batch, unlinks its bindings,
   deletes its samples and pools, revokes its grants (rows kept with their revocation time), denies
   pending intents naming it and deletes the account. A later surface that caches anything keys it
   by owner, client, session and account and re-checks the grant.

   **Grants are bound to the session, not only the client.** Approving an intent grants the
   requesting client in the session the intent is bound to (the token's `grant_id`, or none for a
   token that names none), and every check matches both. The gateway verifies tokens offline, so a
   session revoked at the authorization server keeps working until its last access token expires
   (the issuer's lifetime; [auth contract revocation timing](../auth-contract.md#revocation-rotation-and-lifetime)),
   and then ends for good: signing in again starts a new session that holds no grant until the
   owner approves a new intent. Two sessions of one client (two machines) each need their own
   decision; client revocation at the gateway ends every session of that client at once.
6. **Audit.** Every change (intent creation, approval, denial, grant and client revocation, link,
   unlink, account deletion) commits with its durable audit record in the same batch, guarded so a
   record exists exactly when the change applied; when the record cannot be stored the change is
   not applied (`AuditWriteError`, `503 audit_unavailable` on the surfaces). Reads and refusals are
   recorded best effort as `gateway.subscription.read`, `list`, `refresh`, `diagnose`,
   `intent.read`, `intent.review` with outcome `allowed` or `denied` and the reason. Records carry
   ids, access kinds, counts and booleans only: never an alias, a redirect target, a session id, an
   identity digest or a figure.
7. **Store guards.** Link and unlink now set the binding's `last_write` to the change's own token
   and grants and revocations carry guards, so the durable record of a change that lost a race is
   never written.

Rollback: migration `0031_subscription_intents` creates a table and an index, adds
`subscription_grants.session_id` (`TEXT NOT NULL DEFAULT ''`) and replaces the grants' uniqueness
index with one that includes it. An older build ignores the table and the column, and a grant it
writes without a session gets `''`, deduplicated exactly as before. An operator who wants it gone
drops `subscription_intents` and deletes its `schema_migrations` row; the column and index can stay.

Tests: [`subscription-access.test.ts`](../../packages/core/test/subscriptions/subscription-access.test.ts).

## Device pairing, ingestion and refresh (#76)

Decided on 2026-12-11 by the owner-directed autonomous run that implemented #76, within the epic's
boundaries. Served at `/api/v1/subscriptions/devices` only with `SUBSCRIPTIONS_ENABLED`; with the
flag off every path there answers `404 subscriptions_disabled` without reading the token. The
contract is in [`openapi.yaml`](../openapi.yaml) (tag `subscription-devices`) and the
[auth contract](../auth-contract.md#subscriptions-subscriptions_enabled).

1. **A device reuses its signed-in identity, under its own scope.** The device authenticates with
   the person's own token on that device, the `ak` CLI's session: a `user` principal holding
   `subscriptions:report` (a delegated, service or enterprise token is refused). That scope is
   person only, never a default and never issued to a service client; the `ak` CLI asks for it
   alone, and every device route requires it instead of `subscriptions:manage`. A decider must not
   hold it (it joins `DECIDER_FORBIDDEN_SCOPES`), so the device's token, which runs where coding
   agents run, can never approve a consent intent or a pairing, link, unlink or revoke, pinned
   decider client or not. As defense in depth `SUBSCRIPTIONS_ENABLED` is refused at startup
   unless `CONSOLE_OAUTH_CLIENT_ID` is set, so every decision is pinned to the console's client.
   The authorization server registers the scope in
   [bestagentkits/ak-web#985](https://github.com/bestagentkits/ak-web/issues/985), a follow-up to
   [ak-web#983](https://github.com/bestagentkits/ak-web/issues/983). Rejected: keeping
   `subscriptions:manage` on the device and relying on the CLI token holding `mcp:invoke` (nothing
   requires it to), and only failing closed while no decider is pinned (one configuration mistake
   would reopen the gap). No new credential is minted, stored or shown: the device's identity is the owner, the OAuth
   client and the session (`grant_id`) of that token, so revoking the session at the authorization
   server, or signing in again, ends the device's writes once its tokens expire, as for quota grants.
   The device also names its own opaque, stable `deviceId` (`[A-Za-z0-9_-]`, never a host name or
   path) so two machines of one person stay two bindings.
2. **Pairing is person-approved under the consent rules** (since the
   [#226 addendum](#addendum-connect-on-request-226) the device's own request is that approval,
   and only a pairing that addendum leaves for the owner waits for the decision below)
   ([`device-grants.ts`](../../packages/core/src/subscriptions/device-grants.ts), migration
   `0032_subscription_devices`). The device asks (`POST /pairings`: device, provider, integration
   and its optional identity digest); the pairing is pending for 600 s, bound to owner, client and
   session, and a retry returns it; at most 20 undecided per owner and 5 per client. The owner
   decides it once on the trusted decision surface with exactly the gate of a consent intent
   (addendum item 4: `subscriptions:manage` without any quota scope, `subscriptions:report` or
   `mcp:invoke`, never the asking client, the pinned decider client `CONSOLE_OAUTH_CLIENT_ID`).
   Approving registers the binding and links it to the account the owner chooses, else to the
   account it is linked to or the account of the device's stable identity (created on first sight;
   a binding the owner unlinked earlier is linked again, because the approval is the owner's new
   decision); without either, the owner's first account of the provider is created for a device with
   no stable identity, and with one or more it is `account_required` (see the
   [addendum](#addendum-one-approval-connect-and-no-provider-credentials-224)). The registration, the link, the account
   creation and the activation are planned first and committed in one batch with the approval's
   durable audit record (which names the account and whether it was created), guarded by the
   pairing still pending and unexpired and the binding unchanged since it was read: a concurrent
   deny, revoke, expiry or binding change leaves binding, account and pairing exactly as they were.
   The batch revokes an earlier active grant of the same binding, so a binding has one writer (a
   re-login replaces its old session).
3. **The device grant is write-only.** It serves only its owner, client and session; every call
   re-reads it by the decoded path id under the token's subject, so any other caller gets
   `not_found`. It submits snapshots for its binding, reads its own status (grant state, binding
   status and generation, last observed and received times, the open refresh request), moves its
   binding when the device's signed-in provider account or integration changes (`PUT
   /grants/{id}/registration`, the store's identity-follow rule of decision 9; the generation
   grows, so writes prepared before are refused) and gives itself up (`DELETE /grants/{id}`, which
   revokes the grant and unlinks the binding in one batch with its durable record, so its figures
   go, and a failed call changes nothing and its retry does both). It never reads figures, accounts or grants and
   grants no scope or tool. The owner revokes a grant on the decision surface without touching the
   binding; unlinking stays its own decision.
4. **Ingestion validates before it stores.** The body is read up to 16 KiB and refused
   (`413 payload_too_large`) before it is read whole; it must pass the `subscriptions/v1` validator
   (`400 invalid_snapshot` with `snapshotError` `{code, pointer}`, never a value). An observation
   more than a day old is refused (`422 snapshot_too_old`: the longest freshness window a reader can
   ask for is a day, so it would read stale under every window), one more than 300 s ahead
   `422 clock_skew`; both answer `serverTime` so a device can correct its clock. The store's checks
   follow (decision 10): the binding linked (`device_not_linked`, the code #77's surfaces use too), the generation named in
   `?generation=` (`generation_mismatch`, answering the current one), provider, source and identity
   (`*_mismatch`), and newer than the last stored. A retry of the stored observation (same generation,
   observation time and reporter) answers `200` with `duplicate: true` and changes nothing, checked
   before the pacing, so a device that lost an answer can stop even within the pacing interval; an
   older one is `409 stale_snapshot`. `error` and `unknown` keep the last good figures (decision 7).
   Submissions are paced at one per 5 s per grant (`429` with `Retry-After`) instead of the
   `api_mutation` budget, because a collector's periodic sync is not a management change. Accepted
   snapshots are not audited one by one (the binding's last status and times record them); refusals
   of an own active grant are, best effort, after the pacing, and refusals of an unknown or inactive
   grant id and the device and decider gates' refusals (`insufficient_scope`,
   `principal_not_allowed`, `separation_of_duties`) at most once per caller, refusal and minute (the
   rate limiter's `firstInWindow`), so a token cannot flood the audit trail.
5. **Refresh is bounded and outbound** ([`refresh.ts`](../../packages/core/src/subscriptions/refresh.ts)).
   `requestRefresh` checks `authorizeAccount(..., 'refresh')` and then calls the exported core
   `openRefreshRequest(db, owner, accountId, now)`, which re-checks nothing, so #77's refresh port
   calls the core after its own `authorizeAccount`. An account with no linked binding gets no row
   and answers `unsupported` (`devices.linked` 0). Otherwise an account holds one refresh row: a
   request is open for 120 s and asking again meanwhile returns it (`coalesced`); the next may be
   made 60 s after an answered request was made, and after an unanswered one closes the next waits
   60 s from the close, doubling for each request in a row that no device answered, up to 960 s
   (`retryAfterSeconds`); an answer resets the count.
   The gateway never connects to a device: a paired device polls its status every 60 s
   (`pollAfterSeconds`) and sees the open request it has not answered, observes through its own
   official integration and submits an ordinary snapshot, which fulfils it. A device that polled
   within 180 s counts as online; with none the request is still queued but answered `offline`, and
   the caller reads the stored figures (`stale`, `expired` or `unknown`): the epic's offline fallback.
   A read never triggers a refresh, and a refresh never waits for a device or calls a provider.
6. **Bounds.** Every statement binds the owner and at most 20 values; a submission is one read,
   one pacing write, the store's two reads and one batch; a poll at most three reads and one write
   every 30 s; a refresh at most five queries after the grant check. Nothing runs on the scheduled path.
7. **One identity key per owner, issued by the gateway** (#124,
   [`device-grants.ts`](../../packages/core/src/subscriptions/device-grants.ts) `getIdentitySalt`,
   migration `0033_subscription_identity_salts`). A per-install key gave the same provider account a
   different `accountKey` on each of the owner's devices, so the gateway could not count it once and
   `identity_mismatch` blocked linking them by hand. `GET /identity-salt` answers the owner's
   identity salt to the device gate (a person with `subscriptions:report`, `Cache-Control:
   no-store`): 256 random bits from `crypto.getRandomValues`, unpadded base64url, created on the
   owner's first call by an insert-if-absent so concurrent first calls answer the same salt, and the
   same on every later call and device. Collectors compute `accountKey` = `akd1_` + unpadded
   base64url(HMAC-SHA-256(key = the 32 bytes the salt decodes to, message = UTF-8 of provider ‖ 0x00
   ‖ providerAccountId)), so every device of one owner derives the same key and two owners never
   share one. The salt is stored owner-scoped and returned by no other route or scope; its creation
   commits with a durable audit record that names the row (`ss_` id) and never the salt; reads are
   not recorded, and gate refusals go through the same once-per-minute limit as item 4.
   Trade-off: the gateway holds the key, so it can confirm a guessed provider account id for that
   owner, but it never reverses a key; provider account ids are opaque identifiers, not secrets,
   and the quota they label is already the owner's data on the gateway. The salt is stored
   unsealed on purpose: it authorizes nothing (submitting still needs a device grant), the gateway
   must read it on every call anyway, and sealing it would protect only against a reader of the
   database who can already see the keys it produces. Rotating the salt is out of
   scope and would relink nothing by itself: every device's key changes, so the owner re-registers
   each device. No owner-wide purge of a person exists yet (account deletion is per provider
   account, and the idle-tenant purge covers service clients only, which never get a salt), so the
   salt has no purge path; one that is added must include it. Rejected: deriving the key from the
   AgentKit subject (every token holder knows it, so anyone could compute another owner's keys) and
   syncing a per-owner secret through ak-vault (a much larger change that needs vault enrollment on
   every device).

Rejected alternatives: a separate device secret (it would be a new long-lived credential to mint,
store and rotate, outside the session revocation the authorization server already provides); the
gateway pushing refreshes to devices (an inbound connection into a person's machine); auditing every
accepted snapshot (a periodic collector would dominate the audit trail without adding evidence the
binding's status does not hold).

Rollback: migration `0032_subscription_devices` creates two tables and two indexes and changes no
existing one, so an older build ignores them. An operator who wants them gone drops
`subscription_device_grants` and `subscription_refresh_requests` and deletes the migration's
`schema_migrations` row. Migration `0033_subscription_identity_salts` creates one table and changes no
existing one; dropping it and its `schema_migrations` row gives every owner a new salt on the next
call, so every device's `accountKey` changes and each device must be registered again.

Gaps: only `CONSOLE_OAUTH_CLIENT_ID` is a pinned decider; #78 made the console the decision
surface instead of pinning a separate dashboard client, which does not exist; the authorization server does not issue `subscriptions:report` yet (ak-web#985); deleting an account leaves its refresh row, which nothing reads once the account is gone;
direct gateway reads (`sourceKind: gateway`) came with #79 as an owner-triggered, off-by-default OpenCode Go source ([ADR 0029](0029-gateway-managed-opencode-go.md)); a granted client's refresh still asks devices only.

Tests: [`device-grants.test.ts`](../../packages/core/test/subscriptions/device-grants.test.ts),
[`gateway-subscription-devices.test.ts`](../../packages/core/test/gateway/gateway-subscription-devices.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).

## Addendum: MCP tools and management API (#77)

Decided on 2026-12-11 by the owner-directed autonomous run that implemented #77, within the epic's
boundaries. Sources: [`subscription-tools.ts`](../../packages/core/src/modules/gateway/subscription-tools.ts),
[`rest-subscriptions.ts`](../../packages/core/src/modules/gateway/rest-subscriptions.ts) and
[`subscription-surface.ts`](../../packages/core/src/modules/gateway/subscription-surface.ts), which
both share; the contract is the [auth contract](../auth-contract.md#subscriptions-subscriptions_enabled)
and [`openapi.yaml`](../openapi.yaml) (tag `subscriptions`).

1. **Six tools, one REST twin each, one service.** `subscription_list`, `subscription_usage`,
   `subscription_refresh`, `subscription_diagnose`, `subscription_connect` and
   `subscription_disconnect`, and `/api/v1/subscriptions` (list, `usage`, `refresh`,
   `{accountId}/diagnosis`, `intents`, `intents/{intentId}`, `{accountId}/disconnect`). Both run
   the same operations, which call only `subscription-access.ts`; no surface reads the store.
   Inputs are validated by one set of zod schemas, so a query, a body and a tool argument accept
   exactly the same values.
2. **Gated discovery.** With the flag off no tool is registered and every route answers
   `404 subscriptions_disabled` without reading the token. With it on, each tool is registered per
   request only for a caller holding its scope (`read`: list and usage; `refresh`; `diagnose`;
   `manage`: disconnect; any of them: connect), so the capability document lists each tool with its
   scope. The routes are mounted ahead of the management API, after the device routes of #76, with
   their own gate: a bearer token for this resource, no `mcp:manage`, and holding `mcp:invoke`
   refuses nothing, because asking the owner is how an agent reaches them and every decision stays
   on the trusted surface. The POST routes (`refresh`, `intents`, `{accountId}/disconnect`) count
   against the owner's `api_mutation` limit like every other change route.
3. **Reads are cached reads.** `subscription_usage` reads stored snapshots only, for up to 10 named
   accounts or a page of the granted ones (`limit` 1 to 10, `offset`, `nextOffset`; not both),
   with `maxAgeSeconds` 1 to 86400 (default 600) and optional `groups` and `workspace` filters
   applied to the service's answer. `subscription_list` pages up to 100. Each account costs four
   queries (grant, account, samples, audit), so a full call with the token check and the gateway
   load stays under the 50 D1 queries of one Workers Free invocation; a statement-counting test
   holds both usage and refresh to that budget at their caps.
4. **Partial failures.** A multi-account call answers each account it cannot serve in `errors`
   (`not_found`, `internal_error`, or another refusal of that account alone such as `conflict`)
   next to the others' results; a refusal of the caller (`subscriptions_disabled`,
   `principal_not_allowed`, `insufficient_scope`, `invalid_request`) answers the whole call, as
   does `refresh_unavailable`. Every service refusal maps to one public code and
   HTTP status (`SUBSCRIPTION_ERRORS`, listed in `API_ERROR_CODES` and the auth contract), and
   `AuditWriteError` to `503 audit_unavailable` (a tool error of that code on MCP).
5. **Refresh goes through a port.** `subscription_refresh` covers at most 5 accounts, authorizes
   each with `authorizeAccount(..., 'refresh')` and then calls `SubscriptionRefreshPort`
   ([`refresh-port.ts`](../../packages/core/src/subscriptions/refresh-port.ts)). With the flag on
   the gateway context always holds one: #76's device refresh (`refreshPort` in
   [`refresh.ts`](../../packages/core/src/subscriptions/refresh.ts)) unless the host's
   `subscriptionRefresh` option supplies another. It calls the core `openRefreshRequest`, which
   authorizes nothing again, and maps its answer: no linked binding is `unsupported` with no row
   written; a new request is `requested`, or `offline` (with `retryAfterSeconds`) when no paired
   device polled recently; an open or answered request returned again is `coalesced`; one that
   closed unanswered while its backoff runs is `rate_limited` (with `retryAfterSeconds`); a
   `conflict` throws and becomes that account's `internal_error`. A host without a port answers
   the whole call `refresh_unavailable`. Never figures, never a wait for a device.
6. **Manage calls only ask.** `subscription_connect` creates a `grant` intent (or `connect`, with
   `subscriptions:manage`) and `subscription_disconnect` a new `disconnect` intent; neither changes
   anything until the owner decides on the trusted page `{origin}/console/subscriptions/intents/{intentId}`
   (`confirmationUrl`, served by #78). A 2026-07-28 client that declares URL elicitation gets an
   `input_required` result with one URL elicitation (`confirmation`) and a `requestState` sealed
   by the keyring to the owner and naming the tool and intent; its retry follows the intent through
   `getAccessRequest` (so only the same client and session can), asks again while it is pending
   unless the person declined in the client, and answers the decision once made. Every other client
   gets the intent and `confirmationUrl` to open in a browser and follows with `intentId` (or
   `GET /subscriptions/intents/{intentId}`). `confirmationUrl` is null once the intent is decided.
7. **Disconnect is a consent intent too.** `requestDisconnect` creates a `disconnect` intent that
   names one of the owner's accounts, asks for no access and has the same expiry, caps and
   binding as any intent (`requestAccess` refuses that kind). Only a person (`user`) asks, and only
   for an account on which its client and session hold a grant of any access: any other id is the
   same `not_found` as a missing one, so the request reveals nothing, not even the provider, about
   an account the client was never granted. Approving it on the trusted surface commits the
   decision and then deletes the account as `deleteSubscriptionAccount` does, each batch with its
   own durable record (`consent.approve`, then `account.delete` naming the intent); it writes no
   grant. If the deletion's batch fails, the decision stands and the service throws
   `DisconnectIncompleteError` (an `AuditWriteError` with `applied` true); approving the same
   intent again finds it approved with its account in place and finishes the deletion, and once
   the account is gone a repeat answers `already_decided`. Rejected: one batch for the decision and
   the deletion, which would fold the deletion's own record into the decision's.
8. **Wiring.** `deciderClientIds` is `CONSOLE_OAUTH_CLIENT_ID`, which `SUBSCRIPTIONS_ENABLED`
   requires at startup (#76), so no deployment with the flag on decides by the token-shape rule
   alone: a manage-only token of any other client, the `ak` CLI's included, is
   `separation_of_duties`. No separate dashboard client exists yet. `gatewayOrigins` is the origin
   of `MCP_RESOURCE_URL`, so an intent may carry a redirect target on this gateway's own `https`
   origin or a loopback address.

What #78 builds on this: the console page at `/console/subscriptions/intents/{intentId}`, which
reviews (`reviewAccessRequest`) and decides (`decideAccessRequest`) an intent of any kind, shows
the requesting client, the access asked for and, for `disconnect`, what deletion removes, then
redirects only to a stored target that passes `validRedirectUri` again; plus the decider REST
routes the console proxies (review, decide, link, unlink, delete, revoke) and their entries in
`CONSOLE_CHANGES`.

Gaps: closed by #78 (below), which serves the console page at `confirmationUrl` and the decider
routes; a build of #77 without #78 creates intents that expire undecided.

Rollback: nothing migrates. Turning the flag off removes every tool and route. An older build reads
a stored `disconnect` intent as an intent asking for no access: deciding it there grants nothing and
deletes nothing, and a pending one expires.

Tests: [`gateway-subscriptions.test.ts`](../../packages/core/test/gateway/gateway-subscriptions.test.ts),
[`subscription-access.test.ts`](../../packages/core/test/subscriptions/subscription-access.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts).

## Addendum: owner console and quota view (#78)

Decided on 2026-12-11 by the owner-directed autonomous run that implemented #78, within the epic's
boundaries. Sources: [`owner-view.ts`](../../packages/core/src/subscriptions/owner-view.ts),
[`rest-subscription-owner.ts`](../../packages/core/src/modules/gateway/rest-subscription-owner.ts),
[`console/routes.ts`](../../packages/core/src/console/routes.ts), the console's subscription pages
under [`packages/console/src/app/pages/`](../../packages/console/src/app/pages/), and the
`subscriptions` view in [`app-views.ts`](../../packages/core/src/apps/app-views.ts).

1. **The owner reads without a grant, behind the decider gate.** Grants exist so the owner can
   share quota with a client; the owner's own view needs none. Every owner route therefore passes
   the same gate as deciding (a person with `subscriptions:manage`, none of the quota scopes,
   `subscriptions:report` or `mcp:invoke`, through the pinned console client) on every call, and
   never consults a grant. An agent's or device's token, or any other client's, cannot reach it, so
   this adds no read path for agents. Reads are stored snapshots only.
2. **One gate, two services.** The owner routes call the access service's existing operations
   (review, decide, link, unlink, delete, revoke) and add only reads; the service still owns every
   rule. Pairing decisions stay on #76's device routes, which already pass the same gate, and the
   console replays them.
3. **`continueUrl` is checked twice.** After a decision the route returns the intent's stored
   redirect target only if `validRedirectUri` still accepts it, and the page checks it again
   (loopback, or `https` on the console's own origin, no credentials or fragment) before sending
   the person there. Anything else leaves the person on the page.
4. **Disconnect is resumable, and says so.** An approved disconnect whose deletion failed after the
   decision committed answers `503 disconnect_incomplete` (the decision stands); the page says to
   approve again, which finishes it. That state survives a reload: the intent review reports
   `unfinishedDisconnect` while the approved disconnect's account still exists, the page then offers
   **Finish disconnect**, and the owner's intent list keeps such an intent until it is finished, so
   the deletion is written with the intent's own `account.delete` record. Every destructive action (approve disconnect, delete account,
   unlink, revoke every grant of a client, revoke a pairing) opens a confirmation that names what
   goes and needs the typed word `delete`.
5. **The console asks for `subscriptions:manage` only with the flag on.** Never a quota scope,
   `subscriptions:report` or `mcp:invoke`, so the console session is a decider by construction. A
   session holding only `subscriptions:manage` may sign in when the flag is on. A sealed `return_to`
   carries a consent link through sign-in, limited to console page paths.
6. **The proxy gains `DELETE`.** `CONSOLE_CHANGES` lists the owner changes with the body fields each
   may carry, and `DELETE /subscriptions/devices/pairings/{id}` as the only `DELETE`.
7. **MCP Apps quota view.** `ui://agentkit-mcp/subscriptions` renders `subscription_usage` and
   `subscription_list` for a holder of `subscriptions:read` ([ADR 0024](0024-gateway-owned-mcp-apps.md)):
   remaining percentage (or `unknown`), reset in the reader's local time, freshness and reporters.
   It decides nothing and calls only those read tools.
8. **Query budget.** A usage page holds at most 10 accounts at two queries each; an account page is
   five queries; list pages are single statements of at most 100 rows; nothing runs on the
   scheduled path.

Gaps: tool-call approvals still decide on the authorization server's page, not here; the console
has no browser end-to-end test of the subscription pages (unit tests cover their helpers and the
routes they call).

Rollback: nothing migrates. An older build drops the owner routes, the console pages and the view;
intents again expire undecided.

Tests: [`gateway-subscription-owner.test.ts`](../../packages/core/test/gateway/gateway-subscription-owner.test.ts),
[`console-sso.test.ts`](../../packages/core/test/console/console-sso.test.ts),
[`console-routes.test.ts`](../../packages/core/test/console/console-routes.test.ts),
[`mcp-apps.test.ts`](../../packages/core/test/apps/mcp-apps.test.ts),
[`subscriptions.test.ts`](../../packages/console/test/subscriptions.test.ts).

## Addendum: quota history, alerts and privacy controls (#80)

Decided on 2026-12-11 by the owner-directed autonomous run that implemented #80, within the epic's
boundaries. Sources: [`history-store.ts`](../../packages/core/src/subscriptions/history-store.ts),
[`quota-alerts.ts`](../../packages/core/src/subscriptions/quota-alerts.ts),
[`owner-history.ts`](../../packages/core/src/subscriptions/owner-history.ts),
[`rest-subscription-history.ts`](../../packages/core/src/modules/gateway/rest-subscription-history.ts)
and the console's [`subscription-history.tsx`](../../packages/console/src/app/pages/subscription-history.tsx);
migration `0034_subscription_history`.

1. **Owner only, through the decider gate; no new scope or tool.** History, alerts and cost are
   read and changed only on the owner surface (`/api/v1/subscriptions/owner/history/*`,
   `/owner/accounts/{accountId}/history`, `/owner/accounts/{accountId}/cost`, `/owner/alerts`), each
   passing the decider gate of the #78 addendum on every call. Rejected: a new read scope or
   reusing `subscriptions:read` or `observability:read`. A quota grant answers "how much is left
   now" for one client; a history of when an owner works and when quota runs out is more revealing
   than that, and an `observability:read` caller must never see per-owner activity times. Adding a
   read scope later is a minor contract change with its own consent; nothing here forecloses it.
2. **Opt-in per owner, default off.** One settings row per owner; its absence means history and
   alerts are off. While history is off nothing is written; turning it off deletes every stored
   sample, and turning alerts off deletes every alert, in the same batch as the change and its
   durable record (`gateway.subscription.history.settings`, booleans and numbers only).
3. **Bounded, allowlisted history.** A snapshot accepted on the device route adds, in one batch
   after it is stored and only while the owner's setting is on (checked inside the statement), one
   sample per pool window: account id (gateway-assigned), workspace, group, window kind and
   duration, used and remaining percentages, window status, source kind, the window's reset time
   (its period) and the 15-minute bucket the observation fell in. Never a binding or device id, an
   integration, an identity digest or the exact observation time. At most 16 windows of a snapshot
   are kept. The period is the reset time rounded to the minute, and a write snaps it to the
   window's latest stored period when the two are within 90 seconds, so a reset time an integration
   derives from "resets in N seconds" and reports a second apart names one period, even near `:30`
   s, where rounding alone would split it. The key is the
   window, bucket and period with `INSERT OR IGNORE`, so a pool several devices report counts once, a retry adds
   nothing, and a reset inside a bucket keeps both the last reading before it and the first after
   it. `unknown` and `error` reports add nothing (they observed nothing); unknown figures stay null.
   A failed history write is logged and never refuses the submission: the figures are stored.
4. **Retention on the write path and on reads, never scheduled.** Retention is 1 to 90 days
   (default 30), and no row cap cuts it short. The prune runs only on writes: a write that added
   a sample (at most once per bucket and window) is followed by a prune of up to 500 of the owner's
   samples older than the retention through the `(owner, bucket_at)` index; a write that added
   nothing prunes nothing. Reads ignore rows older than the retention, so an owner whose devices
   stop reporting keeps expired samples at rest, unread, until the next write, a settings change or
   a deletion removes them. Shortening the retention deletes what falls outside at once. A read
   answers the whole period asked for: up to 240 buckets (two and a half days) every bucket, a
   longer period at a coarser `stepSeconds`, grouped in SQL so it returns the latest reading of
   each step and period, at most 7680 rows. The rows it scans are not capped: a 90-day read scans
   every sample in range, about 8.6k per window (about 26k for a three-window account), which D1
   bills as rows read; acceptable for an on-demand owner read. Rejected: a per-account row
   cap, which a device polling every minute fills in weeks, cutting the retention short, and whose
   offset prune scans the cap on every submission. Deletion: the owner deletes
   one account's history or all of it (`/owner/history/delete`, durable record
   `gateway.subscription.history.delete`), and deleting an account deletes its history, alerts and
   cost in the account's own batch.
5. **Three sources, never mixed.** An account's history answer carries `providerReported` (the
   bucketed windows), `subscriptionCost` (what the owner said they pay: amount, ISO 4217 currency,
   `monthly` or `yearly`, entered on the console; never derived from usage, never a provider bill,
   never in an audit record) and `localEstimate`, which is always unavailable because
   `subscriptions/v1` carries no local estimate. A later snapshot version that reports one adds it
   there, beside the others, not into them.
6. **Deduplicated alerts with recovery, evaluated on read.** While alerts are on, reading
   `/owner/alerts` evaluates four rules against stored state, modelled on the #63 Attention Inbox:
   `low_quota` (a window that has not reset at or below the owner's threshold, 1 to 50, default
   10), `window_reset` (such a window whose reset time has passed, so its figures no longer apply),
   `stale_device` (a linked binding with no reading for 24 hours) and `reconnect_needed` (a linked
   binding whose last report was `error` or `unknown`). Windows are merged across devices first,
   so one window raises one alert. One row per fingerprint: it opens and resolves when the
   condition ends, as `reset` when a low window's period ended, `removed` when the binding of a
   `stale_device` or `reconnect_needed` row is no longer linked, `recovered` otherwise. A return
   after `recovered` within the same period re-opens the row and counts `reopenCount`; after
   `reset` or `removed`, and for a window low again in a new period (also after `recovered`), the row
   starts afresh (new first-seen time, no return counted), since a new period or a new link is not
   a return. Opening, re-opening and refreshing a row set its account to the binding's current
   one. An evaluation reads at most 100 bindings and 1024 samples and never resolves a rule whose
   input was cut, writes at most 30 rows, keeps at most 100 open and 100 resolved alerts and prunes
   resolved ones after 30 days. Because the read writes, it evaluates at most once a minute per
   owner (`alerts_evaluated_at`, cleared by a settings change); a read in between lists what is
   stored.
   Alert times are cut to the minute. Nothing is evaluated on the scheduled path and nothing is
   sent anywhere; outbound alert delivery would reuse #63's signed webhooks in a later slice.
7. **Bounds.** Every statement binds the owner and at most 20 values; a submission adds one
   statement, and a second (the prune) only when it added a sample; an alert read is the gate,
   four reads, one batch, one page read and a best-effort audit record; a history read is four
   queries and a best-effort audit record. A statement-counting test holds an alert read at its
   most writes (more low accounts than one evaluation may write) and a history read inside the 50
   D1 queries of one Workers Free invocation.

Gaps: no outbound notification of alerts (only the console shows them); alerts are evaluated only
when the owner opens the console, at most once a minute, so a condition that comes and goes between
two evaluations leaves no trace; history buckets keep the first reading of a bucket, not the newest; there is no export of
the history.

Rollback: migration `0034_subscription_history` creates four tables and three indexes and changes
no existing one, so an older build ignores them; its account deletion then leaves an account's
history, alerts and cost rows behind, which nothing reads. An operator who wants them gone drops
`subscription_history_settings`, `subscription_history_samples`, `subscription_alerts` and
`subscription_costs` and deletes the migration's `schema_migrations` row.

Tests: [`subscription-history.test.ts`](../../packages/core/test/subscriptions/subscription-history.test.ts),
[`gateway-subscription-history.test.ts`](../../packages/core/test/gateway/gateway-subscription-history.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts),
[`subscriptions.test.ts`](../../packages/console/test/subscriptions.test.ts).

## Addendum: one-approval connect and no provider credentials (#224)

Decided on 2026-12-18 by an owner-directed autonomous run, after the owner asked for the gateway to
track Claude, Codex, Antigravity and OpenCode Go and for "auth sync" from a local machine.

1. **Provider credentials never leave the device.** Syncing means syncing the AgentKit side: the
   device signs in to the gateway once with `subscriptions:report` and keeps sending normalized
   `subscriptions/v1` snapshots, while the OAuth tokens and keys stay in the official CLIs' stores.
   Anthropic says Claude Free, Pro and Max OAuth tokens are only for Claude Code and Claude.ai
   (Legal and compliance documentation, February 2026); Google's Antigravity FAQ forbids its sign-in
   in third-party tools and accounts were suspended for it; OpenCode's terms forbid handing a key to
   a third party without written approval (ADR 0029). A gateway holding them would risk each owner's
   subscription and turn a gateway compromise from leaked quota figures into inference access. The
   self-hosted OpenCode Go source of ADR 0029 stays the only gateway-held credential.
2. **A first device without a stable identity links itself.** agy and OpenCode Go report no account
   id, so their pairings used to dead-end on `account_required` until the owner created an account
   by hand. Approving such a pairing now creates the owner's first account of that provider
   (`identity: manual`, guarded in the batch by no account of that provider existing). With one or
   more accounts the owner still chooses, because the gateway cannot tell which subscription the
   device is signed in to; the console preselects the only one.
3. **One visit per device.** The console's pairing page offers the same device's other pending
   pairings in one "Approve all" action. Each is still its own decision with its own audit record;
   one that needs an account choice stays pending with a link to its page. Since the
   [#226 addendum](#addendum-connect-on-request-226) a pairing is pending only when it needs the
   owner (that choice, a binding the owner unlinked, another client's binding, or a cap), so the
   page and this action serve those alone.
4. **Keeping figures fresh is the device's job.** The CLI connects every readable provider with
   `ak subscriptions connect --all --gateway`, and the desktop app and `ak config` dashboard run the
   same bounded, paced sync after each usage read (bestagentkits/agentkit#4678). With every device
   off, the gateway keeps the last figures, which read as `stale` and then `expired`.

## Addendum: connect on request (#226)

Decided on 2026-12-18 by the owner, as a follow-up of #224: running `ak subscriptions connect` is
the decision, and asking for a second approval on the console is friction that breaks the flow.
This supersedes the approval step of device section item 2 for the pairings it covers; the consent
rules for MCP clients' read grants are unchanged.

1. **A pairing the device asks for is connected at once**
   ([`device-grants.ts`](../../packages/core/src/subscriptions/device-grants.ts) `autoConnect`, on
   whenever the gateway serves subscriptions). The device's token is the person's own sign-in with
   `subscriptions:report`, obtained with a device code the person confirmed in their own browser,
   so the request is the owner's decision. The pairing links to the account of the device's stable
   identity, else to the binding's account, else to the owner's first account of the provider
   (created), else to their only one. The link, account creation and activation are the same planned
   batch an approval commits (item 2: applied only while the pairing is pending and the binding as
   read; it revokes an earlier active grant of the binding, so a binding keeps one writer), with its
   own durable audit record `gateway.subscription.device.connect` by the device's principal, after
   the pairing's own `gateway.subscription.device.pair` record.
2. **What waits for the owner.** A connect is left pending for the console, through the same
   decider gate as before (`self_approval`, the pinned decider client, separation of duties), when:
   a device without a stable identity (agy, OpenCode Go) has several accounts of the provider to
   choose from, because the gateway cannot tell which subscription it reports for; the owner
   unlinked the binding (item 4); another client holds the binding's active grant (item 5); or it
   would create past a cap (item 6). A connect left pending, or lost twice to a concurrent change,
   records no refusal, so a device asking again cannot fill the audit trail. Asking again for a
   pending pairing tries the connect again; nothing else re-checks it.
3. **The boundary stays.** The grant is still write-only quota reporting (no inference, shell, tool
   or read access), every connect has its durable record, and the owner revokes any device on the
   console. Risk accepted: a stolen `subscriptions:report` token can report fake quota figures for
   its owner until revoked, the same reach it had after one approval. The CLI side (no "approve in
   the console" step in `connect` output) is bestagentkits/agentkit#4681.
4. **The owner's unlink wins, a device's own disconnect does not bind it.** A device asking again
   never relinks a binding the owner unlinked (by hand or by deleting its account): that pairing
   stays pending until the owner decides it on the console. The check is part of the plan's read
   of the binding (`planDeviceLink` with `respectUnlinked`), so the batch's generation
   precondition also refuses an unlink that lands between the read and the commit. When the device
   itself disconnects (`ak subscriptions disconnect`), its binding goes back to `pending` (no
   account, samples deleted, generation grown) instead of `unlinked`, in the same batch as the
   grant's revocation: the person ran that command, so running `connect` later on that device
   connects it again at once. This reuses the existing status instead of recording who unlinked: a
   `pending` binding already means "linked to no account, the owner may link it", every reader
   (alerts and history read `linked` only; the console lists it with a Link action) treats it as
   not linked, and an owner unlink of a pending binding still makes it `unlinked`. A binding the
   owner already unlinked stays `unlinked` when its device disconnects.
5. **No takeover across clients.** The device's request replaces an active grant of the binding
   only when that grant belongs to the same client (the same `ak` CLI signed in again, in a new
   session). When another client's grant writes for the binding, the pairing stays pending, so a
   second client that learned a `deviceId` cannot cut the owner's device off without a decision;
   the owner may still approve it on the console, which replaces the earlier grant. The batch
   applies only while the binding's active grants are exactly those it read, so a grant another
   client gains concurrently is never replaced.
6. **Caps on what a device's request creates.** It creates a binding only while the owner holds
   fewer than 64 (`MAX_AUTO_CONNECT_BINDINGS`) and an account only while they hold fewer than 16 of
   the provider (`MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER`). Each cap is read when planning and
   repeated as a precondition of the batch. Past a cap the pairing waits, quietly, for the owner,
   whose approval is not capped. A device of an existing binding or of an identity that already has
   its account still connects. The pending-pairing caps (20 per owner, 5 per client) still bound
   what waits.
7. **The audit record names what it replaced.** The `device.connect` and `device.approve` records
   carry `replacedGrantId`, the earlier active grant of the binding that the batch revoked, or
   null, so a replacement is visible in the trail.
8. **A lost race is planned again once.** A connect whose batch loses to a concurrent change (for
   example two first devices of a provider creating the owner's first account at once) is planned
   again once: the loser then links to the account the winner created, instead of waiting for the
   console.
