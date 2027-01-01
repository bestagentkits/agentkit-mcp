import { useEffect, useState } from 'preact/hooks';
import type { ConsoleClient, Failure, SessionView } from './api.js';
import { AuthFrame, FailureNotice, type InputEvent } from './components.js';
import { keepPrefill } from './prefill.js';
import { GITHUB_INTERRUPTED_PATH, GITHUB_PATH } from './router.js';

/** Why the gateway refused a sign-in, in words a person can act on. */
export function signInMessage(failure: Failure): string {
  return signInErrorMessage(failure.code) ?? failure.message;
}

/**
 * The words for a sign-in refusal code, from a pasted token or from `/console/callback`
 * (`?signin_error=`), or undefined for a code the console does not know.
 */
export function signInErrorMessage(code: string): string | undefined {
  switch (code) {
    case 'invalid_token':
      return 'The gateway did not accept this token: it is malformed, expired, for another audience, or signed by another issuer.';
    case 'principal_not_allowed':
      return 'Only a person (a user access token) may sign in to the console; agent and service tokens may not.';
    case 'separation_of_duties':
      return 'This token can call tools (it holds mcp:invoke). Use a token without mcp:invoke, so a browser session never carries agent authority.';
    case 'insufficient_scope':
      return 'This token holds neither mcp:manage nor observability:read, so the console would have nothing to show.';
    case 'token_too_large':
      return 'This token is longer than the console accepts.';
    case 'forbidden_origin':
      return 'The sign-in came from another site and was refused.';
    case 'authorization_denied':
      return 'Sign-in was cancelled or not approved at AgentKit.';
    case 'authorization_failed':
      return 'AgentKit did not complete the sign-in. Try again.';
    case 'login_expired':
      return 'The sign-in took too long or was started in another browser. Try again.';
    case 'state_mismatch':
      return 'The sign-in answer did not match the sign-in this browser started, so it was refused. Try again.';
    case 'exchange_failed':
      return 'AgentKit did not issue a token for this sign-in. Try again.';
    case 'temporarily_unavailable':
      return 'AgentKit or the gateway is unavailable right now. Try again shortly.';
    case 'rate_limited':
      return 'Too many sign-ins in a short time. Wait a minute and try again.';
    case 'audit_unavailable':
      return 'The sign-in could not be recorded in the audit log, so no session was opened. Try again later.';
    default:
      return undefined;
  }
}

