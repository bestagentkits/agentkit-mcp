# ADR 0080: Community sign-in with GitHub or Google

Status: accepted. Amends decision 4 of [ADR 0001](0001-portable-stateless-gateway.md) (the gateway
issues no tokens) for instances that turn this on.

## Context

The hosted gateway signs people in at agentkit.best, whose sign-in page already offers GitHub,
Google and an email code. A self-hosted instance needs an AgentKit account and a registered resource
URL there before anyone can sign in. People running the open-source gateway should not need either.

## Decision

With a GitHub or Google OAuth app configured (`SIGNIN_*`), the gateway serves a small OAuth 2.1
authorization server at `<origin>/signin`, listed first in its protected resource metadata beside
`OAUTH_ISSUER`. The [sign-in guide](../community-sign-in.md) owns setup; [`signin/`](../../packages/core/src/signin)
owns behavior.

- Authorization code with PKCE (S256) for public clients only, dynamic client registration,
  single-use codes, one-hour access tokens, rotating 30-day refresh tokens, revocation and `iss`.
  Reusing a code or refresh token revokes the grant. Values are random and stored hashed.
- Only accounts listed in `SIGNIN_ALLOWED_USERS` (verified email, `github:<id>` or `google:<id>`)
  sign in, checked again on every request. There is no open sign-up.
- The subject is `github:<id>` or `google:<id>`. Accounts are never linked by email, to each other
  or to AgentKit accounts, so no provider can take over another identity's data.
- Registered clients cannot obtain management or diagnostics scopes. The web console does, through a
  reserved client, and a person decides held calls on a gateway page after signing in again.
- Each MCP client needs the person's consent, bound to their browser.
- Refused at startup with the AgentKit token-exchange client, its modules, EMA, Swarm and
  subscriptions: a community token is never forwarded anywhere, and the hosted gateway, which holds
  that client, cannot turn this on.

## Consequences

- The gateway now holds token and grant state for these instances (migration
  `0095_community_signin`).
- Turning it on lists this server first. A person who used an instance with AgentKit and then signs
  in with GitHub is a different, empty tenant.
- Follow-ups: Client ID Metadata Documents, and a page listing and revoking connected apps.
