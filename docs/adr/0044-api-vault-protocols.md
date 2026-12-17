# ADR 0044: Protocol adapters for REST collections, each staged and off by default

Status: accepted for #173 on 2026-12-17 by the owner-directed run that implemented it. Every adapter
ships **disabled**: an operator stages each one by name in `API_VAULT_PROTOCOLS`, which needs
`API_VAULT_ENABLED`. The owner may revise any decision below before an operator stages an adapter.

## Context

Issue #173 (epic #158, "API over MCP") asks REST collections ([ADR 0033](0033-api-vault-rest-execution.md))
to reach APIs that authenticate with more than a fixed header: OAuth (client credentials, and the
authorization code with PKCE that a person consents to), a dynamic login, cookies, HMAC request
signatures (template and AWS SigV4), GraphQL, and inbound webhooks. Each must keep the API Vault
invariants: a secret never reaches an agent, a result, an audit row or a log; a change of where a
secret goes quarantines the operations it affects ([ADR 0034](0034-api-vault-collections-and-discovery.md));
the management API, the MCP management tools and the console agree
([ADR 0038](0038-api-vault-interface-parity.md)). Webhooks are transport only.

## Decision

1. **One list, one adapter per protocol.** `API_VAULT_PROTOCOLS` is a comma-separated list of
   `oauth`, `login`, `cookies`, `hmac`, `graphql` and `webhooks`
   ([`protocol-flags.ts`](../../packages/core/src/apivault/protocols/protocol-flags.ts)). An
   unknown name, or the list without `API_VAULT_ENABLED`, fails startup. A protocol not listed is
   refused where it would enter (`400 protocol_disabled` for a credential or GraphQL operation,
   `409 oauth_not_supported` for an OAuth start, `404 protocol_disabled` for the webhook routes, a
   404 for the public receiver) and where it would run (a stored one answers `protocol_disabled`
   and sends nothing). Migration `0054_api_vault_protocols` adds `api_protocol_sessions`,
   `api_webhook_receivers` and `api_webhook_deliveries` whether or not anything is staged; triggers
   forget a connection's or an environment's sessions, receivers and deliveries with it.
2. **A common credential and request interface.** A protocol credential is one more credential
   shape ([`credential.ts`](../../packages/core/src/apivault/protocols/credential.ts)):
   `oauth2_client_credentials`, `login`, `cookie`, `hmac` or `aws_sigv4`. It is sealed whole by the
   credential vault like every credential, set only by the management API or the console (MCP
   answers `credential_not_accepted`), and carries a random session id (`sid`) issued when it is
   stored, so tokens, sessions and jars obtained with a replaced credential are never reused. The
   build phase places nothing for it; at send time a `RequestAuthorizer`
   ([`authorizer-contract.ts`](../../packages/core/src/apivault/protocols/authorizer-contract.ts):
   `authorize`, `absorb`, `refused`) adds what the protocol needs to a fresh copy of each outgoing
   request, and every value it derives joins the call's scrub list. Its non-secret shape (token
   URL, login path and field templates, session source, signed header and template, cookie names,
   region, service and S3 rules) joins the credential placement in every operation fingerprint:
   moving where a secret goes, also to another login field, quarantines the operations and forgets
   their approvals, as #183 does for headers; rotating only a secret does not.
