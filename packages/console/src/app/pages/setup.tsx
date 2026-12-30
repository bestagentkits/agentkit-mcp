import type {
  ConnectionTestResult,
  OAuthCompleteResult,
  OAuthStartResult,
  SetupServerView,
} from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, FailureNotice, type InputEvent, Locked, Panel, Status, Time, useNow } from '../components.js';
import { formatTime, holds } from '../format.js';
import { safeExternalUrl } from '../links.js';
import { href, segment } from '../router.js';
import { failureOf, useChange, useConsole, useResource } from '../state.js';
import { TypedCredentialForm } from './credential-request.js';
import { CONFIRMATION_CODE } from './oauth.js';

const MANAGE = 'mcp:manage';

type Need = SetupServerView['needs'][number];

/**
 * How far one server is: nothing left, something that can wait, or something that stops the run. Tools
 * that wait for a review can wait here too, because the link does not say which ones the run uses.
 */
export function serverState(server: Pick<SetupServerView, 'needs' | 'toolsWaiting'>): 'ready' | 'soon' | 'needed' {
  if (server.needs.some((need) => need.blocks)) return 'needed';
  return server.needs.length > 0 || server.toolsWaiting > 0 ? 'soon' : 'ready';
}

/** What is left, in one sentence. */
export function setupSummary(servers: readonly Pick<SetupServerView, 'needs' | 'toolsWaiting'>[]): string {
  const left = servers.filter((server) => serverState(server) === 'needed').length;
  if (left > 0) {
    return `${left} of ${servers.length} ${servers.length === 1 ? 'server' : 'servers'} ${left === 1 ? 'needs' : 'need'} you.`;
  }
  if (servers.some((server) => server.needs.length > 0)) {
    return 'The session can start. Do what is left below first if it will take long.';
  }
  return servers.some((server) => server.toolsWaiting > 0)
    ? 'Everything else is ready. Review the new or changed tools below if your agent asked for one of them, then go back to it.'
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
  const manage = holds(session.scopes, MANAGE);
  const names = servers.join(',');
  const setup = useResource(manage ? () => client.get('GET /setup', {}, { servers: names }) : null, [manage, names]);
  const { reload } = setup;
  const summary = useRef<HTMLDivElement>(null);
  // The step that was completed goes away, and the focus with it; the summary says what is left.
  const done = () => {
    summary.current?.focus();
    reload();
  };
  useEffect(() => {
    if (!manage) return;
    const back = () => {
      if (document.visibilityState === 'visible') reload();
    };
    document.addEventListener('visibilitychange', back);
    return () => document.removeEventListener('visibilitychange', back);
  }, [manage, reload]);
  const failure = failureOf(setup.result);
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
      <div class="panel-head">
        <p class="crumbs">
          <a href={href('/connections')}>Servers</a>
          <span aria-hidden="true">›</span>
        </p>
        <h1>Finish setup</h1>
      </div>
      <p class="meta">
        An agent asked for this link before it starts, so its session does not have to stop in the middle. What you
        enter goes to this gateway, never to the agent.
      </p>
      {/* Beside the servers, not around them: a check that fails keeps what was typed and started below. */}
      {failure ? <FailureNotice failure={failure} onRetry={reload} /> : null}
      {setup.last ? (
        <>
          <div class="notice" role="status" tabIndex={-1} ref={summary}>
            {setupSummary(setup.last.data.servers)}
          </div>
          {setup.last.data.servers.map((server) => (
            <ServerSetup key={server.name} server={server} onChecked={reload} onDone={done} />
          ))}
          <button type="button" onClick={reload} aria-busy={setup.loading}>
            {setup.loading ? 'Checking…' : 'Check again'}
          </button>
        </>
      ) : failure ? null : (
        <p class="meta" role="status">
          Loading what is left…
        </p>
      )}
    </>
  );
}

const STATES = {
  ready: <Status tone="ok">ready</Status>,
  soon: <Status tone="warn">can wait</Status>,
  needed: <Status tone="error">needs you</Status>,
} as const;

interface StepProps {
  server: SetupServerView;
  /** Something may have changed: read again. */
  onChecked: () => void;
  /** The step is complete: read again, and move on from it. */
  onDone: () => void;
}

