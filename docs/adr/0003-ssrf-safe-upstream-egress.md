# ADR 0003: SSRF-safe upstream egress

Status: proposed. Records a decision already implemented; the owner accepts or revises it.

## Context

Users choose the URLs of their upstream MCP servers, so every upstream request is an
attacker-controlled destination. The gateway must not reach private networks, cloud metadata,
itself, or leak a stored credential to a host the user did not choose. Workers `fetch` exposes no
DNS pinning ([ADR 0001](0001-portable-stateless-gateway.md)).

## Decision

All upstream traffic goes through one guarded fetch
([`safe-fetch.ts`](../../packages/core/src/net/safe-fetch.ts)) built per connection
([`context.ts`](../../packages/core/src/modules/gateway/context.ts)):

1. **Destination checks before every hop**
   ([`destination-policy.ts`](../../packages/core/src/net/destination-policy.ts),
   [`ip.ts`](../../packages/core/src/net/ip.ts)): HTTPS only; no embedded credentials; private,
   loopback, link-local (including metadata), multicast and reserved literals refused; single-label,
   `localhost`, `.local`, `.internal` and `home.arpa` names refused.
2. **Own hosts are denied.** The resource host and every `ALLOWED_HOSTS` entry join the denied
   suffixes, so the gateway cannot call itself or recurse through an alias.
3. **A DNS-over-HTTPS check** ([`dns.ts`](../../packages/core/src/net/dns.ts)) refuses names that
   resolve to any non-public address and fails closed when the lookup fails or is empty.
4. **Redirects are re-validated hop by hop**, capped, and a request carrying any header outside a
   small protocol allowlist never follows a cross-origin redirect.
5. **Budgets:** a total timeout and a streamed response byte cap.
6. **Private networks only for loopback development** (`UPSTREAM_ALLOW_PRIVATE_NETWORKS`, refused
   unless the resource URL is loopback; [`config.ts`](../../packages/core/src/config.ts)).
7. The same check runs when a connection is created, so a bad URL is refused before it is stored
   ([`rest-connections.ts`](../../packages/core/src/modules/gateway/rest-connections.ts)).

## Rejected alternatives

- **Allowlist of upstream hosts:** safe but defeats the product; an operator can still add one later
  as an instance policy.
- **Trusting the DNS check alone:** it is advisory on Workers because the runtime resolves again on
  connect.

## Consequences

- **Residual risk:** DNS rebinding between check and connect cannot be closed on Workers. Literal
  and hostname checks, redirect re-validation and network egress controls stay the primary
  defenses there.
- **Node pins the checked address.** The Node adapter gives the guard an undici-based `fetch` whose
  connect-time `lookup` applies the same address policy (`isPermittedAddress`), so the connection
  goes only to an address that passed the check. Network-layer egress rules stay recommended as
  defense in depth for a self-hosted container.
- Upstreams on private networks are unsupported on public instances by design.
- The DoH resolver is an external dependency; when it is unreachable, new upstream requests fail
  closed.
