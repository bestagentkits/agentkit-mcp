import { useState } from 'preact/hooks';
import {
  actionLabel,
  grantEnd,
  KEEP_END,
  readOnlyRights,
  type SshRights,
  type SshTarget,
  type SshView,
  sameRights,
  selectedRights,
  serviceOptions,
  serviceStartsTicked,
} from '../ssh.js';

export type SshChange =
  | 'POST /ssh/runners'
  | 'POST /ssh/grants'
  | 'POST /ssh/revoke'
  | 'POST /ssh/decide'
  | 'POST /ssh/preapprovals';
export type Submit = (label: string, path: SshChange, body: object) => Promise<boolean>;

/** Everything the read-only preset allows, in words. */
function summary(rights: SshRights): string {
  return [
    ...rights.actions.map((action) => actionLabel(action, rights.services?.join(', '))),
    ...rights.read.map((root) => `Read files in ${root}`),
  ].join(', ');
}

/** The services to choose from once these actions are ticked. */
function servicesFor(target: SshTarget, actions: readonly unknown[]) {
  const ticked = new FormData();
  for (const action of actions) ticked.append('actions', String(action));
  return serviceOptions(target, ticked);
}

export function GrantForm({
  target,
  grants,
  busy,
  submit,
}: {
  target: SshTarget;
  /** The access apps already have to this server. */
  grants: SshView['grants'];
  busy: boolean;
  submit: Submit;
}) {
  const [error, setError] = useState('');
  const [actions, setActions] = useState<readonly unknown[]>([]);
  // A service the owner ticked or unticked stays that way while the list redraws around it.
  const [chosen, setChosen] = useState<Readonly<Record<string, boolean>>>({});
  const services = servicesFor(target, actions);
  const [client, setClient] = useState('');
  const preset = readOnlyRights(target);
  const hasPreset = preset.actions.length + preset.read.length > 0;
  const [custom, setCustom] = useState(!hasPreset);
  const grantOf = (id: string) => grants.find((grant) => grant.clientId === id.trim());
  // Saving replaces what an app has, so the form starts from it: adding a permission is one tick.
  const existing = grantOf(client);
  const start = existing?.grantId ?? 'new';
  const list = `ssh-clients-${target.targetId}`;
  const follow = (id: string) => {
    const found = grantOf(id);
    if (found?.grantId !== existing?.grantId) {
      setCustom(found ? !hasPreset || !sameRights(found, preset) : !hasPreset);
      setActions(found?.actions ?? []);
      setChosen({});
    }
    setClient(id);
  };
  return (
    <form
      class="ssh-grant"
      onChange={(event) => {
        setError('');
        const { name, value, checked } = event.target as HTMLInputElement;
        if (name === 'services') setChosen((before) => ({ ...before, [value]: checked }));
        if (name === 'actions') setActions(new FormData(event.currentTarget).getAll('actions'));
        // Choosing a level draws the ticks afresh, from what the app has now.
        if (name === 'level') {
          setActions(existing?.actions ?? []);
          setChosen({});
        }
      }}
      onSubmit={async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const data = new FormData(form);
        const rights = custom ? selectedRights(target, data) : preset;
        if (!rights.actions.length && !rights.read.length && !rights.write.length) {
          setError('Choose at least one permission.');
          return;
        }
        if (custom && rights.services?.length === 0) {
          setError('Choose a service allowed for every selected service action.');
          return;
        }
        setError('');
        const ok = await submit(existing ? 'Access updated' : 'Access granted', 'POST /ssh/grants', {
          ...rights,
          targetId: target.targetId,
          clientId: String(data.get('client')).trim(),
          expiresAt: grantEnd(data.get('hours'), existing?.expiresAt, Date.now()),
        });
        if (ok) {
          form.reset();
          setActions([]);
          setChosen({});
          setClient('');
          setCustom(!hasPreset);
        }
      }}
    >
      <label class="field">
        App client ID
        <input
          name="client"
          required
          maxLength={255}
          disabled={busy}
          autoComplete="off"
          spellcheck={false}
          list={list}
          onInput={(event) => follow(event.currentTarget.value)}
        />
        <datalist id={list}>
          {grants.map((grant) => (
            <option key={grant.grantId} value={grant.clientId} />
          ))}
        </datalist>
        <span class="meta">
          Ask your app to list your SSH servers: its answer says its client ID. Never paste a key or token.
        </span>
      </label>
      <label class="field">
        Allow access for
        <select name="hours" key={start} disabled={busy}>
          {existing && <option value={KEEP_END}>Until {new Date(existing.expiresAt).toLocaleString()} (as now)</option>}
          <option value="1">1 hour</option>
          <option value="8">8 hours</option>
          <option value="24">1 day</option>
          <option value="168">7 days</option>
          <option value="720">30 days</option>
        </select>
      </label>
      {existing && (
        <p class="notice notice-warn" role="status">
          This app already has access to {target.alias}. Saving replaces it with exactly what is chosen here, starting
          from what it has now. Anything it could run without asking asks again, and its unfinished requests are
          cancelled.
        </p>
      )}
      {hasPreset && (
        <fieldset>
          <legend>What may it do?</legend>
          <label>
            <input type="radio" name="level" checked={!custom} disabled={busy} onChange={() => setCustom(false)} /> Look
            only (recommended)
          </label>
          <p class="meta">{summary(preset)}. It cannot change anything.</p>
          <label>
            <input type="radio" name="level" checked={custom} disabled={busy} onChange={() => setCustom(true)} /> Choose
            permissions myself
          </label>
        </fieldset>
      )}
      {custom && (
        <>
          {target.actions.length > 0 && (
            <fieldset key={`actions-${start}`}>
              <legend>Actions</legend>
              {target.actions.map(({ actionId, services }) => (
                <label key={actionId}>
                  <input
                    type="checkbox"
                    name="actions"
                    value={actionId}
                    disabled={busy}
                    defaultChecked={existing?.actions.includes(actionId)}
                  />{' '}
                  {actionLabel(actionId)}
                  {services?.length ? ` · ${services.join(', ')}` : ''}
                </label>
              ))}
            </fieldset>
          )}
          {services && (
            <fieldset key={`services-${start}`}>
              <legend>Services for all selected service actions</legend>
              {services.length === 0 && (
                <p class="meta">No service supports all selected actions. Remove an action to continue.</p>
              )}
              {services.map((id) => (
                <label key={id}>
                  <input
                    type="checkbox"
                    name="services"
                    value={id}
                    disabled={busy}
                    defaultChecked={chosen[id] ?? serviceStartsTicked(existing, id)}
                  />{' '}
                  {id}
                </label>
              ))}
            </fieldset>
          )}
          {target.roots.map((root) => (
            <fieldset key={`${start}-${root.rootId}`}>
              <legend>Folder {root.rootId}</legend>
              {root.read && (
                <label>
                  <input
                    type="checkbox"
                    name="read"
                    value={root.rootId}
                    disabled={busy}
                    defaultChecked={existing?.read.includes(root.rootId)}
                  />{' '}
                  Read text
                </label>
              )}
              {root.read && root.export && (
                <label>
                  <input
                    type="checkbox"
                    name="export"
                    value={root.rootId}
                    disabled={busy}
                    defaultChecked={existing?.export.includes(root.rootId)}
                  />{' '}
                  Export files (includes read)
                </label>
              )}
              {root.write && (
                <label>
                  <input
                    type="checkbox"
                    name="write"
                    value={root.rootId}
                    disabled={busy}
                    defaultChecked={existing?.write.includes(root.rootId)}
                  />{' '}
                  Create files
                </label>
              )}
              {root.backend === 'managed' && root.read && root.write && root.replace && (
                <label>
                  <input
                    type="checkbox"
                    name="replace"
                    value={root.rootId}
                    disabled={busy}
                    defaultChecked={existing?.replace?.includes(root.rootId)}
                  />{' '}
                  Replace a matching version (includes read and create)
                </label>
              )}
            </fieldset>
          ))}
        </>
      )}
      {error && (
        <p class="notice notice-warn" role="alert">
          {error}
        </p>
      )}
      <button class="primary" type="submit" disabled={busy}>
        {existing ? 'Update' : 'Give'} access to {target.alias}
      </button>
    </form>
  );
}