function ServerSetup(props: StepProps) {
  const { server } = props;
  return (
    <Panel title={server.name} id={`setup-${server.name}`} actions={STATES[serverState(server)]}>
      {server.needs.map((need) => (
        <div key={need.code}>
          <p>{needText(need.message)}.</p>
          <NeedAction {...props} need={need} />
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

function NeedAction({ need, ...props }: StepProps & { need: Need }) {
  const { server } = props;
  const link = (to: string, text: string) => (
    <p>
      <a class="button" href={to}>
        {text}
      </a>
    </p>
  );
  // A refusal of the last call: its key may be right and the server only have been down, or need none.
  const refused =
    need.code === 'credential_refused' ||
    need.code === 'sign_in_needed' ||
    (server.authType === 'none' && !server.environment?.ownKey);
  const retest = refused ? <OneClick kind="test" {...props} /> : null;
  switch (need.code) {
    case 'server_missing':
      return link(href('/connections/new'), 'Add a server');
    case 'server_disabled':
      return <OneClick kind="enable" {...props} />;
    case 'server_failing':
      return <OneClick kind="test" {...props} />;
    case 'sign_in_needed':
    case 'sign_in_ends':
      return (
        <>
          <SignInStep {...props} />
          {retest}
        </>
      );
    case 'credential_missing':
    case 'credential_refused':
      return server.runtime === 'device' ? (
        link(serverPage(server), 'Choose the AK Vault secret')
      ) : (
        <>
          <KeyStep {...props} />
          {retest}
        </>
      );
    case 'environment_missing':
      return link(serverPage(server), 'Open the collection');
    default:
      return null;
  }
}

function OneClick({ kind, server, onChecked, onDone }: StepProps & { kind: 'enable' | 'test' }) {
  const { client } = useConsole();
  const enable = useChange<unknown>();
  const test = useChange<ConnectionTestResult>();
  const id = server.connectionId ?? '';
  const change = kind === 'enable' ? enable : test;
  // A test sends nothing to an API; it lets the next call show whether the key works.
  const rest = server.kind === 'rest';
  const press = async () => {
    if (kind === 'enable') {
      const result = await enable.run('Turn on', () =>
        client.patch('PATCH /connections/{id}', { id }, { enabled: true }),
      );
      if (result?.ok) onDone();
      return;
    }
    const result = await test.run('Test', () => client.post('POST /connections/{id}/test', { id }));
    if (result?.ok && result.data.ok) onDone();
    else onChecked();
  };
  return (
    <>
      <button type="button" class="primary" disabled={change.busy !== null} onClick={press}>
        {change.busy
          ? 'Working…'
          : kind === 'enable'
            ? `Turn on ${server.name}`
            : rest
              ? `Try ${server.name} again`
              : `Test ${server.name} again`}
      </button>
      {enable.last ? <ChangeOutcome {...enable.last} success={() => 'Turned on.'} /> : null}
      {test.last ? (
        <ChangeOutcome
          {...test.last}
          success={(data) =>
            data.ok
              ? rest
                ? 'The next call tries it again.'
                : 'The server answered.'
              : `It still fails: ${data.message ?? data.error}`
          }
        />
      ) : null}
    </>
  );
}

/**
 * Type a key. A key that is already typed belongs to the address it was typed for: when that changes
 * while the page is open, the form starts empty and says so, instead of sending the key elsewhere.
 */
function KeyStep(props: StepProps) {
  const { server } = props;
  const address = `${server.environment?.id ?? ''} ${server.url}`;
  const [first] = useState(address);
  return (
    <>
      {address === first ? null : (
        <p class="notice notice-warn" role="alert">
          The address changed while this page was open. Check it before you type the key.
        </p>
      )}
      <KeyForm key={address} {...props} />
    </>
  );
}

/** The key is stored for the collection's active environment, or for the server. */
function KeyForm({ server, onDone }: StepProps) {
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
    if (result?.ok) onDone();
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
        submit={`Save the key for ${server.name}`}
        label={`Key for ${server.name}`}
      />
      {change.last ? <ChangeOutcome {...change.last} success={() => 'Saved.'} /> : null}
    </>
  );
}

/** Sign in to a server: start, open its page, and come back; or type a key where the server takes one. */
function SignInStep(props: StepProps) {
  const { server, onChecked, onDone } = props;
  const { client } = useConsole();
  const now = useNow();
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
    // A code is used once: whatever it answered, the next try is a new sign-in.
    setStarted(null);
    if (result?.ok) onDone();
    else onChecked();
  };
  // The pressed button is replaced by the link, so the focus goes there.
  const open = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (started) open.current?.focus();
  }, [started]);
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
            <a class="button primary" href={url} target="_blank" rel="noopener noreferrer" ref={open}>
              Open the sign-in page of {server.name}
            </a>
          </p>
        ) : (
          <p class="notice notice-warn">The gateway returned an address the console will not open.</p>
        )}
        <p class="meta">
          It opens in a new tab. Approve there, then come back: this page checks again by itself. The link ends{' '}
          <Time value={started.expiresAt} now={now} exact />.
        </p>
        <p>
          <button type="button" disabled={starting.busy !== null} onClick={start}>
            {starting.busy ? 'Starting…' : 'Start the sign-in again'}
          </button>
        </p>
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
          <KeyStep {...props} />
        </details>
      ) : null}
    </>
  );
}
