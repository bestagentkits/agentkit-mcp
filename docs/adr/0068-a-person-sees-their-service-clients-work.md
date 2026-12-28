# ADR 0068: A person sees what their service clients did

Status: accepted for [#327](https://github.com/bestagentkits/agentkit-mcp/issues/327) on 2026-12-24
by the owner-directed run that implemented it.

## Context

The run summary ([ADR 0062](0062-what-agents-did.md)) covers the token subject's own records. A service
client is a tenant of its own ([ADR 0011](0011-service-principals-and-machine-identity.md)), and nobody
signs in as it. So the person who created it had no place that showed its work, although an agent that
runs overnight is most often exactly such a client.

## Decision

1. **Who may read.** Only the person, signed in directly on the console's own client with
   `observability:read` and without any scope of an agent (`mcp:invoke`, `swarm:run`). Every other token,
   the person's other apps included, gets the summary it had, and `serviceClients: hidden` in it. The wider
   view is the run summary only: logs, audit records, traces and exports stay those of the subject.
2. **How ownership is proven.** By the client's own tokens. The authorization server signs `owner_type` and
   `owner_id` into each one, and the gateway keeps the newest in `service_tenants`. The summary reads the
   clients whose newest token names this person. A client of a team is nobody's own, so it is not shown.
   The person's token names no client, and nothing a client sends besides its token is believed.
3. **A change of owner.** The gateway keeps since when the tokens name the present owner. That person sees
   the calls from then on and never earlier ones, and the owner before sees none any more. An older token
   that is still in use changes nothing back. A change is noticed with the new token's first request, or
   within an hour when tokens of both owners were in use.
4. **After a client is deleted.** The gateway is not told, the client only stops calling. Its runs stay
   visible, because what it did last is what the person wants to check, until its tenant is deleted after 30
   days of silence. A window about an earlier time then lacks them. The console asks about the last 7 days at
   most, so there it cannot happen.
5. **What is shown.** The same as for an app: counts, tools, workflows and problems, never arguments,
   results or the client's id. A run says that a service client did it and gives the name from the token's
   `client_name`, a label the person chose on the account page. A token without a readable name is not
   refused; the summary then says "A service client of yours".
6. **Bounds.** At most 20 clients, as many as the authorization server lets one person have, and the newest
   2,000 records of each, and 200 workflow runs of all, the person's own first. The answer says when something was left out. They are read with the person's own
   in one batch, after one query that finds them: one statement for the calls of each, and one for the
   workflows of all.

## Limits

- A client that existed before this change appears from its next request on.
- What a service client waits for is not under "Needs you": nobody can sign in or approve as it. A call it
  may not make is among the problems of its run.
- The clients of a team need a rule for who in the team may look, which the gateway cannot check offline.
- An older build that runs beside this one changes the owner without the time. The client's runs are then
  shown to nobody until it calls this build.

## Rejected alternatives

- **Widening `observability:read`.** An agent that holds it would read the work of machines the person never
  connected to it.
- **Asking the authorization server for the person's clients.** It adds a request to a page view and fails
  when that server does, while the signed owner is already here.
- **Letting the person act as the client.** Seeing its runs needs no right to change its servers or rules.
