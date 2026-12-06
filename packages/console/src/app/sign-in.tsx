import { useState } from 'preact/hooks';
import type { ConsoleClient, Failure, SessionView } from './api.js';
import { FailureNotice, type InputEvent } from './components.js';

/** Why the gateway refused a sign-in, in words a person can act on. */
export function signInMessage(failure: Failure): string {
  switch (failure.code) {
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
    default:
      return failure.message;
  }
}

export function SignIn({ client, onSignedIn }: { client: ConsoleClient; onSignedIn: (session: SessionView) => void }) {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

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

  return (
    <main id="main" class="sign-in panel" tabIndex={-1}>
      <h1>Sign in to the console</h1>
      <p>
        Paste an access token issued to you for this gateway. It must be a user token for this gateway's audience, hold{' '}
        <code>mcp:manage</code> or <code>observability:read</code>, and must not hold <code>mcp:invoke</code>.
      </p>
      <p class="meta">
        The gateway checks the token, then keeps it sealed in an HttpOnly cookie for at most eight hours or until the
        token expires. This page never stores it.
      </p>
      <form onSubmit={submit} aria-label="Sign in">
        <label class="field" for="console-token">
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
        <button type="submit" class="primary" disabled={busy || token.trim() === ''} aria-busy={busy}>
          {busy ? 'Checking…' : 'Sign in'}
        </button>
      </form>
      {failure ? (
        failure.kind === 'offline' || failure.kind === 'rate_limited' || failure.kind === 'unavailable' ? (
          <FailureNotice failure={failure} />
        ) : (
          <div class="notice notice-error" role="alert">
            {signInMessage(failure)}
          </div>
        )
      ) : null}
    </main>
  );
}
