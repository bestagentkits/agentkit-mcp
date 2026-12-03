const SENSITIVE_PARAM =
  /token|key|secret|sig|code|pass|pwd|auth|credential|session|cookie|jwt|assertion|nonce|state|otp|ticket/i;

/** Whether a query parameter name looks like it carries a secret. Deliberately broad. */
export function isSensitiveParamName(name: string): boolean {
  return SENSITIVE_PARAM.test(name);
}

/** Replacement for the value of a sensitive query parameter. */
export const REDACTED = 'REDACTED';

/**
 * A URL that is safe to log: userinfo and fragment removed, and the value of every query parameter
 * whose name looks sensitive (token, key, secret, signature, code, password, auth, ...) replaced with
 * `REDACTED`. Matching is deliberately broad; over-redaction is the safe failure. Input that is not
 * an absolute URL yields `[invalid url]` instead of echoing it.
 */
export function redactUrl(input: string | URL): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return '[invalid url]';
  }
  url.username = '';
  url.password = '';
  url.hash = '';
  if (url.search) {
    const params = new URLSearchParams();
    for (const [name, value] of url.searchParams) {
      params.append(name, SENSITIVE_PARAM.test(name) ? REDACTED : value);
    }
    url.search = params.toString();
  }
  return url.href;
}
