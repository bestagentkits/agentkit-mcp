# ADR 0052: What a service agent may do, set by its owner and signed in its token

Status: accepted for [#285](https://github.com/bestagentkits/agentkit-mcp/issues/285) on 2026-12-23
by the owner-directed run that implemented it, under the owner's direction that agents run without an
approval procedure by default and that whoever wants review turns it on. It amends decision 5 of
[ADR 0050](0050-automatic-permission-preset.md) and settles the open item of
[ADR 0011](0011-service-principals-and-machine-identity.md) on a service principal's write calls.

## Context

A service client is the natural identity of an agent that runs with nobody watching, and it was the
one caller that could not work: its tenant is its own client ID, nobody signs in as that tenant, so a
call that needs approval was refused for good. Its owner had no way to say "this one may act".

The gateway cannot take that decision from the client, which can mint a manage-only and an invoke-only
token for itself. It cannot take it from the owner either without a second ownership check: the token
names the owning account or team, but the gateway knows no team's members.

## Decision

1. **The authorization server carries the setting.** It already decides who owns a client. The owner
   sets it on the account page, and every token of the client for this gateway states it:
   - `agent_mode`: `automatic` runs a call the risk default would hold; `review` refuses it with
     `approval_unavailable`. No claim means the owner never chose, and reads as `review`.
   - `agent_hosts`: the exact upstream host names the client may use, at most 20. No claim means any.
2. **Nothing here widens it.** Requests follow the token alone. A mode the gateway does not know reads
   as `review`. A host limit it cannot read refuses the token, and so does one on a client's token that
   is not marked `principal_type: service`, so a limit is never silently dropped. Both claims count
   only on a marked token. The client's own
   permission mode routes answer 403 and name the page; it may still add `ask` and `deny` rules.
3. **Automatic only replaces the risk default.** `deny` and `ask` rules, the instance's policies,
   tool state gates, scopes, budgets and the refusals of every human review gate stay as they were. A
   shared collection keeps its workspace's approvals.
4. **Hosts, not connection names.** The client adds its own connections, so it could give any server an
   allowed name. The host is what it cannot fake. The limit sits in the outbound fetch and in
   the destination check of everything a client stores, so each request to a server and each redirect
   is held to it. Signing in to a server is too: discovery, registration, the code exchange and every
   renewal, because the client can choose the sign-in server. So is `artifact_pull`, within the
   operator's own list. Tool calls, resource reads and prompts are refused earlier, with the allowed
   hosts named, and server lists and tool search leave the other servers out. For a REST operation
   the host is the one of the environment the call is sent in.
5. **Scheduled work follows the newest token.** Catalog refreshes, API source checks and resumed jobs
   run without a token, so the tenant's row keeps the host limit of the newest one seen
   (`service_tenants.agent_hosts`), and work on another host fails as `blocked_destination`,
   or as a failed renewal when it is the sign-in server that is off the list.
6. **New clients start as Automatic; existing ones do not change.** The page presets Automatic, in
   view of the person creating the client. A client from before the setting may be in use where nobody
   looks at it, so its writes stay refused until its owner chooses.
7. **The refusal names the way out.** `approval_unavailable` says that the owner sets the client to
   Automatic and where, or that an `ask` rule holds the call.

## Consequences

- A change or a revocation takes effect when the tokens already issued expire, at most 60 seconds
  later. Scheduled work changes when the client next calls, or up to an hour after that when
  another runtime saw the same limit earlier. A client that stops calling is out of the schedule
  within a day.
- A leaked secret of an Automatic client can write, not only read, with the credentials the client
  stored here. The owner narrows that with scopes, the hosts and revocation.
- The limit covers what the client reaches through this gateway. It is not a network policy for the
  machine the client runs on, and an upstream on an allowed host may itself contact others.
- A server whose sign-in or token endpoint is on another host needs that host in the list too. The
  refusal of a sign-in names both.
- Revoking an upstream grant is not limited: it ends access, once, at the server that issued it.
- A direct tool listing still shows the tools of a server off the list; calling one is refused.
- The gateway must run this version before owners rely on `agent_hosts`: an older one ignores it.
  It also refuses the writes the older limit would have to stop, so the gap covers reads only.

## Alternatives considered

- **A route on the gateway for the owner.** It needs to know who owns a team's client, and leaves
  state behind when a client is revoked.
- **Letting the client choose.** It would lift its own controls.
- **An approval inbox for the owner.** An agent that runs unattended would still stop at each write. The
  owner who wants that uses a person's token with review on.
