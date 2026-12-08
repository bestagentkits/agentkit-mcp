/** Machine-readable reasons an outbound request was refused or aborted. */
export type SafeFetchErrorCode =
  | 'blocked_destination'
  | 'insecure_scheme'
  | 'too_many_redirects'
  | 'cross_origin_redirect'
  | 'response_too_large'
  | 'timeout'
  | 'dns_failed';

/**
 * Raised by the SSRF guard. Messages name at most the scheme and host of the target, never
 * credentials, paths or query strings, so they are safe to log and to show to an operator.
 */
export class SafeFetchError extends Error {
  readonly code: SafeFetchErrorCode;

  constructor(code: SafeFetchErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SafeFetchError';
    this.code = code;
  }
}

/** `scheme://host[:port]` only: no userinfo, path, query or fragment. */
export function describeTarget(url: URL): string {
  return `${url.protocol}//${url.host}`;
}
