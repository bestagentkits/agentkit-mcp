# ADR 0039: Workspace sharing and limits for REST collections (API Vault, P4)

Status: accepted for the API Vault epic's sharing slice on 2026-12-17 by the owner-directed run that
implemented it. It builds on [ADR 0033](0033-api-vault-rest-execution.md) to
[ADR 0037](0037-api-vault-agent-authoring.md) and ships behind its own flag,
`API_VAULT_SHARING_ENABLED`, off by default and refused at startup without `API_VAULT_ENABLED`. The
owner may revise any decision below before an operator turns it on.
Since [ADR 0091](0091-a-fixed-core-of-tools.md) a shared operation is not listed as a tool, pinned or not.

## Context

A REST collection is personal: its owner defines it, holds its credential, sets its policy and
approves its held calls. Teams want to reuse one well-reviewed definition of an API without every
member copying it, and without the owner's credential becoming everyone's. They also want to keep
calling, editing, approving and sharing as separate rights, and to bound what members and their
agents can do with a shared definition: which agents, which argument values, how much data, how
often and at what cost. A removed member must lose access at once, everywhere the share reached:
discovery, calls, pinned tools, held calls and replay.

## Decision

1. **A minimal workspace model.** A workspace is created by an owner (at most 10 per owner, slug
   unique on the instance) who is its first `admin`. A deleted workspace's slug stays reserved to
   its owner (`api_workspace_retired_slugs`), so a shared server name an agent cached never points
   at another owner's API; the owner may create it again. Members are token subjects with a set of
   roles, each a separate right and none implying another: `viewer` discovers the shared operations,
   `caller` calls them, `editor` changes the definitions of shared operations, `approver` approves a
   changed definition someone else made and decides the members' held calls, `admin` manages
   members, shares and limits. Only a person, or an agent acting for one (`user` or `delegated`
   principal), holds workspace rights; approving and lending a credential need a person signed in
   directly. Management is `/api/v1/api-workspaces` (`mcp:manage`, a change also needs a token
   without `mcp:invoke`), documented in `docs/openapi.yaml`
   ([`rest-api-workspaces.ts`](../../packages/core/src/modules/gateway/rest-api-workspaces.ts),
   [`rest-api-shares.ts`](../../packages/core/src/modules/gateway/rest-api-shares.ts),
   [`rest-api-workspace-review.ts`](../../packages/core/src/modules/gateway/rest-api-workspace-review.ts)).
2. **A share is definitions, never a credential.** Only a collection's owner shares it, into a
   workspace where they are an admin, optionally narrowed to some operations and with some pinned.
   Members reach it as the server `S_<workspace slug>_<share name>`: it starts with an upper-case
   letter, which no connection name can, so it never shadows a member's own connection. A member
   who calls binds **their own** credential per environment
   (`PUT .../shares/{share}/credentials/{environment}`), sealed under the member, the share and the
   environment; it must travel the way the collection declares (type and header names), so a member
   can never move a credential into a header the definition did not declare. The placement is
   checked when the credential is set (`400 credential_mismatch`) and again at every call, since the
   owner may change theirs. An environment whose credential is `none` or unset declares no
   placement: a member credential is refused there (`409 credential_not_declared`), and a call in
   it sends none, whatever a member stored earlier. Without a member credential the call is
   refused with `auth_required` before anything is sent, and the owner's credential is never a
   fallback. An upstream refusal of a member's credential marks nothing of the owner's connection.
3. **Delegation is explicit, scoped, expiring and audited.** The owner, signed in directly, may
   lend their own credential for one environment of one share, optionally to one member (who holds
   `caller`) and some shared operations, for at most 30 days. No admin, delegated agent or service
   can grant one. A delegation without a member covers every member who holds `caller` when a call
   is made, members added after the grant included: that is the intended meaning of lending to the
   workspace, and an owner who wants to name the members grants one delegation per member.
   Revocation (owner or admin) is immediate and voids the share's held calls. Every grant and
   revocation is a durable audit record.
4. **Live rights on every path.** Every read that grants access joins the share, the workspace, the
   member's own row and the share owner's membership row in one query
   ([`sharing-store.ts`](../../packages/core/src/apivault/sharing-store.ts)), on every discovery
   (`mcp_list_servers`, `mcp_search_tools`, `mcp_list_tools`, `mcp_get_tool`), call, pinned tool
   listing and pinned tool call ([`sharing-access.ts`](../../packages/core/src/modules/gateway/sharing-access.ts)).
   The owner's row must still hold `admin`, the right sharing needs: a share stops working the
   moment its owner leaves or loses `admin`, and works again if the role is given back.
   No cache outlives a change: shared calls never use the response cache. A non-member gets the same
   answer as for an unknown server or workspace (`server_not_found`, `404 not_found`), so nothing
   crosses workspaces.
5. **One governed path.** A shared call runs through `invokeTool` like any call: the owner's
   catalog, quarantine, fingerprint and policies (Deny, Ask, and an Auto on the
   collection, environment or operation, never the owner's account-wide one:
   [ADR 0050](0050-automatic-permission-preset.md)), the gateway's argument checks, then the
   share's checks, then the adapter. Held calls wait in the member's own namespace of the workspace
   (`api-workspace:<workspace>:<subject>`), which only the workspace's approvers list and decide
   (`/api-workspaces/{ws}/approvals`), never the owner's own approval page and never the member
   themself: the decision statement refuses the requester's subject and client and checks the
   decider's live `approver` role in the same statement.
