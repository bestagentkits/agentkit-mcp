import type { ConnectionSetupResult, ConnectionView, CredentialInput } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, Locked, Panel } from '../components.js';
import { headerValueFor, hostOf, nameFromUrl, uniqueName, withScheme } from '../connection-name.js';
import { holds } from '../format.js';
import { noteAdded } from '../just-added.js';
import { takePrefill } from '../prefill.js';
import { href, navigate, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { ImportConfig } from './connection-import.js';

export { importOnly } from './connection-import.js';

const MANAGE = 'mcp:manage';
export const CONNECTION_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
export const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

export interface AddForm {
  name: string;
  url: string;
  auth: 'none' | 'api_key' | 'database';
  headerName: string;
  headerValue: string;
}

/** Why the add form cannot be reviewed yet, or null. Only shapes are checked; the gateway decides. */
export function addFormProblem(form: AddForm): string | null {
  if (!CONNECTION_NAME.test(form.name)) {
    return 'Start the name with a lowercase letter and use only a-z, 0-9, "_" and "-" (at most 32 characters).';
  }
  let url: URL;
  try {
    url = new URL(form.url);
  } catch {
    return 'Enter the server’s address, for example https://mcp.example.com/mcp.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'The address must start with https://.';
  if (url.username || url.password || url.hash)
    return 'Remove the user name, password or # part from the address. A key goes in its own field below.';
  if (form.auth === 'database') {
    if (url.protocol !== 'https:' || url.search) return 'Use an HTTPS runner URL without query parameters.';
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(form.headerValue)) return 'Enter the runner grant from your administrator.';
  }
  if (form.auth === 'api_key') {
    if (!HEADER_NAME.test(form.headerName)) return 'Name the header that carries the key, for example Authorization.';
    if (form.headerValue.trim() === '') return 'Enter the key or token the header carries.';
  }
  return null;
}

/** The credential the add request carries. Built only when sending, never kept or shown. */
export function credentialOf(form: AddForm): CredentialInput {
  if (form.auth === 'database') return { type: 'api_key', headers: { Authorization: `Bearer ${form.headerValue}` } };
  return form.auth === 'api_key'
    ? { type: 'api_key', headers: { [form.headerName]: form.headerValue } }
    : { type: 'none' };
}

const EMPTY: AddForm = { name: '', url: '', auth: 'none', headerName: 'Authorization', headerValue: '' };

export function matchingConnection(rows: readonly Pick<ConnectionView, 'url' | 'id' | 'name'>[], url: string) {
  try {
    const normalized = new URL(url).href;
    return rows.find((item) => item.url === normalized);
  } catch {
    return undefined;
  }
}

export function useExistingConnections() {
  const { client, session } = useConsole();
  const manage = holds(session.scopes, MANAGE);
  // One page covers the gateway's per-owner cap of 50.
  return useResource(manage ? () => client.get('GET /connections', {}, { limit: 100 }) : null, [client, manage]);
}

export function initialConnection(name: string, url: string, headerName?: string): AddForm {
  return { ...EMPTY, name, url, ...(headerName ? { auth: 'api_key', headerName } : {}) };
}

/**
 * Adding one server: its address is enough. The name follows the host until it is edited, a key is
 * asked for only when the service needs one, and one button adds it and opens its page. `runner`
 * is the form for a private database runner.
 */
export function AddOne({
  name = '',
  url = '',
  headerName,
  connections,
  runner = false,
}: {
  name?: string;
  url?: string;
  headerName?: string;
  connections: ReturnType<typeof useExistingConnections>;
  runner?: boolean;
}) {
  const { client } = useConsole();
  const [form, setForm] = useState<AddForm>(() => initialConnection('', url, headerName));
  const [edited, setEdited] = useState<string | null>(null);
  const change = useChange<ConnectionSetupResult>();
  const rows = connections.result?.ok ? connections.result.data.items : [];
  const address = withScheme(form.url);
  const host = hostOf(form.url);
  const names = new Set(rows.map((row) => row.name));
  const serverName = edited ?? uniqueName(name || nameFromUrl(form.url), names);
  const existing = matchingConnection(rows, address);
  const needsKey = headerName !== undefined;
  const auth: AddForm['auth'] = runner ? 'database' : needsKey || form.headerValue.trim() ? 'api_key' : 'none';
  const sent: AddForm = {
    ...form,
    auth,
    url: address,
    name: serverName,
    headerValue: runner ? form.headerValue : headerValueFor(form.headerName, form.headerValue),
  };
  const problem =
    addFormProblem(sent) ?? (names.has(serverName) ? 'A server already has this name. Choose another name.' : null);
  const set = (patch: Partial<AddForm>) => setForm({ ...form, ...patch });

  const submit = async () => {
    if (problem) return;
    const body = {
      name: sent.name,
      url: sent.url,
      credential: credentialOf(sent),
      ...(runner ? { kind: 'database' } : {}),
    };
    // The secret leaves the page with this request; the form forgets it whatever the answer.
    set({ headerValue: '' });
    const result = await change.run('Add server', () => client.post('POST /connections', {}, body));
    if (result?.ok) {
      noteAdded(result.data);
      navigate(href(`/connections/${segment(result.data.connection.id)}`));
    } else connections.reload();
  };

  return (
    <Panel title={runner ? 'Add a database runner' : 'Add one server'} id="add-one">
      <form
        aria-label="Add one server"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label class="field field-wide">
          {runner ? 'Database runner HTTPS URL' : 'Server address'}
          <input
            type="text"
            inputMode="url"
            value={form.url}
            required
            maxLength={2048}
            placeholder={runner ? 'https://runner.example.com/mcp' : 'https://mcp.example.com/mcp'}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            onInput={(event: InputEvent) => set({ url: event.currentTarget.value })}
          />
        </label>
        <p class="meta connects-to" role="status">
          {host ? (
            <>
              Connects to <strong>{host}</strong>
            </>
          ) : (
            'Paste the address the service gives for MCP.'
          )}
        </p>
        <label class="field">
          Name
          <input
            value={serverName}
            required
            maxLength={32}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            onInput={(event: InputEvent) => setEdited(event.currentTarget.value)}
          />
        </label>
        {runner ? (
          <>
            <label class="field">
              Runner grant
              <input
                type="password"
                required
                value={form.headerValue}
                maxLength={4089}
                autocomplete="off"
                spellcheck={false}
                onInput={(event: InputEvent) => set({ headerValue: event.currentTarget.value })}
              />
            </label>
            <p class="notice">
              Enter the grant for one tenant. Keep the database password on the runner. Query results travel through the
              gateway to your agent. Review the allowed tools on the server’s page before use.
            </p>
          </>
        ) : (
          <details class="add-key" open={needsKey}>
            <summary>It needs a key or token</summary>
            <label class="field">
              Key or token
              <input
                type="password"
                value={form.headerValue}
                maxLength={4089}
                autocomplete="off"
                spellcheck={false}
                onInput={(event: InputEvent) => set({ headerValue: event.currentTarget.value })}
              />
            </label>
            <label class="field">
              Sent in the header
              <input
                value={form.headerName}
                maxLength={64}
                autocomplete="off"
                spellcheck={false}
                onInput={(event: InputEvent) => set({ headerName: event.currentTarget.value })}
              />
            </label>
            <p class="meta">
              Leave the header as it is unless the service names another one. The key is sealed on the gateway and never
              shown again. For several headers,{' '}
              <a href={`${href('/connections/new')}#import-config`} data-native="true">
                paste a configuration
              </a>
              .
            </p>
          </details>
        )}
        {existing ? (
          <p class="notice" role="status">
            This address is already saved.{' '}
            <a href={href(`/connections/${segment(existing.id)}`)}>Open {existing.name}</a> or add it again for a second
            account.
          </p>
        ) : null}
        {connections.result && !connections.result.ok ? (
          <p class="meta">Could not check for servers you already have. Check Servers before adding.</p>
        ) : null}
        {problem && form.url ? <p class="meta">{problem}</p> : null}
        <button
          type="submit"
          class="primary"
          disabled={problem !== null || change.busy !== null || connections.loading}
        >
          {change.busy ? 'Adding…' : 'Add'}
        </button>
        {runner ? null : <span class="meta"> If the service asks you to sign in, you are offered that next.</span>}
      </form>
      {change.busy ? (
        <p class="meta" role="status">
          Adding the server, testing it and reading its tools…
        </p>
      ) : null}
      {change.last && !change.last.result.ok ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={() => null} />
      ) : null}
    </Panel>
  );
}

