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
