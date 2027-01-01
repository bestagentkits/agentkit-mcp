/**
 * The one error envelope of the management API, MCP tool errors and batch items:
 *
 * ```json
 * {"code": "policy_denied", "message": "...", "remediation": "...", "retryable": false, "details": {...}}
 * ```
 *
 * - `code` is machine-readable (`[a-z_]+`); `message` is gateway-written and never carries a
 *   credential; `remediation` is the next step when the gateway knows one.
 * - `retryable` says whether repeating the *same* request later can succeed without anything else
 *   changing (a rate limit, a gateway or store that is temporarily unavailable, a read whose outcome
 *   is unknown). A refusal that needs a different request, a person's decision or a new approval is
 *   never retryable.
 * - `details` holds machine-readable facts about the failure (an HTTP status, a batch index), never
 *   a submitted value.
 *
 * A management API body carries these fields at its top level, with `error` equal to `code` for
 * older clients (`{error, code, message, retryable, ...}`); an MCP tool error and a batch item carry
 * them under `error` (`{error: {code, message, retryable, ...}}`). {@link envelopeOf} reads either.
 */
export interface ErrorEnvelope {
  code: string;
  message: string;
  remediation?: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

/** Codes whose identical repetition can succeed later on its own. */
const RETRYABLE_CODES = new Set([
  'rate_limited',
  'temporarily_unavailable',
  'gateway_unavailable',
  'unavailable',
  'store_unavailable',
]);

/** Next steps for codes every interface answers the same way; a route or tool may give its own. */
const REMEDIATIONS: Record<string, string> = {
  insufficient_scope: 'Sign in again from this client, approve the scope the message names, then repeat the request.',
  separation_of_duties:
    'Ask the user to do this in the web console (/console), signed in as themselves: its sign-in cannot invoke tools and is not the client that asked. A management client needs a token with mcp:manage and without mcp:invoke.',
  invalid_token: 'Sign in again or mint a new access token.',
  rate_limited: 'Wait for retryAfter seconds, then repeat the request.',
  not_found: 'List the collection, operation, environment or version again and use an id it returns.',
  not_rest_connection: 'Operations and environments belong to REST collections; pick a collection of kind rest.',
  name_taken: 'Choose another name, or update the existing item instead.',
  limit_reached: 'Delete an item you no longer need, then repeat the request.',
  import_stale: 'Preview again and apply the digest the new preview returns.',
  version_stale: 'Read the item again, check what changed, then repeat the change against its current state.',
  environment_active: 'Activate another environment first.',
  invalid_request: 'Fix the fields the message names and repeat the request.',
  credential_not_accepted:
    'Set credentials in the console or with the management API from a person; never pass a secret through an agent.',
  audit_unavailable: 'Read the item again before repeating the change: the message says whether it was applied.',
  gateway_unavailable: 'Repeat the request shortly; the gateway could not open its keyring or store.',
};

/** Whether `code` (answered with HTTP `status`, when there is one) is worth repeating unchanged. */
export function isRetryableCode(code: string, status?: number): boolean {
  if (RETRYABLE_CODES.has(code)) return true;
  // A 503 means "try again later" unless it says the change may already be applied.
  return status === 503 && code !== 'audit_unavailable';
}

/** The next step for `code`: a missing scope is named where the refusal says which one. */
export function remediationFor(code: string, facts?: Record<string, unknown>): string | undefined {
  if (code === 'insufficient_scope' && facts) {
    const scopes = facts.scopes ?? facts.scope ?? facts.requiredScope;
    const named = Array.isArray(scopes) ? scopes.join(' ') : typeof scopes === 'string' ? scopes : '';
    if (named) return `Sign in again from this client, approve ${named}, then repeat the request.`;
  }
  return REMEDIATIONS[code];
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** Fields of the management API's error body that belong to the envelope, not to `details`. */
const TOP_LEVEL = new Set(['error', 'code', 'message', 'remediation', 'retryable', 'details']);

/**
 * The envelope of a management API body (`{error: "<code>", message, ...}`), an MCP tool error
 * (`{error: {code, message, ...}}`) or a batch item, or null when `body` is none of them. Other
 * top-level fields of a management body (`retryAfter`, ...) are read as `details`.
 */
export function envelopeOf(body: unknown, status?: number): ErrorEnvelope | null {
  const outer = record(body);
  if (!outer) return null;
  const nested = record(outer.error);
  const source = nested ?? outer;
  const code = nested ? nested.code : typeof outer.code === 'string' ? outer.code : outer.error;
  if (typeof code !== 'string') return null;
  const message = typeof source.message === 'string' ? source.message : code;
  const remediation =
    typeof source.remediation === 'string'
      ? source.remediation
      : remediationFor(code, { ...(record(source.details) ?? {}), ...source });
  const retryable = typeof source.retryable === 'boolean' ? source.retryable : isRetryableCode(code, status);
  const extra = Object.fromEntries(Object.entries(source).filter(([key]) => !TOP_LEVEL.has(key)));
  const details = { ...(record(source.details) ?? {}), ...extra };
  return {
    code,
    message,
    ...(remediation ? { remediation } : {}),
    retryable,
    ...(Object.keys(details).length > 0 ? { details } : {}),
  };
}

/**
 * A management API error body with the envelope's fields added beside `error` and `message`:
 * `code`, `retryable`, and `remediation` when the route gave none and one is known. Existing fields
 * (such as `retryAfter`) are kept, so older clients read the same body as before.
 */
export function structuredErrorBody(
  body: Record<string, unknown>,
  status: number,
  /** The scopes a `WWW-Authenticate` challenge asks for, when the body does not carry them. */
  challenged?: string,
): Record<string, unknown> {
  const code = body.error;
  if (typeof code !== 'string') return body;
  const remediation =
    typeof body.remediation === 'string'
      ? body.remediation
      : remediationFor(code, challenged ? { scope: challenged, ...body } : body);
  return {
    ...body,
    code,
    retryable: typeof body.retryable === 'boolean' ? body.retryable : isRetryableCode(code, status),
    ...(remediation ? { remediation } : {}),
  };
}

/**
 * {@link structuredErrorBody} over a finished Response: a JSON error (4xx or 5xx) whose `error` is a
 * string gets the envelope's fields; any other response is returned as it is.
 */
export async function withStructuredError(response: Response): Promise<Response> {
  if (response.status < 400 || !(response.headers.get('content-type') ?? '').includes('application/json')) {
    return response;
  }
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return response;
  }
  const outer = record(body);
  if (!outer || typeof outer.error !== 'string' || typeof outer.message !== 'string') return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const challenged = /\bscope="([^"]*)"/.exec(headers.get('www-authenticate') ?? '')?.[1];
  return new Response(JSON.stringify(structuredErrorBody(outer, response.status, challenged)), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
