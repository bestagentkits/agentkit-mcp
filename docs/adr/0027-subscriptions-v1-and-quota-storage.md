# ADR 0027: `subscriptions/v1` snapshots and quota storage

Status: accepted for the first slice (#74 of epic #73). The decisions below were made on 2026-12-11
by the owner-directed autonomous run that implemented #74, within the epic's stated boundaries; the
owner may revise them before grants (#75), ingestion (#76) or tools (#77) build on them. Nothing is
served yet: no route, MCP tool, resource or scope exists, and `SUBSCRIPTIONS_ENABLED` is off by
default.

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
   never the id itself. Every id the gateway assigns is a kind prefix and 128 random bits.
5. **A fail-closed validator with stable codes.** The validator is hand-written and checks in a
   fixed order (size, JSON, schema version, then each object's unknown, missing and invalid members,
   then the cross-member rules), so the TypeScript gateway and the Go collector reach the same
   refusal code and JSON Pointer. A refusal names the member, never its value. Snapshots are capped
   at 16 KiB, 32 pools and 8 windows per pool.
6. **Published cross-language fixtures.** [`docs/conformance/subscriptions/v1/`](../conformance/subscriptions/v1/)
   is the source the Go collector copies byte for byte, as this repository copies the SkillX
   vectors. It covers weekly-only windows, multiple model groups, a true zero, unknown quota, an
   unsupported provider, workspace pools, gateway sources, 31 refusals and three merge cases,
   including one pool reported by three devices that counts once.
7. **One pool, many reporters, newest observation wins.** A pool is identified by account,
   workspace and group, and a window by kind and duration. Each binding's latest sample is kept per
   window; a read merges them so each window shows its newest observation (ties: later receipt, then
   smaller binding id) with its provenance (`sourceKind`, `integration`, `bindingId`, `observedAt`,
   `receivedAt`) and `reporters` counts the distinct bindings. Freshness is computed at read time:
   `expired` once `resetAt` has passed, `stale` past the maximum age (600 s unless the caller asks
   otherwise), else `fresh`. Figures are kept as observed; freshness tells the reader whether to
   trust them. A read never triggers a refresh.
8. **Storage: migration `0029_subscriptions`** ([`sql.ts`](../../packages/core/src/store/sql.ts),
   [`subscription-store.ts`](../../packages/core/src/subscriptions/subscription-store.ts)). Five
   tables, each keyed by `owner` first: `subscription_accounts` (provider, optional identity digest,
   alias, plan), `subscription_bindings` (one per owner, device and provider: integration, source
   kind, account, status, generation and the last accepted observation), `subscription_pools`,
   `subscription_window_samples` (one row per pool, binding and window) and `subscription_grants`
   (account, client, `read`, `refresh` or `diagnose`, revocation time). Every statement binds the
   owner, so another owner's id reads as not found. Lists travel as one JSON parameter through
   `json_each`, so no statement binds more than 12 values whatever the snapshot holds (D1 refuses
   over 100), and a snapshot write is two reads and one batch of five statements. Nothing runs on the scheduled path.
9. **Linking.** A binding whose reporter sends a stable identity digest is linked to the owner's
   account for that identity, created on first sight; a device whose signed-in account changes moves
   to the other account. Without one the binding stays `pending` until the owner links it by hand to
   an account they created. The owner's decisions win: an unlinked binding stays unlinked, a manual
   link survives a later identity, and a manual link to an account of a different stable identity is
   refused (`identity_mismatch`).
10. **Generations refuse late writes.** Every link, relink and unlink increments the binding's
    generation and deletes its samples in the same batch. A snapshot is accepted only for a linked
    binding at the generation it names, for the same provider, source kind and identity, and only
    when it is newer than the last one stored (a retry is `stale` and changes nothing). The write is
    guarded by a token the binding update sets, so a concurrent write cannot interleave.
11. **Grants are stored, not yet enforced.** Granting the same access twice returns the existing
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

- Clock skew bounds, snapshot size enforcement at the transport and the device binding grant are
  #76's; the read view's MCP and REST shapes, pagination and `max_age_seconds` are #77's.
- Account deletion and the removal of a last managed credential follow the epic's revocation
  sequence and land with #75 and #77.

Tests: [`snapshot-fixtures.test.ts`](../../packages/core/test/subscriptions/snapshot-fixtures.test.ts),
[`subscription-store.test.ts`](../../packages/core/test/subscriptions/subscription-store.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`modules.test.ts`](../../packages/core/test/modules.test.ts).