/** The `signin_error` the callback sent the page back with, removed from the address bar once read. */
function takeCallbackError(): string | null {
  if (typeof location === 'undefined') return null;
  const url = new URL(location.href);
  const code = url.searchParams.get('signin_error');
  if (code === null) return null;
  url.searchParams.delete('signin_error');
  history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`);
  return code;
}

/** The pages a link may fill in (`?url=`, `?name=`, `?engine=`): their query comes back with them. */
const PREFILLED = new Set(['/console/connections/new', '/console/databases/new', '/console/ssh']);

/**
 * The SSO entry, carrying the page the person opened (such as a consent link) as `return_to`, so the
 * gateway sends them back there after sign-in. The gateway checks the path again before using it, and
 * keeps of a prefilled page's query only the parameters it knows.
 * What GitHub added to the address stays behind: the page is only told that connecting was interrupted.
 */
export function loginHref(
  pathname: string = typeof location === 'undefined' ? '' : location.pathname,
  search: string = typeof location === 'undefined' ? '' : location.search,
): string {
  if (!pathname.startsWith('/console/') || pathname.length > 512) return '/console/login';
  const interrupted = pathname === GITHUB_PATH && new URLSearchParams(search).has('state');
  const query = PREFILLED.has(pathname) && search.length <= 1700 ? search : '';
  return `/console/login?return_to=${encodeURIComponent(interrupted ? GITHUB_INTERRUPTED_PATH : `${pathname}${query}`)}`;
}

/** Scope names as code, joined with commas and a final "and". */
function ScopeList({ scopes }: { scopes: readonly string[] }) {
  return (
    <>
      {scopes.map((scope, index) => (
        <span key={scope}>
          {index > 0 ? (index === scopes.length - 1 ? ' and ' : ', ') : null}
          <code>{scope}</code>
        </span>
      ))}
    </>
  );
}

/** How long the page waits to learn which ways in there are before it offers the token field alone. */
const OPTIONS_TIMEOUT_MS = 5000;

export function SignIn({
  client,
  ended = false,
  onSignedIn,
}: {
  client: ConsoleClient;
  /** A session was lost while the console was open. */
  ended?: boolean;
  onSignedIn: (session: SessionView) => void;
}) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [callbackError] = useState(takeCallbackError);
  const [sso, setSso] = useState(false);
  /** `late`: the token field was shown before the answer came, so it must stay where it is. */
  const [options, setOptions] = useState<'waiting' | 'late' | 'known'>('waiting');
  const [scopes, setScopes] = useState<readonly string[]>(['mcp:manage', 'observability:read']);
  /** Community sign-in (GitHub, Google); empty where people sign in with AgentKit. */
  const [providers, setProviders] = useState<readonly string[]>([]);

  // Keep what a link filled in, in case sign-in does not come straight back with the query.
  useEffect(() => keepPrefill(location.pathname, location.search), []);

  useEffect(() => {
    let live = true;
    const giveUp = window.setTimeout(() => setOptions('late'), OPTIONS_TIMEOUT_MS);
    client.signInOptions().then((answer) => {
      if (!live) return;
      window.clearTimeout(giveUp);
      setOptions((now) => (now === 'waiting' ? 'known' : now));
      if (!answer.ok) return;
      setSso(answer.data.authorizationServer === true);
      if (Array.isArray(answer.data.providers)) setProviders(answer.data.providers);
      if (Array.isArray(answer.data.scopes) && answer.data.scopes.length > 0) setScopes(answer.data.scopes);
    });
    return () => {
      live = false;
      window.clearTimeout(giveUp);
    };
  }, [client]);

  const submit = async (event: Event) => {
    event.preventDefault();
    const value = token.trim();
    if (!value) return;
    setBusy(true);
    setFailure(null);
    const answer = await client.signIn(value);
    setBusy(false);
    // The token leaves the page as soon as the gateway has answered, whatever the answer.
    setToken('');
    if (answer.ok) onSignedIn(answer.data.session);
    else setFailure(answer);
  };

  const tokenForm = (
    <>
      <p>
        Paste an access token issued to you for this gateway. It must be a user token for this gateway's audience, hold{' '}
        <code>mcp:manage</code> or <code>observability:read</code>, and must not hold <code>mcp:invoke</code>.
      </p>
      <p class="meta">
        The gateway checks the token, then keeps it sealed in an HttpOnly cookie for at most eight hours or until the
        token expires. This page never stores it.
      </p>
      <form onSubmit={submit} aria-label="Sign in with an access token">
        <label class="field-label" for="console-token">
          Access token
        </label>
        <input
          id="console-token"
          type="password"
          autocomplete="off"
          spellcheck={false}
          required
          maxLength={2400}
          value={token}
          onInput={(event: InputEvent) => setToken(event.currentTarget.value)}
        />
        <button
          type="submit"
          class={sso ? 'button-block' : 'primary button-block'}
          disabled={busy || token.trim() === ''}
          aria-busy={busy}
        >
          {busy ? 'Checking…' : 'Sign in'}
        </button>
      </form>
    </>
  );

  // Nothing to type into until it is known where the token field goes: a field that moves loses what
  // was typed and the focus.
  if (options === 'waiting') {
    return (
      <AuthFrame busy>
        <p class="meta" role="status">
          Loading the ways to sign in…
        </p>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame>
      <h1>Sign in to your console</h1>
      <p class="tagline">See what your agents did, and decide what they may do next.</p>
      {callbackError !== null ? (
        <div class="notice notice-error" role="alert">
          {signInErrorMessage(callbackError) ?? 'The sign-in did not complete. Try again.'}
        </div>
      ) : null}
      {ended ? (
        <div class="notice notice-warn" role="status">
          Your session ended. Sign in again to continue.
        </div>
      ) : null}
      {/* A full navigation: the gateway redirects to sign-in, so the in-app router must not take it. */}
      {sso ? (
        <a class="button-primary button-block" href={loginHref()} data-native="true">
          Sign in with {providers.length ? providers.join(' or ') : 'AgentKit'}
        </a>
      ) : null}
      {sso && !providers.length ? <p class="meta">No password needed: use GitHub, Google or an email code.</p> : null}
      {sso && options === 'known' ? (
        <details class="sign-in-fallback">
          <summary>Use an access token</summary>
          {tokenForm}
        </details>
      ) : (
        tokenForm
      )}
      {sso ? (
        <details class="sign-in-more">
          <summary>What the console may do</summary>
          <p class="meta">
            It asks only for <ScopeList scopes={scopes} />, never <code>mcp:invoke</code>. The gateway keeps your tokens
            sealed in an HttpOnly cookie and renews the access token as it expires, for at most eight hours. Signing out
            revokes the renewal {providers.length ? 'at this gateway' : 'at AgentKit'}.
          </p>
        </details>
      ) : null}
      {failure ? (
        failure.kind === 'offline' || failure.kind === 'rate_limited' || failure.kind === 'unavailable' ? (
          <FailureNotice failure={failure} />
        ) : (
          <div class="notice notice-error" role="alert">
            {signInMessage(failure)}
          </div>
        )
      ) : null}
      <p class="sign-in-host">{window.location.host}</p>
    </AuthFrame>
  );
}
