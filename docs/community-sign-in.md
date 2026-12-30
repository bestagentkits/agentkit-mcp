# Sign in with GitHub or Google (self-hosted)

A self-hosted gateway can sign people in with GitHub, Google or both, with no AgentKit account
([ADR 0080](adr/0080-community-sign-in.md)). On the hosted gateway you already can: the AgentKit
sign-in page offers GitHub, Google and an email code.

## Set it up

Take `https://mcp.example.com` as your gateway's address.

1. Create an OAuth app at one or both providers:
   - **GitHub:** Settings, Developer settings, OAuth Apps, New OAuth App. Authorization callback
     URL: `https://mcp.example.com/signin/callback/github`.
   - **Google:** Google Cloud console, APIs and services, Credentials, Create OAuth client ID, type
     Web application. Authorized redirect URI: `https://mcp.example.com/signin/callback/google`.
2. Set these and restart. Keep the secrets in your secret store.

```sh
MCP_RESOURCE_URL=https://mcp.example.com/mcp
OAUTH_ISSUER=https://agentkit.best        # still required
MODULES=gateway
CONSOLE_ENABLED=true
DATA_ENCRYPTION_KEYS=...                  # see the configuration reference
SIGNIN_GITHUB_CLIENT_ID=...
SIGNIN_GITHUB_CLIENT_SECRET=...
SIGNIN_GOOGLE_CLIENT_ID=...
SIGNIN_GOOGLE_CLIENT_SECRET=...
SIGNIN_ALLOWED_USERS=you@example.com,teammate@example.com
```

3. Open `https://mcp.example.com/console` to add your servers, then add
   `https://mcp.example.com/mcp` to your agent. It opens the same sign-in and asks you to allow it.

## Who can sign in

Only entries of `SIGNIN_ALLOWED_USERS`: an email the provider reports as verified, or an account id
(`github:1234567`, `google:1098...`). Someone not listed sees their id on the refusal page, so you
can add it. Removing an entry ends that person's access at their next request.

## Behind a reverse proxy

Sign-in requests are rate limited per caller address, and behind a proxy the Node server sees only
the proxy's. Token refresh is also counted per client, so page traffic cannot stop it; limit per
visitor at the proxy.

A refresh token works once. An app that sends one twice, for example from two processes sharing it,
is signed out and asks to sign in again.

## What differs from AgentKit sign-in

- Each account is its own tenant. The same person with GitHub and with Google is two tenants.
- Account, contributor, Build with AK, paid kit skills, Swarm, subscriptions and enterprise
  sign-in need AgentKit, and the gateway refuses to start with them beside this.
- Agents get skills and your connected tools. Adding servers and changing permissions happens in the
  console.
