# ADR 0059: Swarm runs start within the owner's limits, without a separate approval

Status: accepted for [#287](https://github.com/bestagentkits/agentkit-mcp/issues/287) on 2026-12-23,
under the owner's direction that a request without a limit has no limit and that a person is asked only
near a limit they set. It amends [ADR 0049](0049-swarm-execution-contracts.md), where every run needed an
approval of its spend, and follows [ADR 0051](0051-permission-mode-in-chat-and-console.md) for who may
loosen a limit. `SWARM_ENABLED` stays off everywhere.

## Context

Someone who asks their agent for a cloud run has already decided to have it. A second yes on another page
for every run adds a step without adding a decision. What a person does want to decide is how much runs
may cost, once, and to be asked when that is about to be passed. Taking the approval away also uncovers
what it hid: a stopped app whose token is still valid could start the next run, and an agent steered by
untrusted content could start paid work that nobody looked at first.

## Decision

1. **A run that fits starts at once.** Starting a run, checking every limit of the owner and the operator,
   and holding the amount are one database step, so starts at the same moment cannot pass a limit
   together. No limit is an explicit empty value, not a large number. The answer says what started, its
   limit and how to end it.
2. **A person is asked near their own limits only.** That is when the amount the caller named passes the
   limit for a run or what is left of the day, or when less is left of the day than 5 USD or the limit for
   a run, whichever is smaller. Once the person raises the limit, repeating the start continues without a
   second approval. A repeat of a declined request stays declined. An approval no longer counts when one of the person's limits, or a limit of the app that asked, became
   smaller after it was asked for.
3. **The permission mode plays no part.** It is about tool calls on connected servers; reading it here
   would ask people who never chose a mode.
4. **Lowering is open, raising is the person's.** An agent the person told to, the console and the REST API
   set a new or smaller limit at once. Raising or removing one happens on the authorization server's
   account page, with the mechanism of ADR 0051 (`PUT /api/v1/swarm/limits`). The gateway takes that
   route only from the page's own client (`SWARM_LIMITS_CLIENT_ID`), for which the authorization server
   issues no token to an app. Scopes alone would not tell the person from an agent: an app may refresh
   its token with fewer scopes, down to `mcp:manage`. The console proxy never forwards the route, and no
   MCP tool calls it. Without the setting nobody can raise a limit.
5. **A new limit applies to runs that start after it.** The answer names a run that is still working and
   offers to end it. Changing the limit of a working run downwards is not possible.
6. **The day is a UTC day**, shown on the reader's own clock. A run counts for the day it started, also
   when it works past midnight.
7. **Connecting GitHub is the consent for draft pull requests.** The connect page says so. Disconnecting
   or connecting another account ends coding runs that still work. The checks of the person's push
   permission stay as they were. Connections made while each run was approved did not carry that consent,
   so migration `0072_swarm_start_consent` removes them, and people connect once more.
8. **A stopped app stays stopped.** Stopping an app ends its runs, takes back its approvals and refuses its
   starts even with a valid token, until the person allows it again. The block is checked in the
   statement that creates the run. It names the client id: an app that registers anew is another app.
9. **The operator's limits stand above all of this.** No approval passes them, and hosted gateways keep
   theirs.

10. **One range for every amount.** A named amount, an amount from the limits and a raised one follow the
    same rules: the owner's and the operator's limits, and otherwise the largest limit a person can set. No other
    fixed ceiling applies.

## Operator stop for one owner

For [#258](https://github.com/bestagentkits/agentkit-mcp/issues/258), the
[internal service](../../packages/core/src/swarm/operator-stop.ts) requires a trusted backend
to authenticate a human operator and authorize the exact action, owner ID, reason code, request
ID, expected version and expiration. It has no production verifier or caller. No existing
principal, client, scope or allowlist grants this authority.

Migration `0087` adds a receipt for every accepted stop and release. Each owner starts at version
zero. The next unique version records the transition. A repeated request ID with matching
operator and command returns the original receipt, even after a later transition. The stop,
revocation of unfinished runs and approvals, and security audit entry commit together. A retry
after a crash can notify the runtime again about runs already marked to end. The scheduled
reconciler also retries. A call already sent to a provider may finish.

Swarm checks the latest receipt in the statements that admit runs and approvals. The owner cannot
lift an operator stop. An operator release keeps any owner, gateway and client stops in force
and leaves revoked approvals and runs revoked.

A run marked to end cannot increase its hold. The gateway checks the run again before sending
a new command or submitting it after file transfer. If an earlier submission has no reply, a
stop sends revocation and checks status without submitting the run again. With no record at
the runtime the gateway keeps trying until the start deadline because an earlier submit may
still arrive. Unconfirmed costs then follow the existing reconciliation and expiry rules.

### Staging operator verification

The optional `SwarmOperator.control(proof)` Worker entrypoint is a service binding only. No
HTTP handler, MCP call, runtime callback or gateway account token reaches it. It stays off
unless `SWARM_OPERATOR_ENABLED=true` and `SWARM_OPERATOR_PUBLIC_JWK` are provided explicitly.
It also checks the exact staging deployment, MCP resource, authorization server, database and
runtime. Keep the binding off the runtime and out of production.

After checking the human administrator's session, the separate admin backend signs one compact
ES256 JWT. The gateway pins a dedicated P-256 public JWK with only `kty`, `crv`, `x` and `y`.
Use an independent key pair, never an OAuth or runtime key. The signing key stays in the
administrator's backend. The protected header contains just `alg` and `typ` (`swarm-operator+jwt`).
The exact issuer is `https://staging.agentkit.best/admin/swarm` and the audience is
`https://staging.mcp.agentkit.best/swarm/operator`. These identify the two parties. They do not
define an HTTP control route.

- `sub` is the operator UUID and `jti` is the request UUID. `iat` and `exp` are whole seconds,
  with a maximum lifetime of 60 seconds and no future start.
- `command` names an owner and an action. A signed `status` lookup records an audit entry and
  returns just the current version and stop time, including version zero before any stop.
  A stop also requires the expected version and reason `incident`, `spending_risk` or `access_lost`.
  Release requires the expected version and reason `reviewed`. No other fields are accepted.
- Failures to store the audit or notify the runtime can leave the result unknown. Retry the
  same action with its original request ID and version. An old receipt says what happened to
  that request. Always refresh status before the next decision.
- To withdraw access, remove the service binding and disable the switch. This preserves
  outstanding stops. Rotate the pinned key to reject pending proofs from a previous signer.
  A trusted caller and an owner-approved deployment are still needed for an end-to-end drill.

## Month and app limits

An owner can also limit a UTC month, and set limits for a run, a day and a month for the runs of one
app. All are empty until set, and follow the rules above: they are asked about, not refused, and are
checked in the statement that creates the run. Records can be deleted before a month is over, so a month
is summed from the stored runs and, for deleted ones, from the ledger, whose first entry of a run names
its app. A run without a cap whose cost is not known leaves nothing of the month's limit while it is
stored. Where record retention (`SWARM_RECORD_RETENTION_DAYS`) is shorter than the month and the run is
purged, only its ledger entries count, which for such a run is nothing. A smaller limit of one app ends the
open approvals of that app only; a smaller limit of the person ends them all. An app sets limits only for itself; otherwise any app could hold up one other app unseen and
fill the table with ids that do not exist. The operator's limits stay daily.

## Repository limits

For [#258](https://github.com/bestagentkits/agentkit-mcp/issues/258) the person can also set hard
limits per run, UTC day and UTC month for a GitHub repository. The owner and the stable GitHub ID
identify the budget across renames, app registrations and issue triggers. A caller cannot choose
another budget by supplying a project label. The connected GitHub account resolves the target
before the gateway fits tasks to the available amount.

A hard ceiling protects a shared repository even when someone approves an exception to an app
limit. The gateway checks the remaining allowance again when inserting a run or increasing a
hold, with the day and month of the original start. Only the authorized account page can loosen
a repository ceiling. Lowering one leaves the existing hold intact and voids matching approvals.
The first ledger entry retains the repository ID so deleting a run record cannot reset the month.

The account page needs a way to select a repository before the owner has ever started a run.
`POST /api/v1/swarm/limits/resolve` uses the same direct sign-in and trusted client as changing a
limit. It checks the owner's current push permission and the App installation through the coding
connector. It requests no issue and returns only the canonical name and numeric ID. IDs remain
the stable keys on writes, including removal after access is lost. A separate lookup quota lets
the page check a whole project both before display and before saving while leaving the owner's
quota for changes intact. The audit records the ID on success or a reason code on refusal.

### Shared project limits

An owner can group 2–20 distinct GitHub repository IDs in `projectRepositoryIds` on the same
limits routes. The sorted set identifies the project. Each of up to 100 projects has its own
per-run, UTC day and UTC month ceilings. Every applicable ceiling must hold, including when
projects overlap. The gateway counts each member’s spend for the whole period, even if the
owner defined the group today. To change membership, set the new group first, then remove the
old limit on the account page. A lower ceiling invalidates approvals for the members only.
Apps cannot read or edit membership, and a start request has no project selector.

## Token and tool call limits

A caller may also limit the model tokens and the tool calls of one run. Neither has a preset, for the
same reason as money: money, turns for each assignment and time bound a run already, and a number made up
here would end work that goes well today. They are part of the terms and of the request digest only when
named, so requests made without them keep their digests.

- A tool call is counted before it runs, in the step that checks the limit, under the id of the call. The
  agents of a run cannot pass the limit together, and a call repeated after a restart counts once.
  `finish` is not counted, so work can always end.
- A model call reserves the most it can use before it is sent: its request in bytes, at most the context
  window, plus the output limit it is sent with. Settled calls count what the provider reported; calls
  without an answer or without a report keep their reservation. The limit is passed only when a provider
  uses more than that bound. The price is that work ends while up to one reservation is still unused.
- A call that does not fit only because other calls hold reservations waits for them to return. The waiting
  is not fair, since a smaller call can pass one that has waited longer, but it is bounded: the wait ends
  when the limit can no longer cover the call, and no later than the time limit of the run.
- The closing review has no reserve of tokens or tool calls: other work can use them up.
- Reaching a limit ends the assignment, like the turn and time limits. Raising one on a working run is not
  offered; the saved work goes on in a new run.

## Rejected alternatives

- **A preset limit for everyone:** the owner decided that who sets no limit has none. The console offers a
  filled-in amount instead.
- **Raising a limit in the console after a confirmation:** a script in the page can press it.
- **Asking by permission mode:** see decision 3.
- **Lowering the limit of a working run:** amounts already held with a provider would have to shrink, and
  ending the run does what the person wants.
- **A day in the owner's time zone:** changing the zone could open a new day early.

## Consequences

- An agent steered by untrusted content can start a paid run that nobody asked for. It is bounded by one
  running run for each owner, the time limit, the owner's and the operator's limits, and the stop; it
  shows on the Swarm page and in the audit log. An owner without limits on a gateway without operator
  limits has only the first two.
- An agent can lower a limit and so hold up other apps, also after the person stopped it, while its token
  is valid. The person sees it, and undoes it on the account page.
- A request without `capMicros` used to mean 5 USD and now means no limit, and `capMicros` in terms and
  runs can be null.
- A daily limit under 5 USD without a limit for a run asks before every start, because less than a useful
  amount is always left. Setting a limit for a run as well avoids that.
- An agent sees the limits and what is left of the day, not what the person's other apps used.
- An instance without `SWARM_LIMITS_CLIENT_ID` names no page, and its limits can only be set or lowered.
  Its operator names a client that only a trusted page of theirs can use.
