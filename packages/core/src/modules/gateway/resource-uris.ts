import type { ParsedUriTemplate } from '../../catalog/catalog-items.js';
import { CONNECTION_NAME } from '../../upstream/connection-model.js';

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
 * `rest` is not an expansion of it. The encoded literal text must appear in order (the first at the
 * start and the last at the end), each later one at its leftmost occurrence; the text between them
 * is the host's expansion of the expressions, which is put between the original literals unchanged.
 * Because an expression expands the same way inside either template, the result is exactly the
 * original template's expansion, except when an expanded value itself contains the next literal's
 * encoded text: then the leftmost split still yields a URI that matches the original template, with
 * the value's boundary moved. Linear in the length of `rest`; nothing backtracks.
 */
export function expandFromWrapped(rest: string, template: ParsedUriTemplate): string | null {
  // Adjacent expressions share one gap: how the text splits between them does not change the result.
  const segments: Array<{ literal: string } | { gap: true }> = [];
  for (const part of template.parts) {
    if ('literal' in part) segments.push({ literal: part.literal });
    else if (!('gap' in (segments.at(-1) ?? {}))) segments.push({ gap: true });
  }
  let position = 0;
  let original = '';
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index];
    if (!segment) return null;
    if ('gap' in segment) {
      const next = segments[index + 1];
      if (!next || !('literal' in next)) {
        original += rest.slice(position);
        position = rest.length;
        continue;
      }
      const encoded = encodeURIComponent(next.literal);
      const isLast = index + 1 === segments.length - 1;
      const at = isLast ? rest.length - encoded.length : rest.indexOf(encoded, position);
      if (at < position || !rest.startsWith(encoded, at)) return null;
      original += rest.slice(position, at);
      position = at;
      continue;
    }
    const encoded = encodeURIComponent(segment.literal);
    if (!rest.startsWith(encoded, position)) return null;
    if (index === segments.length - 1 && position + encoded.length !== rest.length) return null;
    original += segment.literal;
    position += encoded.length;
  }
  return position === rest.length ? original : null;
}
