import { SafeFetchError } from '../../net/errors.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import type { SignableRequest } from './hmac-signing.js';
import type { ProtocolSessionStore, SessionKey } from './session-store.js';

/**
 * The common request interface of the credential protocol adapters (ADR 0044). The cloud adapter
 * builds the request from the stored definitions as for every REST call; just before each request
 * (each page, each retry) leaves, the protocol's authorizer adds what it derives from the sealed
 * credential: an access token, a login session, cookies, a signature. It may obtain a token or a
 * session first, through the same SSRF-guarded, redirect-free fetch and the call's request budget.
 * Everything it derives is pushed into `secrets`, the live list every answer is scrubbed with.
 *
 * Nothing here runs at prepare: preparing a call never touches the network. A refusal while
 * obtaining a session (refused credentials, a paused login) is raised before the API request is
 * sent, as `auth_required`, so it never counts as a call that may have run.
 */
export interface RequestAuthorizer {
  /** Add the credential's derived headers to the request about to be sent. */
  authorize(request: SignableRequest): Promise<void>;
  /** Read what an answer sets for later requests (cookies). */
  absorb(response: Response, url: URL): Promise<void>;
  /**
   * The API refused the request (HTTP 401): forget what was obtained. True when one more attempt
   * with a freshly obtained session may follow; each call retries at most once.
   */
  refused(): Promise<boolean>;
}

export interface AuthorizerDeps {
  sessions: ProtocolSessionStore;
  /** The session key without its kind: owner, connection, environment, holder, the credential's sid and origin. */
  key: Omit<SessionKey, 'kind'>;
  /** The environment's base URL: a login request never leaves it. */
  baseUrl: string;
  now: () => number;
  /** The guarded fetch for token and login requests: no redirect, a small answer cap, the call's budget. */
  fetch: typeof fetch;
  signal: AbortSignal;
  /** The call's live scrub list; derived values are added to it. */
  secrets: string[];
}

/** Renew a token this long before it expires. */
export const TOKEN_SKEW_MS = 60_000;

/** Map a failed token or login request (nothing reached the API) to a gateway-written error. */
export function obtainFailure(error: unknown, what: string): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (error instanceof SafeFetchError) {
    if (error.code === 'blocked_destination' || error.code === 'insecure_scheme' || error.code === 'dns_failed') {
      return new UpstreamError('blocked_destination', `The ${what} destination is refused (${error.code})`);
    }
    if (error.code === 'timeout') return new UpstreamError('timeout', `The ${what} did not answer in time`);
    if (error.code === 'too_many_redirects' || error.code === 'cross_origin_redirect') {
      return new UpstreamError('transport_error', `The ${what} answered with a redirect, which is never followed`);
    }
  }
  return new UpstreamError('transport_error', `The ${what} could not be reached`);
}

/** Pause message for a session whose attempts are paused after repeated refusals. */
export function pausedError(what: string, retryAfter: number, now: number): UpstreamError {
  const seconds = Math.max(1, Math.ceil((retryAfter - now) / 1000));
  return new UpstreamError(
    'auth_required',
    `${what} is paused after repeated refusals; retry after ${seconds} s, or ask a manager to check the stored credential`,
  );
}

/** Token and login requests in flight in this isolate, by session key. */
const inflight = new Map<string, Promise<unknown>>();

/**
 * Run `obtain` once per session key at a time in this isolate: concurrent calls that all find no
 * usable token or session wait for the one request already in flight and share its outcome (the
 * value or the refusal), instead of each sending its own token or login request.
 */
export function singleFlight<T>(key: SessionKey, obtain: () => Promise<T>): Promise<T> {
  const id = JSON.stringify([
    key.owner,
    key.connectionId,
    key.environmentId,
    key.holder,
    key.kind,
    key.sid,
    key.origin,
  ]);
  const running = inflight.get(id);
  if (running) return running as Promise<T>;
  const started = obtain().finally(() => inflight.delete(id));
  inflight.set(id, started);
  return started;
}
