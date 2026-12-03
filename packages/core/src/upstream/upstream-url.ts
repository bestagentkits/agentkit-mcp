/**
 * Normalizes an upstream MCP URL for storage. Credentials never belong in a URL: userinfo is
 * rejected, and values of credential-like query parameters are replaced before the URL is stored
 * or shown. SSRF validation (scheme policy, destination address) is the caller's responsibility.
 */
export interface RedactedUrl {
  url: string;
  /** Names of query parameters whose values were replaced. */
  redactedParams: string[];
}

export const MAX_UPSTREAM_URL_LENGTH = 2048;
export const REDACTED_VALUE = 'REDACTED';

const SENSITIVE_PARAM =
  /token|secret|passw(or)?d|pwd|api[-_]?key|apikey|^key$|auth|credential|signature|^sig$|session|^code$|bearer|jwt/i;

export class UpstreamUrlError extends Error {
  override name = 'UpstreamUrlError';
}

export function redactUpstreamUrl(raw: string): RedactedUrl {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_UPSTREAM_URL_LENGTH) {
    throw new UpstreamUrlError(`URL must be 1 to ${MAX_UPSTREAM_URL_LENGTH} characters`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UpstreamUrlError('URL is not a valid absolute URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UpstreamUrlError('URL must use http or https');
  if (url.username || url.password) {
    throw new UpstreamUrlError('URL must not contain a username or password; store credentials as headers instead');
  }
  url.hash = '';
  const redacted = new Set<string>();
  const params = [...url.searchParams].map(([name, value]): [string, string] => {
    if (!SENSITIVE_PARAM.test(name)) return [name, value];
    redacted.add(name);
    return [name, REDACTED_VALUE];
  });
  // Re-serialize only when something changed, so untouched URLs keep their exact encoding.
  if (redacted.size > 0) url.search = new URLSearchParams(params).toString();
  return { url: url.toString(), redactedParams: [...redacted] };
}
