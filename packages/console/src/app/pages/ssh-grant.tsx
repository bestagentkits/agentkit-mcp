import { useState } from 'preact/hooks';
import { actionLabel, readOnlyRights, type SshRights, type SshTarget, selectedRights, serviceOptions } from '../ssh.js';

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

export function GrantForm({ target, busy, submit }: { target: SshTarget; busy: boolean; submit: Submit }) {
  const [error, setError] = useState('');
  const [services, setServices] = useState<string[] | undefined>(undefined);
  const preset = readOnlyRights(target);
  const hasPreset = preset.actions.length + preset.read.length > 0;
  const [custom, setCustom] = useState(!hasPreset);
  return (
    <form
      class="ssh-grant"
      onChange={(event) => {
        setError('');
        setServices(serviceOptions(target, new FormData(event.currentTarget)));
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
        const ok = await submit('Access granted', 'POST /ssh/grants', {
          ...rights,
          targetId: target.targetId,
          clientId: String(data.get('client')).trim(),
          expiresAt: Date.now() + Number(data.get('hours')) * 3600000,
        });
        if (ok) {
          form.reset();
          setServices(undefined);
          setCustom(!hasPreset);
        }
      }}
    >
      <label class="field">
        App client ID
        <input name="client" required maxLength={255} disabled={busy} autoComplete="off" spellcheck={false} />
        <span class="meta">
          Ask your app to list your SSH servers: its answer says its client ID. Never paste a key or token.
        </span>
      </label>
      <label class="field">
        Allow access for
        <select name="hours" disabled={busy}>
          <option value="1">1 hour</option>
          <option value="8">8 hours</option>
          <option value="24">1 day</option>
          <option value="168">7 days</option>
          <option value="720">30 days</option>
        </select>
      </label>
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
            <fieldset>
              <legend>Actions</legend>
              {target.actions.map(({ actionId, services }) => (
                <label key={actionId}>
                  <input type="checkbox" name="actions" value={actionId} disabled={busy} /> {actionLabel(actionId)}
                  {services?.length ? ` · ${services.join(', ')}` : ''}
                </label>
              ))}
            </fieldset>
          )}
          {services && (
            <fieldset>
              <legend>Services for all selected service actions</legend>
              {services.length === 0 && (
                <p class="meta">No service supports all selected actions. Remove an action to continue.</p>
              )}
              {services.map((id) => (
                <label key={id}>
                  <input type="checkbox" name="services" value={id} disabled={busy} /> {id}
                </label>
              ))}
            </fieldset>
          )}
          {target.roots.map((root) => (
            <fieldset key={root.rootId}>
              <legend>Folder {root.rootId}</legend>
              {root.read && (
                <label>
                  <input type="checkbox" name="read" value={root.rootId} disabled={busy} /> Read text
                </label>
              )}
              {root.read && root.export && (
                <label>
                  <input type="checkbox" name="export" value={root.rootId} disabled={busy} /> Export files (includes
                  read)
                </label>
              )}
              {root.write && (
                <label>
                  <input type="checkbox" name="write" value={root.rootId} disabled={busy} /> Create files
                </label>
              )}
              {root.backend === 'managed' && root.read && root.write && root.replace && (
                <label>
                  <input type="checkbox" name="replace" value={root.rootId} disabled={busy} /> Replace a matching
                  version (includes read and create)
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
        Give access to {target.alias}
      </button>
    </form>
  );
}
