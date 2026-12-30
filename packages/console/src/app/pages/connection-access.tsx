import type { ConnectionSetupResult, ConnectionView } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, Panel } from '../components.js';
import { databaseLink, isManaged } from '../databases.js';
import { Dismissable } from '../dismiss.js';
import { href, navigate } from '../router.js';
import { useChange, useConsole } from '../state.js';
import { HEADER_NAME } from './connection-new.js';

export function ConnectionAccess({ connection, onChanged }: { connection: ConnectionView; onChanged: () => void }) {
  const { client } = useConsole();
  const { id, name } = connection;
  const [header, setHeader] = useState('Authorization');
  const [value, setValue] = useState('');
  const [confirm, setConfirm] = useState<'replace' | 'remove' | null>(null);
  const replace = useChange<ConnectionSetupResult>();
  const remove = useChange<null>();
  const busy = Boolean(replace.busy || remove.busy);
  const database = connection.kind === 'database';
  const valid = database ? /^[A-Za-z0-9_-]{32,256}$/.test(value) : HEADER_NAME.test(header) && value.trim().length > 0;
  const secret = useRef<HTMLInputElement>(null);
  const disconnectButton = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  // A question that opens takes the focus on the way out.
  useEffect(() => {
    if (confirm) cancel.current?.focus();
  }, [confirm]);

  async function save() {
    const credential = { type: 'api_key', headers: { [header]: database ? `Bearer ${value}` : value } };
    setValue('');
    setConfirm(null);
    const result = await replace.run('Replace credential', () =>
      client.patch('PATCH /connections/{id}', { id }, { credential, ...(database ? {} : { baseUrl: connection.url }) }),
    );
    if (result) onChanged();
  }

  async function disconnect() {
    setConfirm(null);
    const result = await remove.run('Disconnect', () => client.del('DELETE /connections/{id}', { id }));
    if (result?.ok) navigate(href(database ? '/databases' : '/connections'), true);
  }

  return (
    <Panel title="Manage access" id="connection-access">
      {isManaged(connection) ? (
        <a href={databaseLink(id)}>Manage database credentials</a>
      ) : (
        <details
          onToggle={(event) => {
            // Folding the section away forgets a typed secret, reviewed or not.
            if (event.currentTarget.open) return;
            setValue('');
            setConfirm(null);
          }}
        >
          <summary>
            {database ? 'Replace database runner grant' : 'Replace credential with an API key or token'}
          </summary>
          <p class="meta">
            {database
              ? 'Replacing the grant requires a new tool review. Enter only the runner grant.'
              : 'Use a header for secrets. Include the Bearer prefix when your server requires it.'}
          </p>
          <form
            class="filters replace-credential"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid && !busy) setConfirm('replace');
            }}
          >
            <label class="field">
              Header name
              <input
                value={header}
                disabled={busy || database}
                autoComplete="off"
                maxLength={64}
                onInput={(e: InputEvent) => {
                  setHeader(e.currentTarget.value);
                  setConfirm(null);
                }}
              />
            </label>
            <label class="field">
              {database ? 'New runner grant' : 'New header value'}
              <input
                ref={secret}
                type="password"
                value={value}
                disabled={busy}
                autoComplete="off"
                maxLength={4096}
                onInput={(e: InputEvent) => {
                  setValue(e.currentTarget.value);
                  setConfirm(null);
                }}
              />
            </label>
            <button type="submit" disabled={!valid || busy}>
              Review replacement
            </button>
          </form>
          {confirm === 'replace' && valid && (
            <Dismissable
              tag="section"
              class="notice notice-warn"
              aria-label="Confirm credential replacement"
              // Correcting a field keeps what was typed; closing the question forgets the secret.
              inside=".replace-credential"
              onDismiss={() => {
                setConfirm(null);
                setValue('');
              }}
              // The Review button is disabled once the field is empty: focus goes back to the field.
              returnTo={() => secret.current}
            >
              <p>
                This replaces all credentials for {name} with one {header} header, attempts to revoke any existing OAuth
                grant and tests the server. The header is sent to {connection.url}.
              </p>
              <button type="button" disabled={busy} onClick={save}>
                Replace credential
              </button>{' '}
              <button
                type="button"
                ref={cancel}
                onClick={() => {
                  setConfirm(null);
                  setValue('');
                }}
              >
                Cancel
              </button>
            </Dismissable>
          )}
          {replace.last && (
            <ChangeOutcome
              label={replace.last.label}
              result={replace.last.result}
              success={(data) =>
                [
                  data.error ? `Credential saved. Check failed: ${data.error.message}` : 'Credential saved and tested.',
                  ...(data.warnings ?? []),
                ].join(' ')
              }
            />
          )}
        </details>
      )}
      <p class="meta">Disable temporarily to keep this server’s settings. Disconnecting permanently removes them.</p>
      {confirm === 'remove' ? (
        <Dismissable
          tag="section"
          class="notice notice-warn"
          aria-label="Confirm disconnection"
          onDismiss={() => setConfirm(null)}
          returnTo={() => disconnectButton.current}
        >
          <p>
            Disconnect <strong>{name}</strong>? Its credential, catalog, approvals and server policies will be deleted.
            Revoke access with the provider if needed.
          </p>
          <button type="button" disabled={busy} onClick={disconnect}>
            Confirm disconnect
          </button>{' '}
          <button type="button" ref={cancel} onClick={() => setConfirm(null)}>
            Cancel
          </button>
        </Dismissable>
      ) : (
        <button
          type="button"
          ref={disconnectButton}
          disabled={busy}
          onClick={() => {
            setValue('');
            setConfirm('remove');
          }}
        >
          Disconnect
        </button>
      )}
      {busy && <p role="status">{remove.busy ? 'Disconnecting…' : 'Replacing credential and testing…'}</p>}
      {remove.last && !remove.last.result.ok && (
        <ChangeOutcome label={remove.last.label} result={remove.last.result} success={() => null} />
      )}
    </Panel>
  );
}