export function ConnectionNewPage({ query }: { query: URLSearchParams }) {
  const connections = useExistingConnections();
  const { session } = useConsole();
  const [prefill] = useState(() => takePrefill(query));
  const given = query.has('url') ? query : prefill;
  const url = (given.get('url') ?? '').slice(0, 2048);
  const name = (given.get('name') ?? '').slice(0, 32);
  const runner = given.get('kind') === 'database-runner';
  if (!holds(session.scopes, MANAGE)) {
    return (
      <>
        <h1>Add a server</h1>
        <Locked scope={MANAGE} what="Adding servers" />
      </>
    );
  }
  const host = hostOf(url);
  return (
    <>
      <div class="panel-head">
        <p class="crumbs">
          <a href={href('/connections')}>Servers</a>
          <span aria-hidden="true">›</span>
        </p>
        <h1>{runner ? 'Add a database runner' : 'Add a server'}</h1>
        {runner ? null : (
          <a class="button" href={href('/discover')}>
            Browse the registry
          </a>
        )}
      </div>
      <div class="narrow-page">
        {url ? (
          <p class="notice notice-warn" role="note">
            <span>
              A link filled in this address. Add it only if you know <strong>{host ?? url}</strong>. Nothing is added
              until you press Add.
            </span>
          </p>
        ) : null}
        <AddOne
          key={`${url} ${name} ${runner}`}
          url={url}
          name={CONNECTION_NAME.test(name) ? name : ''}
          runner={runner}
          connections={connections}
        />
        {runner ? null : <ImportConfig open={location.hash === '#import-config'} />}
      </div>
    </>
  );
}
