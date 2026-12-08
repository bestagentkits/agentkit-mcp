# ADR 0009: First-party Build with AK module and RFC 8693 token exchange

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

Build with AK had its own MCP server: the same listing tools, prompts and resources, on its own
endpoint, behind its own OAuth resource. A user who wanted both AgentKit skills and Build with AK
connected two servers and consented twice. The gateway already serves first-party capabilities as
optional modules ([ADR 0006](0006-optional-modules-and-skills-isolation.md)), but it is a resource
server that never forwards an inbound token ([ADR 0001](0001-portable-stateless-gateway.md)), and
the Build with AK REST API accepts only tokens issued for its own audience. Serving is stateless on
Workers Free, so each call must fit 50 external subrequests and 50 D1 queries per invocation.

## Decision

1. **A `build_with_ak` module, enabled through `MODULES`.** It serves the standalone server's 17
   remote tools under the same names and input schemas (media listing additionally takes optional
   `limit` and `cursor`, an additive extension), its four prompts and its five
   `build-with-ak://` resources. The local-file upload tool of the stdio package is not served.
   Listing contracts and templates are ported from the MIT-licensed toolkit with the notice kept
   next to them.
2. **The API stays the authority.** Ownership, quota, moderation, media processing and analytics
   remain in the Build with AK API. The gateway validates input shape, then calls the API; listing
   and block ids are arguments, never identity.
3. **Token exchange instead of passthrough.** For each remote call the gateway, as a confidential
   client of the same authorization server (`AGENTKIT_MCP_GATEWAY_CLIENT_ID` and
   `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET`, `client_secret_post`), exchanges the caller's token
   (RFC 8693) for an access token on the Build with AK audience. The token endpoint comes from the
   issuer's RFC 8414 metadata and must sit on the issuer's origin. The client lives in
   `packages/core/src/auth` so other first-party modules can reuse it.
4. **Least privilege per call.** Reads request `build-with-ak:read`, writes `build-with-ak:write`,
   one scope per exchange and only one the caller's token already holds. A call without its scope
   gets the HTTP 403 scope challenge naming it, so a host can ask for incremental consent.
5. **Short in-memory cache.** Delegated tokens are cached per isolate, keyed by subject, client,
   grant, audience and scopes, until the earliest of their lifetime, 5 minutes and the subject
   token's expiry. Failures are not cached. Nothing is persisted.
6. **No retried writes.** The API has no idempotency keys, so the gateway never retries a write;
   `expectedDraftRevisionId` and the frozen submitted revision guard concurrent edits.
7. **Gateway error envelope.** Failures use the gateway's typed tool error
   (`{error: {code, message, remediation, ...}}`), keeping the API's error code in `apiCode` and
   the code the standalone server would return in `legacyCode`, so a migrating client keeps its
   error handling without the gateway adopting the standalone `{error, code}` shape.
8. **No gateway approval gate on submit.** `build_with_ak_submit_listing` keeps the standalone
   server's behavior: it carries `destructiveHint` so hosts confirm with the user, the
   `prepare_submission` prompt stops for explicit approval, and the API freezes the revision for
   moderation without publishing it. The gateway's upstream approval policy does not apply.
9. **Warn about a duplicate upstream.** While the module serves, a connection to the standalone
   endpoint is accepted with a `warnings` entry on create, import and refresh naming the remedies
   (delete the connection or disable the module). Discovery keeps listing its tools.

## Consequences

- One connection and one consent give a host skills, the gateway and Build with AK.
- The module works only when the authorization server lets the gateway client exchange for the
  Build with AK audience, issues `build-with-ak:*` on the gateway's audience, and the API accepts
  the gateway as the delegated actor. Until then an operator must leave it off; the module also
  reports itself unavailable unless the client and `BUILD_WITH_AK_AUDIENCE` are configured, so
  listing it in `MODULES` alone never turns it on.
- A cold call costs 3 external subrequests (metadata, exchange, API) and a cached one 1; a media
  upload 7. Each call writes one audit event. All fit Workers Free.
- A cached delegated token lives at most 5 minutes, but the Build with AK API checks on every
  request that the grant behind it is still live, so revoking the grant takes effect at once.
- Error bodies differ from the standalone server's `{error, code}` shape (its code survives as
  `legacyCode`), and slug availability and media listing now call the API instead of always failing
  as the standalone remote server did. The
  [compatibility matrix](../build-with-ak-compatibility.md) lists every difference.
- The gateway now holds a client secret; it is a Worker secret, never enumerable in the parsed
  config and never logged.
