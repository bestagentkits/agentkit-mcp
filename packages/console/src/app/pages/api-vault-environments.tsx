import { useEffect, useRef, useState } from 'preact/hooks';
import { type Draft, definition } from '../api-vault-draft.js';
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
import { Icon } from '../icons.js';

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
      <p>
        Destination <code>{environment.baseUrl}</code>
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
      <p class="meta">
        The gateway seals the value and will never show it again. Saving cancels outstanding call approvals. A change in
        how the credential is sent can require another review.
      </p>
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
            <input type="password" required name="value" autoComplete="new-password" spellcheck={false} />
          </label>
        </fieldset>
        {problem ? (
          <p class="notice notice-warn" role="alert">
            {problem}
          </p>
        ) : null}
        <div class="filters">
          <button class="primary" type="submit">
            {replace ? 'Rotate credential' : 'Seal credential'}
          </button>
          <button type="button" onClick={close}>
            Cancel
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

function CredentialState({ row, inherited }: { row: EnvironmentRow; inherited: boolean }) {
  if (row.needsCredential) return <Status tone="warn">Host changed</Status>;
  if (row.authRequired) return <Status tone="warn">Sign-in required</Status>;
  if (ownsCredential(row)) {
    return row.hasCredential ? <Status tone="ok">Sealed</Status> : <Status tone="warn">Key required</Status>;
  }
  if (!row.secretRef.startsWith('connection:')) return <Status tone="unknown">Unknown</Status>;
  return inherited ? <Status tone="ok">Inherited</Status> : <Status tone="unknown">No credential</Status>;
}

const policyLabels: Record<string, string> = {
  inherit: 'Use collection policy',
  approve: 'Ask before calls',
  deny: 'Block calls',
  allow: 'Automatic calls',
};

export function VaultEnvironments({
  id,
  data,
  secrets,
  authType,
  busy,
  open,
  save,
  remove,
}: {
  id: string;
  data: unknown;
  secrets: boolean;
  authType: string;
  busy: boolean;
  open: (draft: Draft) => void;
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
    <>
      {secrets && shared ? (
        <>
          <div class="vault-item vault-shared">
            <div class="vault-info">
              <div class="actions">
                <Icon name="approvals" />
                <strong>Collection credential</strong>
                <Status tone={inherited ? 'ok' : 'unknown'}>{inherited ? 'Configured' : 'Not set'}</Status>
              </div>
              <span class="meta">Applies to environments that inherit credentials on the active host.</span>
            </div>
            <div class="actions">
              {authType === 'oauth' ? (
                <span class="meta">Managed by OAuth</span>
              ) : (
                <>
                  <button type="button" disabled={busy} onClick={() => setEditing(shared)}>
                    {inherited ? 'Rotate' : 'Set'} collection credential
                  </button>
                  {inherited ? (
                    <button type="button" class="vault-danger" disabled={busy} onClick={() => remove(shared)}>
                      Remove collection credential
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </div>
          <h3>Environment credentials</h3>
          <p class="meta">
            An environment can have its own secret. Removing it leaves that environment without a key, even when the
            collection has one.
          </p>
        </>
      ) : null}
      {!items.length ? <p class="empty-state">No environments. Add one to choose where calls go.</p> : null}
      {items.map((row) => {
        const original = definition(data, 'id', row.id);
        if (!original) return null;
        const replace = ownsCredential(row) && (row.hasCredential || row.needsCredential);
        const target = { environment: row, shared: false, replace };
        return (
          <div class="vault-item" key={row.id}>
            <div class="vault-info">
              <div class="actions">
                <strong>{row.name}</strong>
                {row.active ? <Status tone="ok">Active</Status> : null}
                <CredentialState row={row} inherited={inherited} />
              </div>
              <code>{row.baseUrl}</code>
              <span class="meta">
                {secrets
                  ? row.credentialQuery
                    ? `Query parameter · ${row.credentialQuery}`
                    : 'Header or protocol authentication'
                  : (policyLabels[row.invoke] ?? row.invoke)}
                {!secrets && row.variableNames.length ? ` · Variables · ${row.variableNames.join(', ')}` : ''}
              </span>
              {row.needsCredential ? (
                <span class="meta">The stored key belongs to another host and will not be sent here.</span>
              ) : null}
            </div>
            <div class="actions">
              {secrets ? (
                <>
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
                      class="vault-danger"
                      disabled={busy}
                      aria-label={`Remove the credential of ${row.name}`}
                      onClick={() => remove(target)}
                    >
                      Remove
                    </button>
                  ) : null}
                </>
              ) : (
                <>
                  {!row.active ? (
                    <button
                      type="button"
                      disabled={busy}
                      aria-label={`Activate ${row.name}`}
                      onClick={() => open({ kind: 'activate', id, original })}
                    >
                      Make active
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Edit environment ${row.name}`}
                    onClick={() => open({ kind: 'environment', id, original })}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`Duplicate environment ${row.name}`}
                    onClick={() => open({ kind: 'duplicate', id, original })}
                  >
                    Duplicate
                  </button>
                  {!row.active ? (
                    <button
                      type="button"
                      class="vault-danger"
                      disabled={busy}
                      aria-label={`Delete environment ${row.name}`}
                      onClick={() => open({ kind: 'environment', id, original, remove: true })}
                    >
                      Delete
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </div>
        );
      })}
      {dropped ? <p class="notice notice-warn">{dropped} environments could not be read.</p> : null}
      {editing && secrets ? (
        <CredentialDialog
          target={editing}
          close={() => setEditing(null)}
          submit={(credential) => {
            setEditing(null);
            save(editing, credential);
          }}
        />
      ) : null}
    </>
  );
}
