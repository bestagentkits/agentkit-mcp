import type { ParsedUriTemplate } from '../../catalog/catalog-items.js';
import { CONNECTION_NAME } from '../../upstream/connection-model.js';
import { matchUriTemplate } from './uri-template.js';

/**
 * The gateway's resource URI scheme. First-party resources live under `agentkit-mcp://gateway/`;
 * a federated upstream resource is `agentkit-mcp://upstream/<connection>/<encoded original URI>`,
 * where the original URI is percent-encoded as one opaque segment, so a wrapped URI never resolves
 * against anything and two connections can never share one.
 */
export const GATEWAY_URI_SCHEME = 'agentkit-mcp';
export const FIRST_PARTY_URI_PREFIX = `${GATEWAY_URI_SCHEME}://gateway/`;
export const UPSTREAM_URI_PREFIX = `${GATEWAY_URI_SCHEME}://upstream/`;

const GATEWAY_SCHEME = /^agentkit-mcp:/i;

/** Whether a URI belongs to the gateway (the scheme is case-insensitive, as in every URI). */
export function isGatewayUri(uri: string): boolean {
  return GATEWAY_SCHEME.test(uri);
}

/** The gateway URI of one upstream resource. */
export function wrapResourceUri(connectionName: string, uri: string): string {
  return `${UPSTREAM_URI_PREFIX}${connectionName}/${encodeURIComponent(uri)}`;
}

/**
 * The gateway URI template of one upstream template: the literal text is percent-encoded like a
 * resource URI and every expression is kept, so a host expands the wrapped template exactly as it
 * would the original.
 */
export function wrapUriTemplate(connectionName: string, template: ParsedUriTemplate): string {
  const body = template.parts.map((part) => ('literal' in part ? encodeURIComponent(part.literal) : part.expression));
  return `${UPSTREAM_URI_PREFIX}${connectionName}/${body.join('')}`;
}

/** The connection name and the encoded remainder of a federated URI, or null when it is not one. */
export function splitUpstreamUri(uri: string): { connectionName: string; rest: string } | null {
  if (!uri.startsWith(UPSTREAM_URI_PREFIX)) return null;
  const tail = uri.slice(UPSTREAM_URI_PREFIX.length);
  const slash = tail.indexOf('/');
  if (slash <= 0) return null;
  const connectionName = tail.slice(0, slash);
  const rest = tail.slice(slash + 1);
  return CONNECTION_NAME.test(connectionName) && rest.length > 0 ? { connectionName, rest } : null;
}

/** The original URI of a wrapped resource remainder, or null when it does not decode. */
export function unwrapResourceUri(rest: string): string | null {
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

/**
 * The upstream URI a host meant when it expanded a wrapped template into `rest`, or null when
 * `rest` is not exactly an RFC 6570 expansion of it whose values keep to their expression types and
 * whose URI keeps the template's scheme, authority and path structure (see `uri-template.ts`). The
 * wrapped template's literal text is percent-encoded and its expressions are the original ones, so
 * the values recovered from `rest` expand the original template into the URI the upstream reads.
 */
export function expandFromWrapped(rest: string, template: ParsedUriTemplate): string | null {
  return matchUriTemplate(rest, template, encodeURIComponent);
}
