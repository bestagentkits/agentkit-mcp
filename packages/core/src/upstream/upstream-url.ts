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

/**
 * Words that mark a query parameter as a credential when they appear as a whole word of its name
 * (split on `-`, `_`, `.` and camelCase). Whole-word matching keeps harmless names such as `keyword`,
 * `design` or `region_code` intact, because rewriting them would make the gateway call a different URL.
 */
const CREDENTIAL_WORDS = new Set([
  'apikey',
  'assertion',
  'auth',
  'authorization',
  'cookie',
  'credential',
  'credentials',
  'jwt',
  'key',
  'otp',
  'pass',
  'passwd',
  'password',
  'pwd',
  'secret',
  'session',
  'sessionid',
  'sid',
  'sig',
  'signature',
  'ticket',
  'token',
]);
const CREDENTIAL_SUFFIX = /(token|secret|password|apikey)$/;
/** Names that are credentials only on their own, such as an OAuth authorization `code`. */
const CREDENTIAL_NAMES = new Set(['code']);

/** Whether a query parameter of a stored upstream URL carries a credential. */
export function isCredentialParamName(name: string): boolean {
  const lower = name.toLowerCase();
  if (CREDENTIAL_NAMES.has(lower)) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  // Run-together names such as `accesstoken` or `clientsecret` end in an unambiguous credential word.
  return words.some((word) => CREDENTIAL_WORDS.has(word) || CREDENTIAL_SUFFIX.test(word));
}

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
    if (!isCredentialParamName(name)) return [name, value];
    redacted.add(name);
    return [name, REDACTED_VALUE];
  });
  // Re-serialize only when something changed, so untouched URLs keep their exact encoding.
  if (redacted.size > 0) url.search = new URLSearchParams(params).toString();
  return { url: url.toString(), redactedParams: [...redacted] };
}
