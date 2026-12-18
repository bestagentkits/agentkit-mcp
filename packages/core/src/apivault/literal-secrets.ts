import { scrubCredentialText } from '../audit/audit.js';
import { isCredentialKey } from '../modules/gateway/response-cache.js';

/**
 * Literal secrets in a REST definition (ADR 0034): a fixed header, a fixed query value or an
 * environment variable is stored in clear, shown in views, approvals and the export, and is not
 * scrubbed from answers, so it must never hold a credential. The one place a secret belongs is an
 * environment's (or the connection's) sealed credential.
 */

/**
 * Header names that carry a credential although {@link isCredentialKey} reads them as ordinary
 * words, lower case (`x-auth-token` and `api-key` it already finds).
 */
const CREDENTIAL_HEADER_NAMES = new Set(['x-auth', 'x-token', 'x-session', 'x-session-id', 'x-csrf', 'x-xsrf']);

/** Whether a fixed header, query parameter or variable `name` names a credential. */
export function isCredentialName(name: string): boolean {
  return isCredentialKey(name) || CREDENTIAL_HEADER_NAMES.has(name.toLowerCase());
}

/**
 * Whether `value` looks like a credential: the audit scrubbers would change it (bearer or basic
 * credentials, JWTs, prefixed API keys such as `sk_live_...`, URL userinfo or sensitive query
 * values). The same rule refuses literal credentials in workflow templates.
 */
export function looksLikeCredential(value: string): boolean {
  return scrubCredentialText(value, []) !== value;
}

/** The message a refused literal secret gets: where the secret belongs instead. */
export const LITERAL_SECRET_HINT =
  'store secrets as the environment credential (PUT /connections/{id}/environments/{envId}/credential), never in a fixed value or variable';

/** `value`, or `[redacted]` when it, or the name it is stored under, looks like a credential. */
export function exportableValue(name: string, value: string): string {
  return isCredentialName(name) || looksLikeCredential(value) ? '[redacted]' : value;
}
