# ADR 0028: Advisory quota context for Hybrid Runtime and Mesh scheduling

Status: accepted for the first slice (#81 of epic #73), dry-run recommendations only. Decided on
2026-12-11 by the owner-directed autonomous run that implemented #81, within the epic's boundaries
("later scheduling targets an already signed-in device under independent execution authorization;
quota access grants zero inference or shell privileges"). Everything here is behind
`SUBSCRIPTIONS_ENABLED` **and** `SUBSCRIPTION_SCHEDULING_ENABLED`, both off by default. Execution
stays disabled until a separate runtime approval.

## Context

[ADR 0027](0027-subscriptions-v1-and-quota-storage.md) and its addenda let a person grant a client
read access to the quota of their coding subscriptions, reported by paired devices. The epic's
architecture ends in a Hybrid scheduler that consumes "authorized advisory data" under "a separate
execution policy". The Mesh epic (bestagentkits/agentkit#4255) asks for routing that applies pins,
authority, runtime eligibility and quota before ranking, deduplicates verified shared provider
quota, never treats unknown quota as free, and explains the selected route and the excluded
candidates. The Project Tasks epic (#59) keeps scheduling on the host and the gateway as a source of
authorized projections, never a second scheduler.

So the gateway's part is a question it can answer from what it already stores: for a request that
needs a provider (and maybe a model group), which of the pools this client may read could serve it,
in what order, and why not the others. Acting on the answer is not the gateway's decision, and
dispatching to a device needs authority that a read grant must never imply.

## Decision

1. **A pure, explainable ranking** ([`scheduling.ts`](../../packages/core/src/subscriptions/scheduling.ts)).
   `rankPools` takes the caller's granted accounts with their merged pools (the same merge as
   `subscription_usage`, so a pool three devices report is one candidate with `reporters: 3`), the
   linked and recently seen devices of each, the caller's valid execution grants and the owner's
   policy, and returns recommendations and exclusions. Rules, in order:
   - **Owner policy.** An account the owner excluded is listed once (`excluded_by_owner`), with no
     pool and no figure; its samples are not read.
   - **Model.** Pools carry a model group. With `model` given, a pool of exactly that group serves
     it (`modelMatch: group`); an account without one falls back to its `default` group
     (`default_group`); any other pool is `model_not_reported`, and a `default` pool beside an exact
     one `model_group_preferred`. Without `model`, every pool serves (`any`). The gateway has no
     model catalog, so the group the device reports is the only evidence of support, and the answer
     says which kind of match it used.
   - **Devices.** Availability is judged per pool: one of the linked bindings that reported the
     pool must have a paired device that polled within 180 s, the same online rule as refresh
     (`devices_offline`). A device of the same account that reports only other pools (signed in to
     another workspace, say) does not make the pool available, and the pool's `devices`,
     `onlineBindingIds` and `execution.grants` name only its own reporting bindings. A device's
     presence is its active device grant's `last_seen_at`; the gateway never connects to a device.
     Samples are read only from linked bindings, so every pool has a linked reporter.
   - **Quota.** Every window of the pool must have a known remaining share (`quota_unknown`: unknown
     is never zero or unlimited), be observed within `maxAgeSeconds` (default 600, `quota_stale`),
     before its reset (`quota_expired`) and not be exhausted (`quota_exhausted`). When an account
     holds more samples than one answer reads for it, the ones left out are its oldest, exactly the
     windows that could be stale or exhausted, so every pool of that account is `quota_unknown` and
     the answer sets `quotaTruncated`.

   A pool fails with **every** reason that applies, each a stable code and a message, so an
   exclusion explains itself. Eligible pools rank by their lowest remaining share (the window that
   runs out first), then online devices, then the newest of their oldest observations, then ids, so
   the order is deterministic; the answer states the order in `ranking`. Each recommendation lists
   its reasons in order (`model_group` or `model_default_group` or `any_model`, `devices_online`,
   `quota_fresh`, `remaining_percent` naming the limiting window and reset, `shared_pool` when
   several devices report it, and `execution_granted` or `advisory_only`).
2. **Its own scope and flag.** `subscriptions:schedule`, advertised and served only with both flags.
   `recommendSchedule` ([`scheduling-access.ts`](../../packages/core/src/subscriptions/scheduling-access.ts))
   needs it **and** `subscriptions:read`, because the answer carries remaining shares: a token
   that may not read quota learns none through scheduling. It is open to `user` and `delegated`
   principals (a runtime or Mesh scheduler acts for a person), never service or enterprise ones.
   The authorization server registers it for person clients, whose tokens the gateway sees as
   `user` or `delegated` principals, in
   [bestagentkits/ak-web#990](https://github.com/bestagentkits/ak-web/pull/990) (closing
   [bestagentkits/ak-web#989](https://github.com/bestagentkits/ak-web/issues/989)): never a
   default, never for service clients, and never in one request with `subscriptions:manage`, so
   the console's decider token cannot hold it. It cannot tell a delegated principal apart, so the
   gateway's own `user`/`delegated` check still applies. It
   considers only accounts of the requested provider on which the client and session hold an active
   `read` grant, at most 20 (`truncated` beyond), and mentions no other account, not even as
   excluded. A decider must not hold the scope (it joins `DECIDER_FORBIDDEN_SCOPES`), so the
   scheduler's token can never set the owner's policy or grant itself execution.
3. **The owner's policy, decided on the trusted surface.** `subscription_scheduling_policies`
   (migration `0036_subscription_scheduling`) holds one row per owner: `opted_in` and up to 100
   excluded account ids. It is read and replaced only through the decider gate
   (`GET`/`POST /api/v1/subscriptions/owner/scheduling-policy`), and the change commits with its
   durable audit record. Until the owner opts in, a recommendation reads nothing beyond the policy
   and answers `policy.optedIn: false` with no recommendation: scheduling over a person's
   subscriptions is their choice, not a client's.
4. **Device execution grants are independent.** `subscription_execution_grants` holds the owner's
   permission for one client and session (the token's `grant_id`) to dispatch work to one binding
   of one account, for at most a day (default an hour). It is written only on the trusted decision
   surface (`grantDeviceExecution`, the decider gate) while the binding is linked to the account,
   and records the binding's generation, so any later link, relink or unlink voids it. It is
   **never inferred** from a `read`, `refresh` or `diagnose` grant: those stay in
   `subscription_grants` and nothing reads them as execution. A recommendation shows the caller's
   valid grants on the pool's online devices (`execution.grants`); without one the reason is
   `advisory_only`. The client and session revoke their own (`revokeDeviceExecution`), the decider
   any. Revoking a client's access and deleting an account revoke its execution grants in the same
   batch, so the stored state never shows an active grant without the access behind it.
5. **Recheck at dispatch, and execution off.** `checkDispatch` is the call a runtime makes right
   before dispatching. It needs `subscriptions:schedule` **and** `subscriptions:read`, as a
   recommendation does. It re-reads the account and the caller's `read` grant (execution never
   outlives the client's access). When either is gone it answers only `read_grant_missing`, with
   `execution_not_enabled`, the same for a deleted account as for a revoked grant, and evaluates
   nothing else, so a client that lost access cannot tell whether the account was deleted or poll
   its device presence or the owner's policy. Otherwise it
   re-reads the grant (`execution_revoked`, `execution_expired`), the binding at the granted
   generation (`binding_changed`), the device's presence (`device_offline`) and the owner's policy
   (`not_opted_in`, `excluded_by_owner`), and answers every refusal that applies. At most three
   reads plus a best-effort audit record. A grant of another client, session or owner is
   `not_found`. `EXECUTION_ENABLED` is false, so every
   answer also carries `execution_not_enabled` and `allowed` is never true; every recommendation is
   `mode: advisory`, `dispatch: not_enabled`.
6. **Surfaces.** The MCP tool `subscription_schedule` (registered only with both flags for a caller
   holding both scopes, read-only annotations, charged to `tool_call`) and its REST twin
   `GET /api/v1/subscriptions/schedule` (`provider`, `model`, `maxAgeSeconds`) share one zod schema
   and one operation ([`subscription-schedule.ts`](../../packages/core/src/modules/gateway/subscription-schedule.ts)).
   With the scheduling flag off the tool is not registered, the scope not advertised and the routes
   answer `404 scheduling_disabled` without recording anything. No route writes or uses an execution
   grant yet.
7. **Bounds.** A recommendation is at most seven queries whatever it covers: the policy, the
   accounts, the samples of all of them (one statement, at most 204 rows per account, 4096 in all,
   so one account never crowds out another), their devices, the
   caller's execution grants and one best-effort audit record (counts only, never a figure). Lists
   travel as one JSON parameter through `json_each`; no statement binds more than 13 values.
   A full REST call stays under the 50 D1 queries of one Workers Free invocation (tested). Nothing
   runs on the scheduled path.

## Rollback

Migration `0036_subscription_scheduling` only creates two tables and an index and changes no
existing one, so an older build ignores them. Turning the feature off is unsetting
`SUBSCRIPTION_SCHEDULING_ENABLED`. An operator who wants the data gone drops
`subscription_scheduling_policies` and `subscription_execution_grants` and deletes the migration's
`schema_migrations` row; every owner is then opted out again.

## Rejected alternatives

- **An `execute` access kind in `subscription_grants`.** It would reuse the consent flow, but a read
  grant names an account, not a device, and one table for both makes "execution inferred from read"
  a query bug away. A separate table bound to a binding generation keeps them apart.
- **Execution authorized by the scope alone.** A scope says what a client may ask for, not which of
  the owner's machines may run its work; the epic requires a per-device decision by the owner.
- **Opt-in by default, or a per-request policy.** A scheduler could then rank accounts the owner
  never meant to schedule on, or pass its own exclusions; the policy is the owner's, set on the
  trusted surface.
- **Ranking by the weekly window only, or averaging windows.** The window that runs out first is
  the one that stops the work; averaging hides it.
- **Treating unknown quota as eligible with a low rank.** Unknown is neither zero nor unlimited
  (ADR 0027 decision 3); a recommendation must rest on observed figures.
- **Listing ungranted accounts as excluded.** It would tell a client which other subscriptions the
  owner has.

## Gaps and follow-ups

- The authorization server does not issue `subscriptions:schedule` yet:
  [bestagentkits/ak-web#989](https://github.com/bestagentkits/ak-web/issues/989), registered by
  [bestagentkits/ak-web#990](https://github.com/bestagentkits/ak-web/pull/990) for `user` or
  `delegated` principals (auth contract open item 12). Keep `SUBSCRIPTION_SCHEDULING_ENABLED` off
  until it ships.
- No surface writes an execution grant: the console page and consent flow for it ship with the
  runtime approval that enables execution, together with the runtime's own dispatch contract
  (host-side leases and receipts stay with the Mesh and Project Tasks epics).
- The console has no page for the scheduling policy yet; the owner routes exist for it.
- Model support is the group a device reports; a provider-side model catalog would sharpen
  `default_group` matches.

Tests: [`scheduling.test.ts`](../../packages/core/test/subscriptions/scheduling.test.ts) (shared
pools, stale data, offline devices, per-pool devices across workspaces, cut samples, policy
exclusions, explanation contents, revoked, expired and voided execution grants, a recheck after lost
access, storage bounds),
[`gateway-subscription-schedule.test.ts`](../../packages/core/test/gateway/gateway-subscription-schedule.test.ts),
[`openapi.test.ts`](../../packages/core/test/openapi.test.ts),
[`modules.test.ts`](../../packages/core/test/modules.test.ts).
