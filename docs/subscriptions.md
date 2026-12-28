# Subscription quota (device-managed)

A person connects a coding subscription once, on the machines where they are already signed in to
it, grants one MCP client read access, and asks how much quota is left. The answer carries the
provider's own windows, reset times, provenance and freshness, and the same subscription reported
from several machines counts once. This guide covers setup, the `ak subscriptions` collector, the
tools and their payloads, troubleshooting and what has been verified where.

Design and rules live elsewhere; this page links to them instead of repeating them:

- Decisions and rationale: [ADR 0027](adr/0027-subscriptions-v1-and-quota-storage.md) and its
  addenda (grants and consent, device pairing and refresh, tools, console, history).
- Who may call what, with which scope: [auth contract](auth-contract.md#subscriptions-subscriptions_enabled).
- Request and response schemas: [`openapi.yaml`](openapi.yaml) (tags `subscriptions`,
  `subscription-devices`).
- The `subscriptions/v1` document and its cross-language fixtures:
  [`conformance/subscriptions/v1/`](conformance/subscriptions/v1/).
- Risks and mitigations: [threat model](threat-model.md).

Optional parts are off by default and not covered here beyond their flags: advisory scheduling
([ADR 0028](adr/0028-advisory-quota-scheduling-context.md), `SUBSCRIPTION_SCHEDULING_ENABLED`) and
the gateway-managed OpenCode Go source ([ADR 0029](adr/0029-gateway-managed-opencode-go.md),
`SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`).

## How it fits together

1. The person's device (the `ak` CLI) signs in to the gateway with `subscriptions:report` only,
   reads the owner's identity salt, and derives an opaque `accountKey` for each provider account
   (`akd1_` + base64url HMAC-SHA-256 of `provider ‖ 0x00 ‖ provider account id`, keyed by the
   salt). The raw account id never leaves the device; every device of one owner derives the same
   key, so a shared account counts once.
2. The device asks to pair, and running `ak subscriptions connect` is the owner's decision: the
   pairing connects at once, with no second approval on the console. It waits for the owner on the
   console only when a device without a stable identity has several accounts of that provider to
   choose from, when the owner unlinked that device's binding (by hand or by deleting its account),
   when another client already reports for that device, or past the caps on what a device may
   create (64 devices per owner, 16 accounts per provider) ([ADR 0027, #226 addendum](adr/0027-subscriptions-v1-and-quota-storage.md#addendum-connect-on-request-226)).
3. The device submits `subscriptions/v1` snapshots read from the provider's official integration
   on that machine, and polls its grant for refresh requests. The gateway never connects to a device
   and never holds a provider credential in this mode.
4. An MCP client asks for access with `subscription_connect`. The owner approves or denies it on the
   console page the tool links to. A grant names one client, one session and one account.
5. The client reads stored figures (`subscription_list`, `subscription_usage`), asks for a refresh
   (`subscription_refresh`) or checks device health (`subscription_diagnose`), each only with its own
   scope and grant. A read never triggers a refresh.
6. The owner revokes a grant, a client or a device on the console at any time; a client can ask to
   disconnect an account (`subscription_disconnect`), which also needs the owner's approval.

## Setup

### Hosted gateway

On the hosted gateway the operator turns the feature on; nothing is needed from the person beyond
signing in. Both hosted environments enable device-managed quota. If an existing console session
lacks `subscriptions:manage`, sign in again from Accounts or Devices to request it. Pair your
device with `ak subscriptions connect`. The hosted gateway leaves scheduling and direct storage
of OpenCode Go quota keys disabled. Check a deployment with the [live check](#live-check).

### Self-hosted gateway (Node, Docker or your own Worker)

Set, in addition to your usual configuration ([self-hosting guide](self-hosting.md)):

| Variable                  | Value                                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MODULES`                 | includes `gateway`                                                                                                                                               |
| `SUBSCRIPTIONS_ENABLED`   | `true`                                                                                                                                                           |
| `CONSOLE_ENABLED`         | `true` (the console is where the owner decides)                                                                                                                  |
| `CONSOLE_OAUTH_CLIENT_ID` | the console's client at your authorization server. Required: startup refuses `SUBSCRIPTIONS_ENABLED` without it, because every decision is pinned to this client |
| `DATA_ENCRYPTION_KEYS`    | already required by the console session                                                                                                                          |

Your authorization server must issue `subscriptions:read`, `:refresh`, `:diagnose`, `:manage` and
`:report` for this resource, the console a `subscriptions:manage`-only token, and the `ak` CLI a
`subscriptions:report`-only token ([auth contract open item 12](auth-contract.md#open-items)). Pin
the console client only if it is confidential, or public with every redirect URI on the gateway's
own `https` origin (ADR 0027, grants addendum item 4). The storage migrations run on start either
way. Rollback is unsetting the flag: every route answers `404 subscriptions_disabled`, no tool or
scope is advertised, and the stored data stays for a later re-enable (ADR 0027, Rollback sections).

### On each device: `ak subscriptions`

The collector belongs to the `ak` CLI; its [spec](https://github.com/bestagentkits/agentkit/blob/dev/docs/specs/subscriptions-collector.md)
and `ak subscriptions --help` own the behavior. The usual sequence:

```sh
ak subscriptions discover                 # providers and accounts this machine can connect
ak subscriptions connect codex --gateway  # opt one account in and connect this device
ak subscriptions sync                     # report now; `ak usage limits` also syncs, at most every 5 minutes
ak subscriptions list                     # this machine's connections and their last sync
ak subscriptions disconnect codex         # give the grant up (confirms; --yes when not on a terminal)
```

Without `--gateway` a connection stays local-only. The gateway URL defaults to the hosted
production endpoint; point it at staging or your own gateway with `--url` or `AK_MCP_GATEWAY_URL`.
After a new sign-in on the device the old grant is no longer found: run `connect --gateway` again,
which connects the new pairing and replaces the old grant. `disconnect` gives the device's binding
up without the owner's unlink, so a later `connect --gateway` on that device connects it again at
once; a device the owner unlinked on the console waits there for the owner instead.

## Provider matrix

Which providers the collector reports, through which integration and with which identity, is owned
by `Supports` in the CLI's
[`providers.go`](https://github.com/bestagentkits/agentkit/blob/dev/apps/cli/internal/runtime/subscriptions/providers.go)
and listed on any machine by `ak subscriptions discover`; it is not copied here. The gateway itself
accepts any provider slug in a valid `subscriptions/v1` snapshot and links a binding by its
`accountKey` when the device sends one. A device of a provider that reports no stable account id
connects to the owner's first account of that provider (created) or to their only one; with several,
its pairing stays pending and the owner picks the account on the console (`account_required` until
then). The console offers the device's other pending pairings in one approval, for
`ak subscriptions connect --all --gateway`. Providers the collector does not report
are refused by the CLI with `subscriptions.unsupported_provider`, never sent.

## Tools and example payloads

Each tool is registered only for a caller holding its scope, and has a REST twin under
`/api/v1/subscriptions` ([auth contract table](auth-contract.md#subscriptions-subscriptions_enabled)).
Ids below are illustrative.

`subscription_connect` asks the owner for access. Arguments:

```json
{ "provider": "codex", "access": ["read", "refresh", "diagnose"] }
```

Answer while pending (a 2026-07-28 client that declares URL elicitation is sent to the same page
in-band instead):

```json
{
  "intent": {
    "id": "si_Example0000000000000A",
    "kind": "grant",
    "clientId": "my-agent",
    "provider": "codex",
    "accountId": null,
    "access": ["read", "refresh", "diagnose"],
    "deviceId": null,
    "redirectUri": null,
    "status": "pending",
    "createdAt": "2026-12-12T00:34:08.000Z",
    "expiresAt": "2026-12-12T00:44:08.000Z",
    "decidedAt": null
  },
  "confirmationUrl": "https://staging.mcp.agentkit.best/console/subscriptions/intents/si_Example0000000000000A"
}
```

Follow it with `{ "intentId": "si_Example0000000000000A" }`: once decided, `status` is `approved` or
`denied`, `accountId` names the account the owner chose and `confirmationUrl` is `null`.

`subscription_list` (`{}`, or `{ "limit": 50, "offset": 0 }`):

```json
{
  "accounts": [
    {
      "id": "sa_Example0000000000000A",
      "provider": "codex",
      "alias": null,
      "plan": "pro",
      "identity": "provider",
      "createdAt": "2026-12-12T00:34:02.000Z",
      "updatedAt": "2026-12-12T00:34:02.000Z"
    }
  ],
  "nextOffset": null
}
```

`subscription_usage` (`{ "accountIds": ["sa_Example0000000000000A"] }`; optional `maxAgeSeconds`,
`groups`, `workspace`, or `limit`/`offset` instead of ids). `reporters` counts the devices that
reported the pool, which counts once; each window carries the newest observation and where it came
from:

```json
{
  "maxAgeSeconds": 600,
  "accounts": [
    {
      "account": {
        "id": "sa_Example0000000000000A",
        "provider": "codex",
        "alias": null,
        "plan": "pro",
        "identity": "provider",
        "createdAt": "2026-12-12T00:34:02.000Z",
        "updatedAt": "2026-12-12T00:34:02.000Z"
      },
      "pools": [
        {
          "workspace": null,
          "group": "default",
          "reporters": 2,
          "windows": [
            {
              "kind": "weekly",
              "durationSeconds": 604800,
              "usedPercent": 35,
              "remainingPercent": 65,
              "resetAt": "2026-12-15T00:34:01.000Z",
              "status": "ok",
              "freshness": "fresh",
              "provenance": {
                "sourceKind": "device",
                "integration": "codex_usage",
                "bindingId": "sb_Example0000000000000B",
                "observedAt": "2026-12-12T00:34:01.000Z",
                "receivedAt": "2026-12-12T00:34:02.000Z"
              }
            }
          ]
        }
      ],
      "truncated": false
    }
  ],
  "errors": [],
  "nextOffset": null
}
```

`remainingPercent` is `null` when the provider does not say: unknown is never zero or unlimited.
`freshness` is `stale` past `maxAgeSeconds` and `expired` once `resetAt` has passed. An account the
client may not read is answered in `errors` as `not_found`, the same for another owner's id, a
missing id and an ungranted account.

`subscription_refresh` (`{ "accountIds": ["sa_Example0000000000000A"] }`, at most 5):

```json
{ "results": [{ "accountId": "sa_Example0000000000000A", "status": "requested" }], "errors": [] }
```

`status` is `requested` (an online device will answer), `coalesced` (one is already open or was just
answered), `offline` with `retryAfterSeconds` (no paired device polled in the last 3 minutes; read
the stored figures), `rate_limited` with `retryAfterSeconds` (the last request went unanswered and
its backoff runs), or `unsupported` (no device reports this account). It never waits for a device
and never returns figures: read them with `subscription_usage` afterwards.

`subscription_diagnose` (`{ "accountId": "sa_Example0000000000000A" }`) lists the account's linked
bindings, never a figure or identity digest:

```json
{
  "account": {
    "id": "sa_Example0000000000000A",
    "provider": "codex",
    "alias": null,
    "plan": "pro",
    "identity": "provider",
    "createdAt": "2026-12-12T00:34:02.000Z",
    "updatedAt": "2026-12-12T00:34:02.000Z"
  },
  "bindings": [
    {
      "id": "sb_Example0000000000000B",
      "deviceId": "laptop-1",
      "provider": "codex",
      "integration": "codex_usage",
      "sourceKind": "device",
      "accountId": "sa_Example0000000000000A",
      "status": "linked",
      "generation": 1,
      "lastStatus": "ok",
      "lastObservedAt": "2026-12-12T00:34:00.000Z",
      "lastReceivedAt": "2026-12-12T00:34:02.000Z",
      "createdAt": "2026-12-12T00:34:02.000Z",
      "updatedAt": "2026-12-12T00:34:02.000Z"
    }
  ],
  "truncated": false
}
```

`subscription_disconnect` (`{ "accountId": "sa_Example0000000000000A" }`, a person's token with
`subscriptions:manage` and a grant on the account) answers a `disconnect` intent with `access: []`
and a `confirmationUrl`, exactly like `subscription_connect`. Nothing is deleted until the owner
approves; follow it with `{ "intentId": ... }`. Approval deletes the account, its figures and its
grants; its devices' next snapshots answer `device_not_linked`.

A refused call answers `{ "error": { "code", "message", "remediation" } }` (REST: `{ "error",
"message" }` with the HTTP status below).

## Troubleshooting

| Code (HTTP)                                        | Where                    | What it means and what to do                                                                                                                                                                                                      |
| -------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subscriptions_disabled` (404)                     | every route; no tools    | The instance has `SUBSCRIPTIONS_ENABLED` off. Ask the operator; a self-hoster sets it with `CONSOLE_OAUTH_CLIENT_ID`.                                                                                                             |
| startup error naming `CONSOLE_OAUTH_CLIENT_ID`     | gateway start            | The flag needs the pinned console client. Set it (with `CONSOLE_ENABLED=true`) or unset the flag.                                                                                                                                 |
| `insufficient_scope` (403)                         | any                      | The token lacks the scope in `WWW-Authenticate` / the message. Sign in again asking for it; the device needs `subscriptions:report`, the console `subscriptions:manage`.                                                          |
| `principal_not_allowed` (403)                      | any                      | A service or enterprise token, or a delegated token on a person-only route (devices, disconnect, decisions). Use the person's own sign-in.                                                                                        |
| `separation_of_duties` (403)                       | decisions, owner routes  | Only the console client's `subscriptions:manage`-only token decides; a token that also holds a quota scope, `subscriptions:report` or `mcp:invoke`, or comes from another client, is refused. Use the console.                    |
| `self_approval` (403)                              | decisions                | A client cannot decide its own request. Decide on the console.                                                                                                                                                                    |
| `not_found` (404)                                  | reads, refresh, diagnose | No active grant of that access for this client and session, or the id is another owner's or missing (deliberately the same answer). Ask with `subscription_connect`; a new sign-in is a new session.                              |
| `too_many_intents` / `too_many_pairings` (409)     | connect, pairing         | Too many undecided requests. Decide some on the console or wait 10 minutes for them to expire.                                                                                                                                    |
| `expired`, `already_decided` (409)                 | connect, pairing         | Ask again, or follow the decided intent with `intentId`.                                                                                                                                                                          |
| `account_required` (400)                           | pairing decision         | The device reports no stable identity (for example agy or OpenCode Go) and you have several accounts of that provider. Choose the account to link it to on the console.                                                           |
| `device_grant_inactive` (403)                      | device snapshot          | The pairing is pending, denied, expired or revoked. Run `ak subscriptions connect <provider> --gateway` again; a pending one waits for you on the console (an account choice, a device you unlinked, or another client's device). |
| `device_not_linked` (409)                          | device snapshot          | The owner unlinked the device or deleted its account. Link it again on the console, or approve there the pairing `connect` asks for.                                                                                              |
| `generation_mismatch` (409)                        | device snapshot          | The binding changed since the snapshot was prepared. Read the grant status and submit at its generation (the CLI does).                                                                                                           |
| `identity_mismatch`, `source_mismatch` (409)       | device snapshot          | The snapshot names another account or integration than the binding registered. Update the device registration (`connect` again).                                                                                                  |
| `stale_snapshot` (409), `duplicate: true` (200)    | device snapshot          | A newer or the same observation is already stored; nothing to do.                                                                                                                                                                 |
| `snapshot_too_old`, `clock_skew` (422)             | device snapshot          | The observation is over a day old, or over 300 s ahead of `serverTime`. Observe again; fix the device clock.                                                                                                                      |
| `rate_limited` (429)                               | snapshots, POST routes   | One snapshot per 5 s per device; the owner's change budget per minute. Retry after `Retry-After`.                                                                                                                                 |
| `refresh_unavailable` (503)                        | refresh                  | The host has no refresh service. Read stored figures.                                                                                                                                                                             |
| `audit_unavailable`, `disconnect_incomplete` (503) | changes                  | The change was not applied (or, for a disconnect, the deletion did not finish). Retry; approving the disconnect again finishes it.                                                                                                |
| `offline` / `stale` figures                        | refresh, usage           | No paired device polled recently. Run `ak subscriptions sync` on a device, or wait for its next `ak usage limits`.                                                                                                                |

The CLI's own error codes (`subscriptions.sign_in_required`, `subscriptions.scope_too_wide`,
`subscriptions.unreachable` and others) are explained by `ak subscriptions --help` and its
[errors](https://github.com/bestagentkits/agentkit/blob/dev/apps/cli/internal/commands/subscriptionscmd/errors.go).

## Live check

`node scripts/subscriptions-live-check.mjs [mcp-url]` (default staging) checks a deployment. Without
tokens it checks what anyone can see: the flag-gated routes answer `401` with a challenge (or, with
`EXPECT_SUBSCRIPTIONS=off`, `404 subscriptions_disabled`), the protected resource metadata, the
authorization server's metadata and the capability document list the subscription scopes and tools,
and scheduling stays off. With `AGENTKIT_MCP_TOKEN` (an MCP client's person token),
`AGENTKIT_MCP_DEVICE_TOKEN` (the `ak` CLI device sign-in) or `AGENTKIT_MCP_CONSOLE_TOKEN` (the
console's manage-only token) it adds the authenticated checks for each; refresh and connect run only
with `SUBSCRIPTIONS_LIVE_REFRESH=1` and `SUBSCRIPTIONS_LIVE_CONNECT=1`. Each line says `LIVE PASS`,
`LIVE FAIL` or `SKIP` with the reason; tokens and the salt are never printed. Behind a proxy, run it
with `NODE_USE_ENV_PROXY=1`.

## Release verification

Fixture results and live results are recorded separately; neither stands in for the other.

### Fixtures (in-process test suites)

- [`subscriptions-device-managed.test.ts`](../packages/core/test/e2e/subscriptions-device-managed.test.ts):
  the whole flow through the real HTTP app, over one database across app builds: two owners, two
  clients used by both, a shared account reported by two devices with the same identity-salt
  derived key (built with the exact HMAC rule), an offline device; identity salt, pairing, console
  decisions, ingestion, consent intents, list, usage and diagnosis over MCP and REST, refresh
  coalescing and the device poll, offline and backoff, grant, client and device revocation, the
  disconnect intent and its effect on devices, rollback (flag off answers 404 everywhere, data
  kept; re-enable restores), and a scan of every answer, audit row and log line for tokens, salts
  and account keys, with `no-store` on every subscription answer. Raw provider account ids never
  leave the device (it sends only the account key derived from them), so the scan does not look for
  them. Cross-owner isolation is checked at every step.
- [`subscriptions-adapters.test.ts`](../test/conformance/subscriptions-adapters.test.ts):
  the same flow on the hosted runtime (the Worker fetch handler) and the self-hosted runtime (the
  Node server over HTTP and a SQLite file), each with its production token verifier against a
  served JWKS, including the restart-based rollback.
- The per-slice suites named in each ADR 0027 addendum, and
  [`worker-subscriptions-config.test.ts`](../apps/worker/test/worker-subscriptions-config.test.ts)
  for the staging-only flag.

### Live on staging and production

On 2026-12-14, staging ran `v0.1.0-beta.59` at `0c7fa0d`. Recheck after a deploy.
[Run evidence and console capture](https://github.com/bestagentkits/agentkit-mcp/issues/82#issuecomment-7691247492).

- `node scripts/smoke.mjs` passed. Without credentials, `node scripts/subscriptions-live-check.mjs`
  passed 13 checks and skipped three groups. The gateway advertised five subscription scopes and
  six tools. Scheduling was off.
- With `ak 3.5.0-beta.2`, run `ak subscriptions connect codex --gateway --url https://staging.mcp.agentkit.best/mcp`,
  confirm the device code, approve the pairing in the staging console, then run
  `ak subscriptions sync codex --url https://staging.mcp.agentkit.best/mcp`. The grant became
  active and the binding linked. Sync before passing short-lived device credentials to the check.
- A separate MCP client requested read, diagnose and refresh access with `subscription_connect`.
  After console approval, the live check with the client and device credentials, device grant ID
  and both opt-in flags passed 22 checks with zero failures and one skipped group. It returned
  one account, one quota window and one binding. The signed-in schedule request returned
  `404 scheduling_disabled`. The connect check opens another read request that expires in ten minutes.
- The console, signed in through its own AgentKit login, showed the account, linked device, pending requests and active grants.
  The console page reads them from `/console/api/v1/subscriptions/owner/{usage,intents,bindings,grants}`,
  which forwards each read to `/api/v1/subscriptions/owner/*` with the console session's own
  `subscriptions:manage` token, so those reads passed the decider gate live. A pasted token
  from another client opens a session too, but its owner reads answer `403 separation_of_duties`. The script's four
  direct owner API checks stay skipped because the console never returns its bearer to browser
  code. Run them only with a separately authorized console credential. A device or MCP client
  grant cannot substitute for it.
- On 2026-12-21, staging ran `v0.1.0-beta.79` at `d320b80`. `node scripts/smoke.mjs` passed, and
  the live check without credentials passed 13 checks and skipped three groups. Production
  (`https://mcp.agentkit.best/mcp`) passed the `EXPECT_SUBSCRIPTIONS=off` check with 10 passed:
  every subscription route answers `404 subscriptions_disabled` and scheduling is not advertised.