3. **Sessions are sealed and bounded.** Tokens, login sessions and cookie jars are kept in
   `api_protocol_sessions` per owner, connection, environment, holder and kind, sealed by the data
   keyring with the scope checked on open
   ([`session-store.ts`](../../packages/core/src/apivault/protocols/session-store.ts)). The sealed
   scope includes the base URL's origin, so a base URL moved to another origin never reuses a token
   or session obtained for the old one. A token within 60 s of its expiry is renewed before use. A
   failed attempt counts toward a pause, and so does a fresh token or session the API refuses at
   once (HTTP 401), until the API accepts one; the third failure in a row pauses further attempts
   for 30 s, each further failure doubling the pause up to 15 min, so neither a refusing provider
   nor an API that never accepts what it issues is hammered. A refused destination (a private token
   URL) answers `blocked_destination` and never counts. Concurrent calls in one isolate share one
   token or login request per session. Token and login answers are read with the safe fetch (no
   redirect, the call's timeout, 64 KiB at most).
4. **OAuth.** Client credentials (`client_secret_basic` or `client_secret_post`, optional scope
   and audience) obtains and caches a token; a 401 from the API renews it once and retries once.
   The authorization code with PKCE reuses the gateway's upstream OAuth flow
   ([ADR 0002](0002-upstream-auth-sealing.md)) for a REST collection when `oauth` is staged: the
   resource is the active environment's base URL, `issuer` (https) names the authorization server,
   and a person consents in the browser and confirms with the one-time code. The grant is sealed and
   refreshed under the connection's lease exactly as for an MCP server, including the renewal of a
   rejected grant on its next use. A grant that can no longer be refreshed answers `auth_required`
   whose remediation names the person-only route and console page; an agent never consents.
   **The grant is bound to the origin it was consented for.** Its token's audience is the resource
   the person approved, so it is sent only where the selected environment's base URL has the origin
   of the grant's `resource`. Another environment that shares the connection's credential but sits
   on another origin, or an environment whose base URL moved to another origin after the consent,
   answers `credential_mismatch` before anything is sent; the remediation names an
   environment-owned credential, or a new consent. An environment on the same origin (another path
   of the same API) may use it.
5. **Dynamic login.** A login request is a `POST` or `PUT` to a path under the environment's base
   URL (never another origin), JSON or form fields whose `{{name}}` templates take sealed values.
   The session is read from a JSON pointer, a response header or the `Set-Cookie` answer, applied
   as a header (with a prefix, `Bearer ` by default) or as cookies, and kept for `ttlSeconds` or the
   answer's own lifetime. A call logs in at most twice; a 401 logs in again once and retries once.
6. **Cookies.** A jar per owner, environment and holder, seeded from the credential and updated by
   `Set-Cookie` answers ([`cookie-jar.ts`](../../packages/core/src/apivault/protocols/cookie-jar.ts)):
   cookies stay on their origin and path, a `Domain` that does not cover the host drops the cookie
   (an empty one is ignored), `Secure` ones go only over https, the `__Secure-` and `__Host-` name
   prefixes are enforced, at most 32. The jar is sealed and never shown; `Set-Cookie` is
   never part of a result.
7. **HMAC.** A template credential signs a canonical string of `{method}`, `{path}`, `{query}`,
   `{host}`, `{body}`, `{body_sha256}`, `{timestamp}`, `{nonce}` and `{header:Name}` with
   HMAC-SHA256, -SHA512 or -SHA1, hex or base64, with optional timestamp, nonce and key-id headers;
   `aws_sigv4` signs AWS Signature Version 4 (host, `x-amz-*` and content type; the AWS test vectors,
   `normalize-path` included, pass) ([`hmac-signing.ts`](../../packages/core/src/apivault/protocols/hmac-signing.ts)).
   The query is sent in its canonical form (a space as `%20`, never `+`), so the wire carries what
   was signed. Every service but S3 normalizes the path (empty and dot segments) and encodes it once
   more for the canonical request, while the wire keeps it as built; with `s3` (the default for
   service `s3`) the path is neither normalized nor encoded twice, is sent in its RFC 3986 form, and
   the payload hash travels, signed, in `x-amz-content-sha256`. A
   signature is computed at send time, on each page, and never retried; it is scrubbed like a secret.
8. **GraphQL.** An operation with `graphql` (`POST` only, no `body`) stores its document, which is
   parsed ([`graphql.ts`](../../packages/core/src/apivault/protocols/graphql.ts): bounded to 16 KiB,
   depth 32 and 4,000 tokens) and classified: `operationName` is required for several operations,
   a subscription is refused, a `read` may hold queries only, a mutation needs `write` or
   `destructive` risk (so policy holds it for approval as any write), introspection (`__schema`,
   `__type`, also behind fragments) needs `introspection: true`. The agent passes only `variables`,
   validated against a schema derived from (or checked against) the document's variable
   definitions. A persisted document sends only its SHA-256 (`extensions.persistedQuery`). URL
   query parameters named `query`, `operationName`, `variables` or `extensions` (any case) are
   refused on a GraphQL operation, as arguments or fixed values at save and in any form when the
   request is built: servers that read them before the body would otherwise run a document the
   classification never saw.
9. **Inbound webhooks are transport only.** A collection holds at most 10 receivers
   ([`webhook-receivers.ts`](../../packages/core/src/apivault/protocols/webhook-receivers.ts)):
   `standard_webhooks` (its `whsec_` secret generated and answered once unless given) or
   `hmac_sha256` (the sender's secret, a signed-content template with `{body}`). A timestamp or
   delivery id header is accepted only when the signed content covers it (`{timestamp}`, `{id}`):
   an unsigned one could be refreshed on a captured delivery to pass the tolerance and look new. A
   delivery's id is the sender's signed id, kept when it is a short token (`[A-Za-z0-9._:-]`, at
   most 128) and stored as its SHA-256 otherwise, or with none the SHA-256 of the signed content,
   never of the signature as sent, so re-spelling a signature cannot defeat duplicate suppression.
   **A receiver URL is not a secret**: it sits in sender dashboards and logs, and only the
   signature authorizes a delivery. So nothing a stranger sends may spend the real sender's
   allowance. The public URL `POST /api/v1/api-hooks/{hook}` takes no token: the body is capped at
   1 MiB before any lookup; an id found unknown recently is answered 404 without a lookup, and a
   client network that asked for 30 unknown ids in a minute is answered 429 before it
   ([`webhook-admission.ts`](../../packages/core/src/apivault/protocols/webhook-admission.ts),
   bounded and per isolate); then one receiver read, the client network's own pre-verification
   allowance for that receiver (600 per minute, in memory), signature, timestamp tolerance (300 s by
   default) and delivery id are checked, and only a verified delivery is charged to the receiver's
   `api_webhook` rate limit (120 per minute); the receiver's own cap applies, and one
   `INSERT ... ON CONFLICT DO NOTHING` stores the sealed payload, so a repeated delivery id is
   answered `200 duplicate: true` and stored once. A delivery costs at most four D1 calls. Deliveries
   are kept for the receiver's retention (7 days by default, 30 at most) and purged by the scheduled
   maintenance (one bounded statement per run, deferred when the run budget cannot afford it). They
   surface only as history, through the management routes (the payload with the receiver secret
   scrubbed) and `api_webhooks` (metadata only: a short delivery id and the media type, never other
   sender-chosen text); a delivery never starts a call, a workflow or an agent. Outbound webhooks remain ordinary REST operations.
10. **Device route.** A device route places only its own reference credential
    ([ADR 0041](0041-api-vault-device-route.md)), so protocol credentials are not routable on a
    device; GraphQL operations are, and a device-routed GraphQL operation answers
    `protocol_disabled` while `graphql` is not staged. A draft test never sends an OAuth or protocol
    credential (`409 protocol_unsupported`).
11. **Equivalent permissions.** Every route is behind the management gate (`mcp:manage`, and
    `separation_of_duties` for a token that can invoke). The MCP management tools dispatch in process
    to the same routes; `api_webhooks` (offered with `webhooks` staged) lists, reads, lists
    deliveries and deletes, and refuses `create` with `credential_not_accepted`. The console accepts a
    protocol credential as a JSON document and sends it once to the route that seals it. The cases
    are in [`api-vault-contract.json`](../conformance/api-vault-contract.json).

## Consequences

- Secrets, tokens, sessions, cookies and signatures stay sealed or in memory for one call; the tests
  look for every issued value in answers, tool results, audit rows, history, session rows and logs.
- A provider that refuses tokens or logins is paused rather than hammered; the pause is per
  credential session, so another environment is unaffected.
- The protocol state adds one session read per call, and one write when a token, session or jar
  changes. A webhook delivery is bounded in bytes, D1 calls and rate.
- The Go CLI runs the same contract file: its runner needs the `protocols` gateway kind and the
  `webhooks.*` operations before it can pass the new cases.

## Rollback

Remove a name from `API_VAULT_PROTOCOLS` (or unset it): stored credentials, GraphQL operations,
receivers and deliveries stay, but nothing of that protocol is sent or accepted (`protocol_disabled`,
404 for the receiver URL). Delete a receiver to drop its deliveries at once. Migration `0054` is
additive and stays in place.
