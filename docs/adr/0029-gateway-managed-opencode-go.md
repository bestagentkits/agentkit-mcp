# ADR 0029: Gateway-managed OpenCode Go quota, off by default

Status: accepted for #79 of epic #73 on 2026-12-11 by the owner-directed autonomous run that
implemented it, within the epic's boundaries. The feature ships **disabled** behind its own flag,
`SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`, on top of `SUBSCRIPTIONS_ENABLED`. The owner may revise
any decision below before an operator turns it on.

## Context

Epic #73 lets a gateway read a provider's quota directly with a credential the owner stores, as an
optional source next to device collectors, "gated by documented support and security review". Issue
#79 asks for OpenCode Go: review the provider's terms and credential capabilities first, use a
protected setup surface, a fixed HTTPS destination, encrypted owner-bound references, rotation and
deletion, evaluate the existing encrypted store and AK Vault, document self-hosted key management,
map the rolling, weekly and monthly windows through the official usage API, and keep it disabled if
a prerequisite fails.

## Research (2026-12-11)

| Question                                                      | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Source                                                                  |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Official usage API                                            | Yes. `GET https://opencode.ai/inference/go/v1/usage` with `Authorization: Bearer <key>` answers `usage.rolling`, `usage.weekly` and `usage.monthly`, each `{status, percent, resetsAt}`; `status` is `ok` or `rate-limited`; 401 for a missing or invalid key, 403 (`EntitlementError`) when no Go subscription covers it. Rolling is a 5-hour window (20% of the monthly allowance), weekly resets Monday 00:00 UTC (50%), monthly follows the billing month. No documented rate limit on the endpoint.                                 | [OpenCode Go docs, Usage](https://opencode.ai/docs/console/go/#usage)   |
| How credentials are issued                                    | API keys only: a subscriber's personal API key or a service account key (Go Teams: any member's personal key). Keys are created and deleted in the OpenCode console. No OAuth or delegated-access flow for third parties is documented, and no API to revoke a key is documented.                                                                                                                                                                                                                                                        | [OpenCode Go docs](https://opencode.ai/docs/console/go/)                |
| May a third-party service use a subscriber's key server-side? | **Not without written approval.** The Terms of Service (effective 2026-11-25) forbid making "the Services, or any account, API key, credentials, or Credits" available to any third party "except as expressly approved by OpenCode in writing" (restriction 14), require use "for your own internal use, and not on behalf of or for the benefit of any third party", and forbid programmatic extraction of data or output (restriction 5). The usage endpoint itself is documented for programmatic use with the subscriber's own key. | [OpenCode Terms of Service](https://opencode.ai/legal/terms-of-service) |
| Fixed HTTPS endpoint                                          | `https://opencode.ai/inference/go/v1/usage`, the same constant the `ak` CLI uses (`apps/cli/internal/runtime/usagelimits/opencodego`, `Origin` + `UsagePath`).                                                                                                                                                                                                                                                                                                                                                                           | CLI source on `dev`, OpenCode Go docs                                   |

The `ak` CLI reads the same endpoint on the subscriber's own machine with the keys OpenCode, pi and
omp already hold, keeps them in memory for the call only, and maps the three meters to the
`five_hour`, `weekly` and `monthly` windows of one `default` pool (provider `opencode_go`,
integration `opencode_go_usage`), without an account identity (OpenCode answers none).

## Decision

1. **Verdict: the official API exists; the terms block a hosted deployment.** A hosted gateway
   operated by someone other than the subscriber is a third party under restriction 14, so it must
   not hold a subscriber's key without OpenCode's written approval. A self-hosted gateway run by the
   subscriber for themselves stores their own key on their own infrastructure, for their own use,
   through the documented endpoint; that is the only setting this feature is meant for. Because the
   prerequisite fails for the hosted service, the feature ships **off by default** and stays off on
   hosted deployments until OpenCode approves it in writing. The off-by-default plumbing is still
   built because it is useful to self-hosters and lets the hosted service turn it on later without
   new design work. Device collection (`ak` CLI, #76) remains the supported path everywhere.
2. **Its own flag.** `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED` (off by default) needs
   `SUBSCRIPTIONS_ENABLED` and is refused at startup without it. Off, no key is accepted, rotated or
   read and the provider is never contacted (`404 gateway_source_disabled`); listing and deleting
   stay available so an owner can always remove a key stored while it was on.
3. **Protected setup surface only.** The routes live under `/api/v1/subscriptions/owner/gateway-sources`
   behind the decider gate of ADR 0027 (a person with `subscriptions:manage`, none of the quota
   scopes, `subscriptions:report` or `mcp:invoke`, through the pinned console client). No MCP tool,
   agent, device or granted client can create, read, rotate or delete a source; the console's
   account page of an OpenCode Go account is the only UI. The key travels once, in the body of a
   create or rotate request (the console proxy allows only `provider`, `accountId` and `apiKey`).
4. **Fixed destination, no redirect.** The URL is a constant in
   [`opencode-go.ts`](../../packages/core/src/subscriptions/opencode-go.ts); no owner, request or
   setting names another. The request goes through a dedicated guarded fetch (public addresses
   only, `maxRedirects: 0`, `credentialHeaders: ['authorization']`, 16 KiB answer, 10 s timeout), the
   request itself says `redirect: 'manual'`, and the adapter refuses any 3xx answer as
   `redirect_refused` whether or not it carries a `Location`. The Node adapter pins the connection
   to the resolved public address like the other public-only egress.
5. **Encrypted, owner-bound references in the existing store.** A source is one row of
   `subscription_gateway_credentials` (migration `0035_subscription_gateway_credentials`). The key is
   sealed with the data keyring (`DATA_ENCRYPTION_KEYS`, AES-256-GCM) through the existing vault's
   `sealData` under the purpose `subscription-gateway-credential`, with the owner and the row id as
   additional data, so a sealed key opens only for that owner and that row and never as an upstream
   credential or a sealed flow. A key written under an older keyring key is sealed again under the
   current one on its next read, as upstream credentials are; that write, like every outcome a
   refresh stores on the row, is a compare-and-swap on the envelope the refresh opened
   (`key_id`, `iv`, `ciphertext`), so a rotation that commits while a refresh waits on OpenCode keeps
   its new key and the old key is never written back. The row stores the owner's chosen account of
   provider `opencode_go` (`account_id`, unique per owner: at most one source per account, two racing
   creates store one key and the other removes its own binding again) and references its own
   binding (source kind `gateway`, device id `gw-<source id>`), linked to that account; at most 10
   sources per owner. The `gw-` device-id prefix is reserved: a device pairing, registration,
   link plan or access request that names it is refused, so no device can take over a gateway
   binding.
6. **Check before storing.** Create and rotate read the usage endpoint with the new key first; a
   key OpenCode refuses (401 `credential_rejected`, 403 `no_subscription`), a redirect or an
   unavailable provider stores nothing and, for a rotation, leaves the old key in place.
7. **Owner-triggered reads only.** The provider is contacted on create, rotate and
   `POST .../{id}/refresh`, each a request of the owner on the console, at most once per 60 s per
   source (`429 rate_limited` with `Retry-After`). Nothing runs on the scheduled path (a test runs
   the scheduled job with a stored source and sees neither a `subscription_*` query nor a provider
   call). Granted clients' `subscription_refresh` keeps asking devices (#76); it does not reach the
   gateway source, so an agent can never make the gateway spend the owner's key.
8. **Readings through the existing ingestion and merge rules.** The answer becomes a
   `subscriptions/v1` snapshot with source kind `gateway` and integration `opencode_go_usage`,
   mapped exactly as the CLI maps it: rolling to `five_hour` (18000 s), weekly to `weekly`
   (604800 s), monthly to `monthly` (no fixed duration), used and remaining percentages rounded to
   three decimals, `exhausted` at 0 remaining, `limited` for a `rate-limited` meter, `ok` otherwise;
   a meter without a percent is left out, and a reset time is kept only when it is strict RFC 3339
   (`T`, `Z` or `±HH:MM`, Go's range checks), the shape the CLI's `time.Parse(time.RFC3339Nano, …)`
   accepts, so both readers agree on odd input. It passes the same validator and `recordSnapshot` as a
   device's, so it merges with device readings of the same account (newest observation wins per
   window) and is refused at a stale generation. A provider failure is stored as an `error` report,
   which keeps the last good figures and lets them age to stale (ADR 0027 decision 7).
9. **The source, not its binding, owns the key's lifecycle.** The owner can still unlink the `gw-`
   binding (or link it to another account) from the Devices tables like any binding; that only
   decides whether readings are stored. The source stays listed and counted for the account it was
   stored for (`bindingStatus` says it is not linked, and the console panel says so and offers
   Delete), a refresh answers `409 device_not_linked` without contacting OpenCode while the binding
   does not report for that account, and reconnecting the binding resumes readings. This keeps one
   lifecycle for the key (create, rotate, delete on the source) instead of a special case in the
   shared binding routes, which blocking Unlink for gateway bindings would need.
10. **Rotation renews the binding.** After the new key is sealed the binding starts a new
    generation (`renewBinding`): the old key's readings are deleted and a reading still in flight
    with the old key is refused (`generation_mismatch`).
11. **Deletion wipes first and retries cleanup.** Deleting commits, with its durable audit record,
    an update that sets the row to `deleting` and clears the sealed key in the same statement. A
    second batch deletes the binding's samples, the binding and the row. If that batch fails the
    answer is `503 cleanup_incomplete`, the row lists as `deleting` without key material, it is
    never read again, and deleting again finishes the cleanup. Storing a new key for the account
    finishes it too, before anything else, so a half-finished deletion never blocks a new key with
    `source_exists`; if the cleanup fails again the create answers `cleanup_incomplete`. Deleting the account deletes the
    sources stored for it, linked or not, with their `gw-` bindings and those bindings' samples, in
    the account's own batch (ADR 0027's open item on the last managed credential).
    OpenCode documents no revocation API, so the answer carries `providerRevoked: false` and the
    console tells the person to revoke the key in the OpenCode console.
12. **Redaction.** The key is never returned, logged, audited or put in an error. Audit records
    carry the source, binding and account ids, the reason code and the provider's HTTP status only;
    the response body of the provider is never stored or echoed. A test drives every path (create,
    refusals by status, redirect, a network error whose message names the key, a malformed key,
    refresh, rotate, delete) and checks that neither key appears in any answer, audit row, stored
    row or console log line.

## Self-hosted key management

- The key is only as safe as `DATA_ENCRYPTION_KEYS`. Keep the keyring in a secret store
  (`DATA_ENCRYPTION_KEYS_FILE` for a Docker secret, a Wrangler secret on Workers), never in the
  repository or the image, and back it up with the database: a database without its keyring holds
  keys nobody can open, and a refresh then answers `provider_unavailable` (also stored as the
  source's last result) until the owner rotates in a new key.
- Rotate the keyring by adding a new key id and setting `DATA_ENCRYPTION_KEY_ID` to it; keep the old
  key until every row has been read once (each refresh re-seals under the current key), then remove
  it.
- Prefer a dedicated OpenCode key for the gateway, so revoking it in the OpenCode console stops the
  gateway without touching the keys your coding tools use.
- Deleting a source, or rotating its key, removes the old ciphertext from the live row only. SQLite
  without `secure_delete` keeps it in free pages until they are reused, and D1 Time Travel keeps
  the database's earlier states for its restore window (30 days on paid plans), so a restored or
  forensically read copy still holds the old ciphertext, and it still opens while the keyring key
  that sealed it exists. Revoking the key in the OpenCode console is the real end of its life;
  retiring the keyring key after every row was re-sealed narrows what an old copy can open.
- To stop using the feature: delete each source on the console (and revoke its key in the OpenCode
  console), then unset `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`. Unsetting the flag alone keeps
  stored keys sealed and unused; deleting them still works.

## AK Vault as a backend: evaluated, not implemented

AK Vault is zero-knowledge: its Worker never decrypts, and only enrolled devices hold vault keys.
The gateway could read a key only through a sandbox lease (AK Vault ADR 0007), which a person
approves from an enrolled device for one run, delivers once and expires. A quota refresh would need
a fresh, person-approved lease for every read and an AK Vault API-key session held by the gateway,
which is a second long-lived credential to protect, so it is neither simple nor safer than the
gateway's own keyring for a key the gateway must read on demand. The existing encrypted store is
used instead. Revisit if AK Vault gains a recurring, scoped grant for a named service.

## Rejected alternatives

- **Enable it by default, or for the hosted service now.** The terms forbid a third party holding a
  subscriber's key without written approval.
- **A configurable base URL.** It would let a setting or an owner point the key at another host; the
  CLI already refuses to send an OpenCode key to a host other than `opencode.ai`.
- **Polling on the scheduled path.** It would spend the owner's key without a request of the owner,
  add queries to the cron path and make the gateway a background consumer of the provider.
- **Letting granted clients trigger the gateway read.** An agent holding `subscriptions:refresh`
  could then make the gateway call OpenCode with the owner's key at will; it keeps asking devices.
- **Deleting in one batch without a `deleting` state.** A failed batch would leave the key stored;
  wiping it first and retrying only the cleanup removes the secret even when the rest fails.

## Swarm runs of the operator (2026-12-24)

The owner of a gateway may let their own Swarm runs use their own OpenCode Go subscription, also when
other people use that gateway. OpenCode's terms (effective 2026-11-25) allow a subscriber's own internal
use and forbid making the key or the service available to a third party without written approval. So
`SWARM_OPENCODE_OWNER` names exactly one person, the subscriber:

- The gateway chooses the model on OpenCode Go only for runs of that person. The runtime holds the key and
  checks the owner of the signed request again, up to each model request.
- Anyone else is refused with `provider_denied`, and everybody is while the setting is missing. Their runs
  use DeepSeek with the runtime's DeepSeek key. No run ever moves from one provider to the other.
- The setting names a person, so it is a secret: never logged, never answered, never committed.

This does not change the decision above: other people's use of a hosted key stays blocked until OpenCode
approves it in writing. How to set it up is in the
[runtime's README](../../apps/swarm-runtime/README.md#opencode-go).

## Rollback

Migration `0035_subscription_gateway_credentials` creates one table and two indexes and changes no
existing one, so an older build ignores them. Turning the feature off is unsetting
`SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`. An operator who wants the data gone deletes each source
first (so the bindings and readings go too), then may drop `subscription_gateway_credentials` and
delete its `schema_migrations` row; dropping the table alone leaves `gw-` bindings with no writer,
which the owner can unlink.

## Gaps

- Hosted enablement needs OpenCode's written approval; none is on record.
- A create that fails between linking the binding and storing the key (a storage error, not the
  lost race, which cleans up) leaves a linked `gw-` binding with no writer and no key; the owner can
  unlink it.
- Old ciphertext outlives deletion and rotation in SQLite free pages and D1 Time Travel (see
  self-hosted key management); the gateway does not turn on `secure_delete`.
- OpenCode Go Teams service account keys are not covered by Go Teams per the docs; the gateway
  treats every key alike and relies on OpenCode's 403 to refuse one without a Go subscription.

Tests: [`gateway-subscription-gateway-source.test.ts`](../../packages/core/test/gateway/gateway-subscription-gateway-source.test.ts),
[`config.test.ts`](../../packages/core/test/config.test.ts),
[`subscriptions.test.ts`](../../packages/console/test/subscriptions.test.ts).
