# ADR 0053: The gateway runs the call a person approved

Status: accepted for [#293](https://github.com/bestagentkits/agentkit-mcp/issues/293) on 2026-12-23
by the owner-directed run that implemented it, under the owner's direction that work stays continuous
for agents and that whoever wants review turns it on. It changes the approval continuation of
[ADR 0004](0004-meta-tool-exposure-and-governed-invocation.md) and adds a step option to
[ADR 0030](0030-gateway-workflows.md).

## Context

An owner in review mode approved a call and nothing happened. The approval lived ten minutes, and only
the agent repeating the exact call in that time used it. A person who answered from a phone after lunch
found an expired request, or approved one whose agent had stopped waiting.

## Decision

1. **Approving runs the call.** The exact call is sealed with its approval. When a person approves it,
   the gateway sends it in the same request, through the path the agent's repeat takes, so the policy,
   the tool's definition, the arguments, the destination and the credential are read again first
   ([`approved-call.ts`](../../packages/core/src/modules/gateway/approved-call.ts)). It runs as the
   client that asked, with `mcp:invoke` only. The person's decision is its authority: the asking
   client's token has long expired, and the gateway holds nothing to check its grant with.
2. **Once.** The approval is still consumed by one conditional update, by the gateway or by the agent,
   whichever comes first. A call refused before that is not sent and leaves the approval for the agent,
   whose repeat gets the reason. A call that broke, or whose runtime stopped, ends as `unknown` and is
   never sent again.
3. **The answer waits for the agent.** It is sealed with the approval for 24 hours, for the client that
   asked. A repeat with `approvalId` or the in-band state gets it, as often as needed. A repeat that
   names no approval but is exactly a call already approved gets it once, marked in `_meta` with when it
   was sent; the next one is a new call. A workflow step's call is that step's alone: it has its own
   request, and an identical call of the client, or of another run, neither shares it nor uses it unless it names the approval.
   The page learns how the call ended, never the answer. A call made by code or in a batch may get an
   answer this way but never uses an approval it was not handed.
4. **24 hours to decide.** A request for the owner's own call stays open that long, as a blocked
   workflow run does. Once approved, a call that was not sent can use the approval for one more hour. One client may
   leave 50 of the owner's 100 requests waiting, so one agent in a loop leaves room for the others.
5. **What stays with the agent.** The gateway does not send a call whose arguments are too large to
   show, because the person could not read what they approve; one an upstream's view asked for; one of
   an organization's client, whose grant only its own token carries; or one of a shared collection,
   which a workspace approver decides. The ten minutes of shared calls and API drafts also stay.
6. **"Always allow" is a rule the owner already has.** The approval names the tool rule that would let
   the tool run without asking, or none when another rule would still ask. The page adds it through
   `POST /policies`. Several requests are decided one by one, each with its own check and audit row.
7. **Independent workflow steps go on.** A step marked `independent` runs while an earlier one waits,
   unless it reads a step that has not finished. The author says so, because the gateway cannot know
   that two steps without a reference between them may change places.

8. **A request no longer wanted is withdrawn.** When the tool was allowed meanwhile and the agent
   repeats the call, the repeat is sent and replaces the request that waits, so approving that one later
   sends nothing. A workflow run that fails withdraws every request its steps made.

## Consequences

- A client that may only decide approvals now causes the approved call to be sent. It could already let
  the agent send it; it still cannot choose the call or read the answer.
- A held call's exact arguments, which the page shows with credentials hidden, are stored sealed until
  the decision, up to 24 hours. They are cleared like the sealed arguments: on use, or by the next approval
  request after their time. Kept answers stay their 24 hours, read or not, then go the same way.
- The call an approval sends is not charged to the client's call limit again; the held one was. Its
  audit row carries `continued`, and handing the answer over is `gateway.approval.collect`.
- A decision answers within about 4 seconds. A slower call goes on in the background for up to 12
  minutes ([ADR 0064](0064-long-calls-go-on-in-the-background.md)).
- A function's continuation lives as long as the request it waits for.
- Measured in tests, a decision that sends a REST call makes 22 D1 calls (26 statements), and one that
  waits for a device stays under the 50 of a Workers Free request.
- Migrations `0065` and `0066` add columns and indexes only. An older build ignores them, and the agent
  repeats the call as before.
