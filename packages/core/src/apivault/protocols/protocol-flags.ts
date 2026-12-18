/**
 * The protocol adapters of API Vault (ADR 0044), each staged on its own: an operator lists the ones
 * an instance serves in `API_VAULT_PROTOCOLS` (comma separated; empty by default). A protocol that is
 * not listed is refused when a credential, operation or receiver would use it, and a stored one is
 * refused before anything is sent, so turning a protocol off never sends a request it governed.
 *
 * - `oauth`: OAuth 2.0 client credentials, and the authorization code flow with PKCE (person consent)
 *   for a REST collection, with refresh and consent renewal;
 * - `login`: dynamic login, a declared login request whose answer is a session token or cookie;
 * - `cookies`: a sealed session cookie jar per owner and environment;
 * - `hmac`: HMAC request signing (a declared template, or AWS Signature Version 4);
 * - `graphql`: GraphQL operations classified query versus mutation from their document;
 * - `webhooks`: inbound webhook receivers (transport only; outbound webhooks are REST operations).
 */
export const API_PROTOCOLS = ['oauth', 'login', 'cookies', 'hmac', 'graphql', 'webhooks'] as const;
export type ApiProtocol = (typeof API_PROTOCOLS)[number];

/** Parse `API_VAULT_PROTOCOLS`: a comma-separated subset of {@link API_PROTOCOLS}; throws on anything else. */
export function parseApiProtocols(raw: string | undefined): ApiProtocol[] {
  const names = (raw ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
  const out: ApiProtocol[] = [];
  for (const name of names) {
    if (!(API_PROTOCOLS as readonly string[]).includes(name)) {
      throw new Error(
        `API_VAULT_PROTOCOLS names an unknown protocol; use a comma-separated list of ${API_PROTOCOLS.join(', ')}`,
      );
    }
    if (!out.includes(name as ApiProtocol)) out.push(name as ApiProtocol);
  }
  return out;
}

/** The refusal a call, credential or definition gets when its protocol is not staged on this instance. */
export function protocolDisabledMessage(protocol: ApiProtocol): string {
  return `The ${protocol} protocol is not enabled on this gateway (API_VAULT_PROTOCOLS)`;
}
