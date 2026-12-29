import type {
  ConnectionView,
  OAuthCompleteResult,
  OAuthRenewResult,
  OAuthStartResult,
} from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, KeyValues, Panel, Status, Time, useNow } from '../components.js';
import { safeExternalUrl } from '../links.js';
import { useChange, useConsole } from '../state.js';

/** A one-time confirmation code as the callback page shows it: short, visible ASCII. */
export const CONFIRMATION_CODE = /^[\x21-\x7e]{1,64}$/;

/**
 * The upstream OAuth flow, step by step: the gateway starts it and returns the authorization page;
 * the person opens it in a new tab and approves; the gateway's page then finishes it with this
 * console session (signed in as the owner), and this panel re-reads the connection. A gateway
 * without "Sign in with AgentKit" shows a one-time code instead, entered here. The console never
 * opens a window by itself and never sees the grant.
 */
export function OAuthPanel({ connection, onChanged }: { connection: ConnectionView; onChanged: () => void }) {
  const { client } = useConsole();
  const now = useNow();
  const id = connection.id;
  const [scope, setScope] = useState('');
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [code, setCode] = useState('');
  const [started, setStarted] = useState<OAuthStartResult | null>(null);
  const starting = useChange<OAuthStartResult>();
  const completing = useChange<OAuthCompleteResult>();
  const renewing = useChange<OAuthRenewResult>();

  const renew = async () => {
    const result = await renewing.run('Renew authorization', () =>
      client.post('POST /connections/{id}/oauth/renew', { id }),
    );
    if (result) onChanged();
  };

  const start = async () => {
    const body = {
      ...(scope.trim() ? { scope: scope.trim() } : {}),
      ...(clientId.trim()
        ? { client: { id: clientId.trim(), ...(clientSecret ? { secret: clientSecret } : {}) } }
        : {}),
    };
    // A client secret leaves the page with this request; the form forgets it whatever the answer.
    setClientSecret('');
    setStarted(null);
    completing.clear();
    const result = await starting.run('Start authorization', () =>
      client.post('POST /connections/{id}/oauth/start', { id }, body),
    );
    if (result?.ok) setStarted(result.data);
  };

  const complete = async () => {
    const value = code.trim();
    setCode('');
    const result = await completing.run('Finish authorization', () =>
      client.post('POST /connections/{id}/oauth/complete', { id }, { code: value }),
    );
    if (result) onChanged();
    if (result?.ok) setStarted(null);
  };

  const authorizationUrl = safeExternalUrl(started?.authorizationUrl);
  const reconnect = connection.authType === 'oauth';

  return (
    <Panel title="Authentication" id="authentication">
      <p class="meta">
        {connection.status === 'auth_required'
          ? 'The server asked for authorization. '
          : reconnect
            ? 'This connection uses an OAuth grant. '
            : ''}
        A refreshable grant renews itself when the gateway uses it; <strong>Renew now</strong> renews it at once with
        its refresh token. Reconnect to replace the grant, for example after it was revoked or can no longer be renewed.
      </p>
      {reconnect ? (
        <>
          <button
            type="button"
            onClick={renew}
            disabled={renewing.busy !== null || starting.busy !== null || completing.busy !== null}
            aria-busy={renewing.busy !== null}
          >
            {renewing.busy ? 'Renewing…' : 'Renew now'}
          </button>
          {renewing.last ? (
            <ChangeOutcome
              label={renewing.last.label}
              result={renewing.last.result}
              success={(data) =>
                data.renewed ? (
                  <>
                    <Status tone="ok">renewed</Status> The gateway holds a fresh access token, valid until{' '}
                    <Time value={data.health.auth.oauth?.expiresAt ?? null} now={now} exact />.
                  </>
                ) : (
                  <>
                    <Status tone="ok">current</Status> Another request renewed the grant at the same moment, so this one
                    sent no second renewal. The grant is valid until{' '}
                    <Time value={data.health.auth.oauth?.expiresAt ?? null} now={now} exact />.
                  </>
                )
              }
            />
          ) : null}
        </>
      ) : null}
      <details>
        <summary>Advanced: scope and a registered client</summary>
        <div class="filters">
          <label class="field">
            Scope (optional)
            <input
              value={scope}
              maxLength={1024}
              autocomplete="off"
              onInput={(e: InputEvent) => setScope(e.currentTarget.value)}
            />
          </label>
          <label class="field">
            Client id (optional)
            <input
              value={clientId}
              maxLength={256}
              autocomplete="off"
              spellcheck={false}
              onInput={(e: InputEvent) => setClientId(e.currentTarget.value)}
            />
          </label>
          <label class="field">
            Client secret (optional)
            <input
              type="password"
              value={clientSecret}
              maxLength={512}
              autocomplete="off"
              onInput={(e: InputEvent) => setClientSecret(e.currentTarget.value)}
            />
          </label>
        </div>
        <p class="meta">
          Only for servers that do not register clients themselves. The secret is sealed on the gateway and never shown.
        </p>
      </details>
      <button
        type="button"
        onClick={start}
        disabled={starting.busy !== null || completing.busy !== null || renewing.busy !== null}
      >
        {starting.busy ? 'Starting…' : reconnect ? 'Reconnect with OAuth' : 'Authorize with OAuth'}
      </button>
      {starting.last && !starting.last.result.ok ? (
        <ChangeOutcome label={starting.last.label} result={starting.last.result} success={() => null} />
      ) : null}
      {started ? (
        <section class="notice" aria-label="Finish authorization">
          <KeyValues
            items={[
              ['Authorization server', <code>{started.issuer}</code>],
              ['Requested scope', started.scope ?? 'the server’s default'],
              ['Link expires', <Time value={started.expiresAt} now={now} exact />],
            ]}
          />
          <ol>
            <li>
              {authorizationUrl ? (
                <a class="button" href={authorizationUrl} target="_blank" rel="noopener noreferrer">
                  Open the authorization page
                </a>
              ) : (
                <span class="meta">The gateway returned an authorization address the console will not open.</span>
              )}{' '}
              and approve access. It opens in a new tab.
            </li>
            <li>
              Press <strong>Continue</strong> on the gateway’s page; it finishes there and says when the connection is
              ready. Then{' '}
              <button
                type="button"
                onClick={() => {
                  setStarted(null);
                  onChanged();
                }}
              >
                refresh this connection
              </button>
              .
            </li>
            <li>
              Only if the page shows a one-time confirmation code instead, enter it here. Never give that code to anyone
              else.
              <form
                aria-label="Confirmation code"
                class="filters"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (CONFIRMATION_CODE.test(code.trim())) complete();
                }}
              >
                <label class="field">
                  Confirmation code
                  <input
                    value={code}
                    maxLength={64}
                    autocomplete="off"
                    spellcheck={false}
                    onInput={(e: InputEvent) => setCode(e.currentTarget.value)}
                  />
                </label>
                <button
                  type="submit"
                  class="primary"
                  disabled={!CONFIRMATION_CODE.test(code.trim()) || completing.busy !== null}
                >
                  {completing.busy ? 'Finishing…' : 'Finish authorization'}
                </button>
              </form>
            </li>
          </ol>
        </section>
      ) : null}
      {completing.last ? (
        <ChangeOutcome
          label={completing.last.label}
          result={completing.last.result}
          success={(data) =>
            data.error ? (
              <>
                <Status tone="warn">authorized</Status> The grant is stored, but the first check failed ({data.error}):{' '}
                {data.message}
              </>
            ) : (
              <>
                <Status tone="ok">authorized</Status> The server answered; {data.catalog?.total ?? 0} tools catalogued.
              </>
            )
          }
        />
      ) : null}
    </Panel>
  );
}
