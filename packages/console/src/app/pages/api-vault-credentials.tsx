import { useEffect, useRef, useState } from 'preact/hooks';
import {
  CREDENTIAL_TYPES,
  type CredentialType,
  credentialBody,
  credentialTypeLabel,
  type EnvironmentRow,
  ownsCredential,
  PROTOCOL_CREDENTIAL_TYPES,
  readEnvironments,
} from '../api-vault-views.js';
import { Status } from '../components.js';
import { CredentialState } from './api-vault-environments.js';

export interface CredentialTarget {
  environment: EnvironmentRow;
  shared: boolean;
  replace: boolean;
  recipients?: EnvironmentRow[];
}

function CredentialDialog({
  target,
  submit,
  close,
}: {
  target: CredentialTarget;
  submit: (credential: Record<string, unknown>) => void;
  close: () => void;
}) {
  const { environment, shared, replace, recipients } = target;
  const query = shared ? recipients?.some((item) => item.credentialQuery) : environment.credentialQuery;
  const [type, setType] = useState<CredentialType>(query ? 'api_key' : 'bearer');
  const [problem, setProblem] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog class="vault-editor" ref={dialog} aria-labelledby="secret-heading" onCancel={close}>
      <h2 id="secret-heading">
        {replace ? 'Rotate' : 'Set'} {shared ? 'collection credential' : `credential for ${environment.name}`}
      </h2>
      <p class="meta">
        Sent only to <code>{environment.baseUrl}</code>
      </p>
      {shared ? (
        <p class="meta">
          Only environments using the collection credential on this host can send it.
          {recipients?.length
            ? ` Applies to ${recipients.map((item) => item.name).join(', ')}.`
            : ' No environments currently inherit it on this host.'}
          {replace ? ' Environments on other hosts lose access to the previous credential.' : ''}
        </p>
      ) : null}
      <form
        autoComplete="off"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const data = new FormData(form);
          const built = credentialBody(
            type,
            String(data.get('value') ?? ''),
            String(data.get('header') ?? 'X-API-Key'),
            String(data.get('username') ?? ''),
          );
          if ('problem' in built) return setProblem(built.problem);
          form.reset();
          submit(built.body.credential);
        }}
      >
        <fieldset>
          {query ? (
            <p class="notice notice-warn">
              {shared
                ? 'At least one environment sends this API key in a query parameter.'
                : `This environment sends the API key in the “${environment.credentialQuery}” query parameter.`}{' '}
              URLs can appear in upstream logs. Edit the environment to change key placement.
            </p>
          ) : (
            <label class="field">
              Type
              <select
                value={type}
                onChange={(event) => {
                  setProblem('');
                  setType(event.currentTarget.value as CredentialType);
                }}
              >
                {CREDENTIAL_TYPES.map((choice) => (
                  <option key={choice} value={choice}>
                    {credentialTypeLabel(choice)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {type === 'api_key' && (!query || (shared && recipients?.some((item) => !item.credentialQuery))) ? (
            <label class="field">
              Header name
              <input name="header" required defaultValue="X-API-Key" spellcheck={false} maxLength={64} />
            </label>
          ) : null}
          {type === 'basic' ? (
            <label class="field">
              Username
              <input name="username" required spellcheck={false} autoComplete="off" />
            </label>
          ) : null}
          {type === 'protocol' ? (
            <p class="meta">
              Use an enabled protocol with one of these types <code>{PROTOCOL_CREDENTIAL_TYPES.join(', ')}</code>.
            </p>
          ) : null}
          <label class="field" key={type}>
            {type === 'basic'
              ? 'Password'
              : type === 'protocol'
                ? 'Protocol JSON'
                : type === 'api_key'
                  ? 'API key'
                  : 'Bearer token'}
            <input
              type="password"
              required
              name="value"
              autoComplete="new-password"
              spellcheck={false}
              placeholder="Paste the new value"
            />
          </label>
        </fieldset>
        {problem ? (
          <p class="notice notice-warn" role="alert">
            {problem}
          </p>
        ) : null}
        <p class="meta">
          The gateway seals the value and will never show it again. Saving cancels outstanding call approvals. A change
          in how the credential is sent can require another review.
        </p>
        <div class="vault-foot">
          <button type="button" onClick={close}>
            Cancel
          </button>
          <button class="primary" type="submit">
            {replace ? 'Rotate credential' : 'Seal credential'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function sameOrigin(a: string, b: string) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

export function VaultCredentials({
  data,
  authType,
  busy,
  save,
  remove,
}: {
  data: unknown;
  authType: string;
  busy: boolean;
  save: (target: CredentialTarget, credential: Record<string, unknown>) => void;
  remove: (target: CredentialTarget) => void;
}) {
  const [editing, setEditing] = useState<CredentialTarget | null>(null);
  const { items, dropped } = readEnvironments(data);
  const active = items.find((item) => item.active);
  const inherited = authType !== 'none';
  const shared = active
    ? {
        environment: active,
        shared: true,
        replace: inherited,
        recipients: items.filter(
          (item) => item.secretRef.startsWith('connection:') && sameOrigin(item.baseUrl, active.baseUrl),
        ),
      }
    : null;
  return (
    <div class="vault-column">
      {shared ? (
        <>
          <h3>For the whole collection</h3>
          <ul class="rows vault-rows">
            <li>
              <div class="row-main">
                <p class="row-title">Collection credential</p>
                <p class="row-sub">Applies to environments that inherit credentials on the active host.</p>
              </div>
              <Status tone={inherited ? 'ok' : 'unknown'}>{inherited ? 'Configured' : 'Not set'}</Status>
              <div class="vault-actions">
                {authType === 'oauth' ? (
                  <span class="meta">Managed by OAuth</span>
                ) : (
                  <>
                    <button type="button" disabled={busy} onClick={() => setEditing(shared)}>
                      {inherited ? 'Rotate' : 'Set'} collection credential
                    </button>
                    {inherited ? (
                      <button type="button" class="ghost vault-danger" disabled={busy} onClick={() => remove(shared)}>
                        Remove collection credential
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            </li>
          </ul>
          <h3>For one environment</h3>
          <p class="meta">
            An environment can have its own secret. Removing it leaves that environment without a key, even when the
            collection has one.
          </p>
        </>
      ) : null}
      {!items.length ? <p class="empty-state">No environments. Add one to choose where calls go.</p> : null}
      <ul class="rows vault-rows">
        {items.map((row) => {
          const replace = ownsCredential(row) && (row.hasCredential || row.needsCredential);
          const target = { environment: row, shared: false, replace };
          return (
            <li key={row.id}>
              <div class="row-main">
                <p class="row-title">
                  {row.name} {row.active ? <span class="vault-tag">Active</span> : null}
                </p>
                <p class="row-sub">
                  <code class="vault-url">{row.baseUrl}</code>
                  {row.credentialQuery
                    ? `Query parameter · ${row.credentialQuery}`
                    : 'Header or protocol authentication'}
                </p>
                {row.needsCredential ? (
                  <p class="row-sub">The stored key belongs to another host and will not be sent here.</p>
                ) : null}
              </div>
              <CredentialState row={row} inherited={inherited} />
              <div class="vault-actions">
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`${replace ? 'Rotate' : 'Set'} the credential of ${row.name}`}
                  onClick={() => setEditing(target)}
                >
                  {replace ? 'Rotate' : 'Set credential'}
                </button>
                {replace ? (
                  <button
                    type="button"
                    class="ghost vault-danger"
                    disabled={busy}
                    aria-label={`Remove the credential of ${row.name}`}
                    onClick={() => remove(target)}
                  >
                    Remove
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {dropped ? <p class="notice notice-warn">{dropped} environments could not be read.</p> : null}
      {editing ? (
        <CredentialDialog
          target={editing}
          close={() => setEditing(null)}
          submit={(credential) => {
            setEditing(null);
            save(editing, credential);
          }}
        />
      ) : null}
    </div>
  );
}