6. **Limits, enforced before sending with zero sends on breach.** A share's `limits` document holds
   `agents` (the OAuth clients allowed to call), `parameters` (per operation and argument: enum,
   pattern, lengths, bounds, `maxItems`, checked by the gateway's bounded validator, unsafe patterns
   refused when saved; a constraint names a top-level argument of a shared operation, or
   `body.<field>` for a top-level field of an object body, and its keywords must fit the argument's
   declared type, so one that could never apply is refused when saved rather than kept as a limit
   that narrows nothing, and each keyword also requires the type it bounds when a call is checked),
   `data` (`maxResponseBytes` caps the bytes one call reads, pages and artifacts included;
   `maxPages` caps the pages it may follow), `rate` (calls a minute), `count` (up to four windows,
   each with its own counter even when two share a length and scope) and `cost` (a budget a window,
   with per-operation weights). Counted limits are kept per workspace, member, or member and agent,
   and each is consumed with the rate limiter's one atomic conditional upsert right before sending,
   after every other check; a refusal gives back what the call already took, and so does any refusal
   later before sending (approval consume, the recheck) or any send that left nothing upstream (the
   SSRF guard refusing the destination at send time, a busy grant renewal, the request budget), so
   parallel calls never pass a limit and a refused call is never charged.
7. **Approval expiry caps.** `maxApprovalTtlSeconds` (60 s to 24 h) shortens a member's held call
   when it is requested and again when it is used, so lowering it applies to approvals already
   granted.
8. **Editing and approving definitions.** An editor replaces the definition of a shared operation
   (`PUT .../shares/{share}/operations/{name}`), never its environments, destinations or
   credentials, which stay the owner's. The change is recorded under the editor (subject and client)
   in the owner's versions and audit, and rebuilds the catalog, which quarantines the operation until
   an approver who made none of the changes since the last approval approves the reviewed fingerprint
   (`POST .../operations/{name}/approve`, guarded in the approval's own statement) or the owner does.
9. **Prompt revocation.** Removing a member, or taking `caller` or `approver` away, commits in one
   batch with its audit record: the member's held calls are voided, and so is every approval an
   approver granted that nobody has used yet; a removed member's credentials for the workspace's
   shares, delegations made for them and the shares of their own collections go too. The next
   discovery, call, pinned listing or pinned call is refused, and a paged call already in flight
   stops before its next page (a revoked delegation, a lost `caller` role or a removed member).
   History keeps what happened: a member's call is recorded in the owner's history with the
   workspace and the caller's subject, never with a payload (the arguments were the member's), and
   it is never replayed (`replay_unavailable`). A member never reads the owner's history.

## Rejected alternatives

- **Sharing the owner's credential with the definition.** It would make every member, and every
  agent of every member, a holder of the owner's secret. Delegation exists, but only as an explicit,
  bounded grant.
- **Copying definitions into each member's account.** Copies drift, lose the owner's quarantine and
  review, and cannot be revoked.
- **Roles that imply each other (admin ⊃ approver ⊃ caller).** Separation of call, edit and
  approval is the point; an admin who needs to call is given `caller` too.
- **Counting limits after the call.** A refusal must send nothing; counting after the fact lets
  parallel calls pass a budget.

## Rollback

Turn off `API_VAULT_SHARING_ENABLED`: the routes answer 404, no shared server is listed or callable,
and stored workspaces, shares and member credentials are kept but read by nothing. Migration
`0049_api_vault_sharing` is additive (new tables, a trigger that removes a deleted connection's
shares, and nullable columns on `api_call_history` and `approvals`), and so is
`0050_api_workspace_retired_slugs` (one table of reserved slugs).

## Gaps and risks

- Reusable functions (P5) do not exist yet; saved workflows resolve only the caller's own
  connections, so a shared operation is unreachable from them. A later function feature must
  resolve shares through the same live read.
- Rate, count and cost counters live in the rate limiter's table and are given back best effort; a
  process that dies between taking and giving back leaves the count high until the window ends
  (never lower than the calls sent).
- The cost budget is a declared weight per operation, not a provider bill.
- The approval page and console have no workspace views yet; approvers use the REST routes.
- An editor's change and the role check that allowed it are two statements: a role removed in the
  same instant can still let one edit through, which stays quarantined until an approver approves it.
- Admins are trusted with the whole workspace, so separation of duties stops at the admin role. A
  non-owner admin manages members, their own roles included: they can grant themself `approver` and
  then decide members' held calls, and they can replace any share's limits, also loosening those of
  a share whose owner delegated their credential. Every such change is audited. This is the current
  decision. An owner-only option is a follow-up for the owner to decide: refuse a role change to
  oneself (other than leaving), and refuse a change that loosens the limits of a share with a live
  delegation unless the share's owner makes it.
- D1 cost of a shared call. With every limit kind set, a member's call costs about 22 D1 queries
  (a held call about 19, an approved call consumed with its recheck about 29), against about 14 for
  an owner's own call, and each further page of a shared paged call adds one or two for the rights
  recheck. `api_call_batch` runs every item through the full path, so on Workers Free (50 queries
  per invocation) a batch holds one or two shared items, not the three reads the batch tool's
  guidance names for an owner's own calls (three shared reads measured 66 queries).
