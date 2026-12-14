# ADR 0010: First-party Account and Contributor modules

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

The AgentKit account dashboard (orders, licenses, updates, referrals, commissions, payouts, teams,
devices, API keys, connected apps) and the Contributor Program (eligibility, policy, contributions,
missions, publications) are served by two versioned, bearer-authenticated first-party APIs under
`<issuer>/api/v1/account` and `<issuer>/api/v1/contributor`, described by one OpenAPI contract
published with them. Their delegated tokens are issued for the audiences `<issuer>/api/account` and
`<issuer>/api/contributor`. Both APIs already enforce one exact scope per operation, omit money
without `account:financial:read`, require an `Idempotency-Key` on every mutation, take a two-step
confirmation for destructive operations, read another account's resource as `404`, and return a
`WebsiteHandoff` link for actions that stay on the website. The gateway already has the RFC 8693
exchange client and the first-party module pattern of [ADR 0009](0009-first-party-build-with-ak-module-and-token-exchange.md).

## Decision

1. **Two optional modules, `account` and `contributor`, enabled through `MODULES`.** Each is
   available only with the exchange client and its audience (`ACCOUNT_API_AUDIENCE`,
   `CONTRIBUTOR_API_AUDIENCE`; no default, like `BUILD_WITH_AK_AUDIENCE`). Base URLs default to
   the issuer (`ACCOUNT_API_URL`, `CONTRIBUTOR_API_URL`). Two modules, not one, because the APIs
   have separate audiences and an operator may offer one without the other.
2. **One tool per API operation, no business logic.** Tool names follow the operations
   (`account_*`, `contributor_*`). The gateway validates input shape (UUID path ids, enums, lengths
   and the idempotency key alphabet from the contract, strings trimmed as the API trims them,
   `http(s)` links, and the cross-field rules the API states: a publication's channel decides
   whether it carries a link or a Markdown body, and an invitation grants at least one product)
   and passes the API's answer through unchanged. Checking first spares an exchange and a request,
   and names the argument; the API stays the authority and still refuses what the gateway misses. Figures, eligibility, prices, tiers, thresholds and policy come only from the API; a
   tool never computes or estimates them. No tool takes a user id or `viewAs`; unknown arguments
   are dropped by the input schema.
3. **Least privilege per call, listing by consent.** Each tool declares every scope its operation
   needs (`x-required-scope` plus `x-also-required-scopes`) and is listed only to a caller holding
   all of them; a call without them gets the HTTP 403 scope challenge naming them. This is the
   progressive disclosure for first-party tools: a person who approved only `account:read` sees six
   tools, not 41. The exchange asks for exactly those scopes, plus `account:financial:read` for the
   reads whose answer includes money or revenue when the caller holds it, so the API returns those
   fields only to a person who granted them. The `contributor` module advertises
   `account:financial:read` too, because its revenue fields depend on it.
4. **Idempotent changes.** Every mutation carries an `Idempotency-Key`: the caller's
   `idempotencyKey`, or a new random one per call. The key used is returned as `idempotency.key`
   in the result, with `replayed` (the API's `Idempotent-Replayed`), and in the error envelope of
   every failure after the key was chosen. That matters most for the unclear failures (timeout,
   transport error, `5xx`, an oversize or unreadable answer), where the change may have committed
   without the caller seeing it: a retry with the returned key is the same logical request, and the
   API replays a completed change instead of making it again. The API keys these records by caller
   (for a delegated token, the OAuth grant), operation and key. The contract names the exception:
   a change whose result was never recorded stops blocking its key after a 60-second lease, and a
   retry after that runs it again. Upgrade quotes use the body's `requestId` the same way, as the
   contract specifies, and their errors carry it as `requestId`. The gateway itself never retries a
   change.
5. **Confirmation as a two-call tool.** Destructive operations (remove a seat, revoke a device, CLI
   session or connected app, withdraw a publication) keep the API's flow in one tool: the first call,
   without `confirmationToken`, sends `{}` and returns the API's preview (`impact`,
   `confirmationToken`, `expiresAt`) plus `confirm`, the exact arguments of the confirming call,
   including a pre-generated idempotency key so its retry is safe. The second call, with the token,
   commits. The gateway keeps no state between the calls: the API binds the token to the caller
   (the grant, so another connected app of the same person cannot use it), operation, target and
   target state, and answers `confirmation_stale` (a gateway code of its own, with
   remediation to preview again) for anything else. These tools are annotated destructive and
   idempotent; changes are not read-only; reads are read-only.
6. **Website-only stays website-only.** Payments and checkout, refunds, payouts, bank or KYC data,
   raw license keys, API key creation, reveal or rotation, downloads, account deletion, agreement
   acceptance and GitHub or Discord linking have no tool. Reads return the API's handoff link
   (`requiresHumanApproval: true`, no token in it) and tool descriptions tell the agent to give it
   to the person.
7. **Shared first-party API layer.** Both modules share `modules/first-party-api/`: the API client
   (no redirects, 30 s, 1 MiB, token scrubbing, the `{ code, error, ...details }` error body mapped
   to the gateway envelope with the API code in `apiCode`), the delegation and audit wrapper, and
   the tool kit (read, change and confirmed-change builders, scope-gated registration and the
   scope challenge). Build with AK keeps its own client because its API's error body and
   idempotency semantics differ.
8. **Results as text, structured when small.** A result is its JSON as text, the repository's
   convention for older hosts, and also as structured content when it is an object of at most
   64 KiB. A larger answer (an API response may reach 1 MiB) is sent once, as text only, rather than
   twice: the tools declare no output schema, so the text is always the complete result.

## Operations without a tool

The API has no operation for these, so the gateway offers none rather than emulating one: a single
license, API key, connected app or mission read (the lists carry the same fields), a renewal quote
(`account_get_update_status` returns renewal prices and the checkout link), checkout, refund or
payout preparation (the order, upgrade, loyalty and payout reads return their handoff links), team
seat purchases, contributor evidence submission (contributions come from verified sources and admin
review) and mission claims (missions have no claim).

## Consequences

- One connection and incremental consent give a host the account dashboard and the Contributor
  Program next to skills, the gateway and Build with AK.
- The modules work only when the authorization server lets the gateway client exchange for both
  audiences and issues these scopes on the gateway's audience.
- A cold read costs 3 external subrequests and a cached one 1; each call writes one audit event
  (scopes, request count, status, API code, confirmation phase; never arguments, results,
  idempotency keys, confirmation tokens or access tokens). All fit Workers Free.
- The account module enforces eight scopes, the most the capability registry probes exhaustively.
  Since #82 a module enforcing more is probed by its subsets of at most two scopes and the whole
  set (`scopeSubsets` in [`capabilities.ts`](../../packages/core/src/capabilities.ts)), exact for
  tools that need one or two scopes; the staging gateway, with observability and subscriptions on,
  enforces nine.
- A caller holding every scope sees 41 tools; the scope gating above is what keeps most hosts far
  below that.
