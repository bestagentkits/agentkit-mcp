import type {
  ConnectionTestResult,
  OAuthCompleteResult,
  OAuthStartResult,
  SetupServerView,
} from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, Locked, Panel, Resource, Status, useNow } from '../components.js';
import { formatTime, holds } from '../format.js';
import { safeExternalUrl } from '../links.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { TypedCredentialForm } from './credential-request.js';
import { CONFIRMATION_CODE } from './oauth.js';

const MANAGE = 'mcp:manage';

type Need = SetupServerView['needs'][number];

/** How far one server is: nothing left, something that can wait, or something that stops the run. */
export function serverState(server: Pick<SetupServerView, 'needs' | 'toolsWaiting'>): 'ready' | 'soon' | 'needed' {
  if (server.toolsWaiting > 0 || server.needs.some((need) => need.blocks)) return 'needed';
  return server.needs.length > 0 ? 'soon' : 'ready';
}

/** What is left, in one sentence. */
export function setupSummary(servers: readonly Pick<SetupServerView, 'needs' | 'toolsWaiting'>[]): string {
  const left = servers.filter((server) => serverState(server) === 'needed').length;
  if (left > 0) {
    return `${left} of ${servers.length} ${servers.length === 1 ? 'server' : 'servers'} ${left === 1 ? 'needs' : 'need'} you.`;
  }
  return servers.some((server) => serverState(server) === 'soon')
    ? 'The run can start. Do what is left below first if it will take long.'
    : 'Everything is ready. Go back to your agent and tell it to continue.';
}

/** The gateway's sentence with its time written as everywhere else in the console. */
export const needText = (message: string) =>
  message.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/, (time) => formatTime(time) ?? time);

/** The page of one server, where every other setting is. */
export const serverPage = (server: Pick<SetupServerView, 'kind' | 'connectionId'>) =>
  href(`/${server.kind === 'rest' ? 'api-vault' : 'connections'}/${segment(server.connectionId ?? '')}`);

/**
 * The page behind an agent's one setup link (`/console/setup/{server}/{server}`, ADR 0058): what a run
 * still needs from a person, each with the action that completes it. It checks again whenever the
 * person comes back to this tab, for example from a server's own sign-in page.
 */
export function SetupPage({ servers }: { servers: readonly string[] }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const names = servers.join(',');
  const setup = useResource(manage ? () => client.get('GET /setup', {}, { servers: names }) : null, [manage, names]);
  const { reload } = setup;
  useEffect(() => {
    if (!manage) return;
    const back = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [manage, reload]);
  if (!manage) {
    return (
      <>
        <h1>Finish setup</h1>
        <Locked scope={MANAGE} what="Setup" />
      </>
    );
  }
  return (
    <>
      <h1>Finish setup</h1>
      <p class="meta">
        An agent asked for this link before a run, so it does not have to stop in the middle. What you enter goes to
        this gateway, never to the agent.
      </p>
      <Resource state={setup} now={now} label="what is left">
        {(data) => (
          <>
            <div class="notice" role="status">
              {setupSummary(data.servers)}
            </div>
            {data.servers.map((server) => (
              <ServerSetup key={server.name} server={server} onChanged={reload} />
            ))}
            <button type="button" onClick={reload} disabled={setup.loading} aria-busy={setup.loading}>
              {setup.loading ? 'Checking…' : 'Check again'}
            </button>
          </>
        )}
      </Resource>
    </>
  );
}

const STATES = {
  ready: <Status tone="ok">ready</Status>,
  soon: <Status tone="warn">can wait</Status>,
  needed: <Status tone="error">needs you</Status>,
} as const;

function ServerSetup({ server, onChanged }: { server: SetupServerView; onChanged: () => void }) {
  return (
    <Panel title={server.name} id={`setup-${server.name}`} actions={STATES[serverState(server)]}>
      {server.needs.map((need) => (
        <div key={need.code}>
          <p>{needText(need.message)}.</p>
          <NeedAction server={server} need={need} onChanged={onChanged} />
        </div>
      ))}
      {server.toolsWaiting > 0 ? (
        <p>
          <a class="button" href={serverPage(server)}>
            Review {server.toolsWaiting} new or changed {server.toolsWaiting === 1 ? 'tool' : 'tools'}
          </a>
        </p>
      ) : null}
      {serverState(server) === 'ready' ? <p class="meta">Nothing to do here.</p> : null}
    </Panel>
  );
}

function NeedAction({ server, need, onChanged }: { server: SetupServerView; need: Need; onChanged: () => void }) {
  const link = (to: string, text: string) => (
    <p>
      <a class="button" href={to}>
        {text}
      </a>
    </p>
  );
  switch (need.code) {
    case 'server_missing':
      return link(href('/connections/new'), 'Add a server');
    case 'server_disabled':
      return <OneClick kind="enable" server={server} onChanged={onChanged} />;
    case 'server_failing':
      return <OneClick kind="test" server={server} onChanged={onChanged} />;
    case 'sign_in_needed':
    case 'sign_in_ends':
      return <SignInStep server={server} onChanged={onChanged} />;
    case 'credential_missing':
    case 'credential_refused':
      return server.runtime === 'device' ? (
        link(serverPage(server), 'Choose the AK Vault secret')
      ) : (
        <KeyStep server={server} onChanged={onChanged} />
      );
    case 'environment_missing':
      return link(serverPage(server), 'Open the collection');
    default:
      return null;
  }
}

function OneClick({
  kind,
  server,
  onChanged,
}: {
  kind: 'enable' | 'test';
  server: SetupServerView;
  onChanged: () => void;
}) {
  const { client } = useConsole();
  const enable = useChange<unknown>();
  const test = useChange<ConnectionTestResult>();
  const id = server.connectionId ?? '';
  const change = kind === 'enable' ? enable : test;
  const press = async () => {
    if (kind === 'enable') {
      await enable.run('Turn on', () => client.patch('PATCH /connections/{id}', { id }, { enabled: true }));
    } else await test.run('Test', () => client.post('POST /connections/{id}/test', { id }));
    onChanged();
  };
  return (
    <>
      <button type="button" class="primary" disabled={change.busy !== null} onClick={press}>
        {change.busy ? 'Working…' : kind === 'enable' ? `Turn on ${server.name}` : `Test ${server.name} again`}
      </button>
      {enable.last ? <ChangeOutcome {...enable.last} success={() => 'Turned on.'} /> : null}
      {test.last ? (
        <ChangeOutcome
          {...test.last}
          success={(data) => (data.ok ? 'The server answered.' : `It still fails: ${data.message ?? data.error}`)}
        />
      ) : null}
    </>
  );
}

/** Type a key: sealed for the collection's active environment, or for the server. */
function KeyStep({ server, onChanged }: { server: SetupServerView; onChanged: () => void }) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  const id = server.connectionId ?? '';
  // The address the person was shown goes along, so the key is refused if the server moved meanwhile.
  const save = async ({ credential }: { credential: Record<string, unknown> }) => {
    const body = { credential, baseUrl: server.url };
    const result = await change.run('Save the key', () =>
      server.environment
        ? client.put(
            'PUT /connections/{id}/environments/{envId}/credential',
            { id, envId: server.environment.id },
            body,
          )
        : client.patch('PATCH /connections/{id}', { id }, body),
    );
    if (result?.ok) onChanged();
  };
  return (
    <>
      <p class="meta">
        The key is stored encrypted and sent only to <code>{server.url}</code>.
      </p>
      <TypedCredentialForm
        row={{ credentialType: null, header: null }}
        busy={change.busy !== null}
        onSubmit={save}
        submit="Save the key"
      />
      {change.last ? <ChangeOutcome {...change.last} success={() => 'Saved.'} /> : null}
    </>
  );
}

/** Sign in to a server: start, open its page, and come back; or type a key where the server takes one. */
function SignInStep({ server, onChanged }: { server: SetupServerView; onChanged: () => void }) {
  const { client } = useConsole();
  const starting = useChange<OAuthStartResult>();
  const completing = useChange<OAuthCompleteResult>();
  const [started, setStarted] = useState<OAuthStartResult | null>(null);
  const [code, setCode] = useState('');
  const id = server.connectionId ?? '';
  const start = async () => {
    setStarted(null);
    const result = await starting.run('Start the sign-in', () =>
      client.post('POST /connections/{id}/oauth/start', { id }, {}),
    );
    if (result?.ok) setStarted(result.data);
  };
  const complete = async () => {
    const value = code.trim();
    setCode('');
    const result = await completing.run('Finish the sign-in', () =>
      client.post('POST /connections/{id}/oauth/complete', { id }, { code: value }),
    );
    if (result) onChanged();
  };
  const url = safeExternalUrl(started?.authorizationUrl);
  let body: ComponentChildren = (
    <button type="button" class="primary" disabled={starting.busy !== null} onClick={start}>
      {starting.busy ? 'Starting…' : `Sign in to ${server.name}`}
    </button>
  );
  if (started) {
    body = (
      <>
        {url ? (
          <p>
            <a class="button primary" href={url} target="_blank" rel="noopener noreferrer">
              Open the sign-in page of {server.name}
            </a>
          </p>
        ) : (
          <p class="notice notice-warn">The gateway returned an address the console will not open.</p>
        )}
        <p class="meta">It opens in a new tab. Approve there, then come back: this page checks again by itself.</p>
        <details>
          <summary>The page showed me a code</summary>
          <form
            class="filters"
            aria-label={`Confirmation code for ${server.name}`}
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
            <button type="submit" disabled={!CONFIRMATION_CODE.test(code.trim()) || completing.busy !== null}>
              {completing.busy ? 'Finishing…' : 'Finish'}
            </button>
          </form>
        </details>
      </>
    );
  }
  return (
    <>
      {body}
      {starting.last && !starting.last.result.ok ? (
        <>
          <ChangeOutcome {...starting.last} success={() => null} />
          <p>
            <a href={serverPage(server)}>More ways to connect {server.name}</a>
          </p>
        </>
      ) : null}
      {completing.last ? <ChangeOutcome {...completing.last} success={() => 'Signed in.'} /> : null}
      {server.authType === 'none' ? (
        <details>
          <summary>Use a key instead</summary>
          <KeyStep server={server} onChanged={onChanged} />
        </details>
      ) : null}
    </>
  );
}
