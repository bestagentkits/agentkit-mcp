import '../../styles/database-setup.css';
import { useEffect, useRef, useState } from 'preact/hooks';
import { type Failure, outcomeUnknown } from '../api.js';
import { type InputEvent, Panel, Status } from '../components.js';
import { Icon } from '../icons.js';
import { useChange, useConsole, useResource } from '../state.js';
import { addFormProblem, CONNECTION_NAME, credentialOf } from './connection-new.js';
import { FieldAccess } from './database-setup-access.js';
import {
  type Credentials,
  credentials,
  directSource,
  type InspectedObject,
  type Preset,
  portsFor,
  presets,
  type Source,
  startingPreset,
  type ToolGrant,
  tlsWarning,
} from './database-setup-model.js';

interface SetupActions {
  onCancel: () => void;
  onCreated: (id: string) => void;
}

/** What a link put in the form. */
interface Prefill {
  engine?: string | null;
  name?: string;
  linked?: boolean;
}

function safeFailure(failure: Failure, inspect = false) {
  // Database and proxy errors can contain a DSN. Only display fixed recovery instructions.
  if (failure.kind === 'rate_limited') return 'Too many requests. Wait a minute and try again.';
  if (failure.kind === 'denied') return 'Your account cannot make this change. Check your management permissions.';
  if (failure.status === 409)
    return 'The name is taken or the connection changed. Refresh Databases and check before trying again.';
  if (!inspect && outcomeUnknown(failure))
    return 'The gateway did not confirm the change. Check Databases before trying again.';
  // The gateway words this one itself from a fixed list, so it is safe to show.
  if (failure.code === 'source_unavailable') return failure.message;
  if (failure.code === 'invalid_source' || inspect)
    return 'Could not read this schema. Check the endpoint, credentials, network access and read permissions. Only if the server has no TLS or a self-signed certificate, paste its URL with sslmode=disable or sslmode=prefer; the login can then be read on the network.';
  return 'The gateway could not save these settings. Check your connection details and access choices.';
}

function SourceInputs({
  preset,
  form,
  change,
}: {
  preset: Preset;
  form: Credentials;
  change: (patch: Partial<Credentials>) => void;
}) {
  const { engine } = preset;
  const input = (
    label: string,
    key: keyof Omit<Credentials, 'byUrl'>,
    placeholder = '',
    secret = false,
    optional = false,
  ) => {
    const props = {
      id: `db-source-${key}`,
      value: form[key],
      placeholder,
      required: !optional,
      autoCapitalize: 'none' as const,
      autocomplete: 'off',
      spellcheck: false,
      maxLength: key === 'url' ? 8192 : 4096,
      onInput: (e: InputEvent) => change({ [key]: e.currentTarget.value }),
    };
    return (
      <label class="field" key={key} for={props.id}>
        {label}
        {secret ? <input type="password" {...props} /> : <input type="text" {...props} />}
      </label>
    );
  };
  if (engine === 'sqlite') return input('Snapshot filename', 'database', 'reports.sqlite');
  if (engine === 'd1')
    return (
      <>
        <div class="db-setup-pair">
          {input('Account ID', 'account', '32 characters')}
          {input('Database ID', 'database', 'Database UUID')}
        </div>
        {input('D1 API token', 'password', '', true)}
      </>
    );
  if (engine === 'runner')
    return (
      <>
        {input('Runner HTTPS URL', 'url', 'https://runner.example.com/mcp')}
        {input('Runner grant', 'password', 'Grant without the Bearer prefix', true)}
      </>
    );
  const ports = portsFor(preset);
  return (
    <>
      <fieldset class="db-setup-modes" aria-label="Connection method">
        <button type="button" aria-pressed={!form.byUrl} onClick={() => form.byUrl && change(credentials(preset))}>
          Enter fields
        </button>
        <button
          type="button"
          aria-pressed={form.byUrl}
          onClick={() => !form.byUrl && change({ ...credentials(preset), byUrl: true })}
        >
          Paste URL
        </button>
      </fieldset>
      {form.byUrl ? (
        <>
          {input('Connection URL', 'url', 'Paste the full connection string', true)}
          {input('Database (if the URL has none)', 'database', 'reporting', false, true)}
          <p class="meta">
            {engine === 'mongodb'
              ? 'Use one hostname or an SRV URL. TLS is on unless the URL says tls=false.'
              : 'Any port and sslmode work. Without sslmode, the certificate is verified.'}
          </p>
          {tlsWarning(form.url) && <p class="notice">{tlsWarning(form.url)}</p>}
        </>
      ) : (
        <>
          <div class="db-setup-host">
            {input('Host', 'host', preset.host ?? 'db.example.com')}
            {ports.length > 0 && (
              <label class="field">
                Port
                <input
                  value={form.port}
                  inputMode="numeric"
                  list="db-source-ports"
                  maxLength={5}
                  required
                  autocomplete="off"
                  onInput={(e: InputEvent) => change({ port: e.currentTarget.value })}
                />
                <datalist id="db-source-ports">
                  {ports.map((port) => (
                    <option key={port} value={port} />
                  ))}
                </datalist>
              </label>
            )}
          </div>
          <div class="db-setup-pair">
            {input('Database', 'database', 'reporting')}
            {engine === 'mongodb' && input('Authentication database (optional)', 'authSource', 'admin', false, true)}
          </div>
          <div class="db-setup-pair">
            {input('Username', 'username', 'report_reader', false, engine === 'mongodb')}
            {input('Password', 'password', '', true, true)}
          </div>
        </>
      )}
    </>
  );
}

function Actions({ label, busy, cancel }: { label: string; busy: string | null; cancel: () => void }) {
  return (
    <div class="actions">
      <button type="submit" class="primary" aria-busy={!!busy} disabled={!!busy}>
        {busy ?? label}
      </button>
      <button type="button" onClick={cancel} disabled={!!busy}>
        Cancel
      </button>
    </div>
  );
}

function CredentialStep({
  engines,
  selected,
  setSelected,
  name,
  setName,
  onInspected,
  onCreated,
  onCancel,
}: SetupActions & {
  engines: string[];
  selected: Preset;
  setSelected: (preset: Preset) => void;
  name: string;
  setName: (name: string) => void;
  onInspected: (source: Source, objects: InspectedObject[]) => void;
}) {
  const { client } = useConsole();
  const [form, setForm] = useState(() => credentials(selected));
  const [error, setError] = useState('');
  const [review, setReview] = useState(false);
  const inspect = useChange<{ objects: InspectedObject[] }>();
  const create = useChange<{ connection: { id: string } }>();
  const busy = inspect.busy ?? create.busy;
  const runner = selected.engine === 'runner';
  const change = (patch: Partial<Credentials>) => {
    setForm({ ...form, ...patch });
    setError('');
  };
  const submit = async () => {
    if (busy) return;
    setError('');
    if (!CONNECTION_NAME.test(name)) {
      setError('Start with a lowercase letter. Use up to 32 lowercase letters, digits, underscores or hyphens.');
      return;
    }
    if (runner) {
      const enrollment = {
        name,
        auth: 'database' as const,
        url: form.url,
        headerName: 'Authorization',
        headerValue: form.password,
      };
      const problem = addFormProblem(enrollment);
      if (problem) {
        setError(problem);
        return;
      }
      if (!review) {
        setReview(true);
        return;
      }
      const body = {
        name,
        kind: 'database',
        url: form.url,
        credential: credentialOf(enrollment),
      };
      setReview(false);
      setForm(credentials(selected));
      const result = await create.run('Connecting…', () => client.post('POST /connections', {}, body));
      if (result?.ok) onCreated(result.data.connection.id);
      else if (result) setError(safeFailure(result));
      return;
    }
    const source = directSource(selected, form);
    if (!source.value) {
      setError(source.error);
      return;
    }
    setForm({ ...form, password: '', url: '' });
    const result = await inspect.run('Testing connection…', () =>
      client.post('POST /databases/inspect', {}, { source: source.value }),
    );
    if (!result) return;
    if (!result.ok) {
      setError(safeFailure(result, true));
      return;
    }
    const objects = result.data.objects.filter((object) => Object.keys(object.fields).length > 0);
    if (!objects.length) {
      setError('Connected, but there are no readable fields. Check the role and supported column types.');
      return;
    }
    onInspected(source.value, objects);
  };
  return (
    <Panel
      title={review ? 'Review runner' : 'Connection details'}
      id="db-setup-connect"
      actions={<Status tone="unknown">{runner ? 'Runner' : 'Step 1 of 2'}</Status>}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
        aria-label="Database connection"
        autocomplete="off"
      >
        <fieldset class="db-setup-fields" disabled={!!busy}>
          {review ? (
            <div>
              <p>
                Connect <strong>{name}</strong> to <code>{new URL(form.url).origin}</code> with this grant?
              </p>
              <p class="meta">
                The gateway seals the grant. Your database password stays on the runner. Review each query before it can
                run.
              </p>
              <button
                type="button"
                onClick={() => {
                  setReview(false);
                  setForm({ ...form, password: '' });
                }}
              >
                Edit details
              </button>
            </div>
          ) : (
            <>
              <div class="db-setup-pair">
                <label class="field">
                  Connector
                  <select
                    value={selected.label}
                    onChange={(e: InputEvent) => {
                      const next = presets.find((p) => p.label === e.currentTarget.value);
                      if (next) {
                        setSelected(next);
                        setForm(credentials(next));
                        setError('');
                      }
                    }}
                  >
                    {presets.map((p) => (
                      <option
                        key={p.label}
                        value={p.label}
                        disabled={p.engine !== 'runner' && !engines.includes(p.engine)}
                      >
                        {p.label}
                        {p.engine !== 'runner' && !engines.includes(p.engine) ? ' · use a runner' : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <label class="field">
                  Connection name
                  <input
                    value={name}
                    placeholder="support"
                    maxLength={32}
                    required
                    autocomplete="off"
                    spellcheck={false}
                    autoCapitalize="none"
                    onInput={(e: InputEvent) => {
                      setName(e.currentTarget.value);
                      setError('');
                    }}
                  />
                </label>
              </div>
              <p class="meta">{selected.hint}</p>
              <SourceInputs key={selected.label} preset={selected} form={form} change={change} />
              <p class="db-setup-note">
                <Icon name="key" />
                <span>
                  {runner
                    ? 'Only the runner grant goes to the gateway. Use a separate grant per tenant.'
                    : 'The gateway checks your schema now and seals your connection when you save. Any login works and reads stay read-only; a read-only login is safest. For a private network, choose Database runner.'}
                </span>
              </p>
            </>
          )}
          {error && (
            <p class="notice" role="alert">
              {error}
            </p>
          )}
          <Actions
            busy={busy}
            label={runner ? (review ? 'Connect runner' : 'Review runner') : 'Test connection'}
            cancel={onCancel}
          />
        </fieldset>
      </form>
    </Panel>
  );
}

function SetupWizard({
  engines,
  engine = null,
  name: given = '',
  linked = false,
  onCreated,
  onCancel,
}: SetupActions & Prefill & { engines: string[] }) {
  const { client } = useConsole();
  const [start] = useState(() => startingPreset(engines, engine));
  const [selected, setSelected] = useState(start.preset);
  const [name, setName] = useState(given);
  // Keep the source off screen for the field-selection step. Drop it after the one save attempt.
  const [tested, setTested] = useState<{ source: Source; objects: InspectedObject[] }>();
  const [error, setError] = useState('');
  const [stillOff, setStillOff] = useState<{ id: string; empty: boolean }>();
  const save = useChange<{ connection: { id: string } }>();
  const panel = useRef<HTMLDivElement>(null);
  const previous = useRef(false);
  useEffect(() => {
    if (previous.current !== !!tested) {
      const heading = panel.current?.querySelector<HTMLElement>('h2');
      if (heading) {
        heading.tabIndex = -1;
        heading.focus();
      }
    }
    previous.current = !!tested;
  }, [tested]);
  // The owner just chose what these tools read, so approve them instead of asking again for each one.
  // Anything that fails here stays off and waits in the database's tool list.
  async function turnOn(id: string) {
    const listed = await client.get('GET /connections/{id}/tools', { id }, { limit: 100 });
    if (!listed.ok) return 'off';
    // An empty catalog means the refresh after saving failed; there is nothing to approve yet.
    if (!listed.data.items.length) return 'empty';
    let allOn = true;
    for (const { name: tool, fingerprint, state } of listed.data.items) {
      if (state !== 'quarantined') continue;
      const approved = await client.patch(
        'PATCH /connections/{id}/tools/{name}',
        { id, name: tool },
        { approve: true, fingerprint },
      );
      allOn &&= approved.ok;
    }
    return allOn ? 'on' : 'off';
  }
  async function submit(grant: ToolGrant) {
    if (!tested || save.busy) return;
    const body = { name, source: tested.source, ...grant };
    let tools: 'on' | 'off' | 'empty' = 'on';
    const response = await save.run('Saving…', async () => {
      const created = await client.post('POST /databases', {}, body);
      if (created.ok) tools = await turnOn(created.data.connection.id);
      return created;
    });
    if (!response) return;
    setTested(undefined);
    if (!response.ok) setError(safeFailure(response));
    else if (tools === 'on') onCreated(response.data.connection.id);
    else setStillOff({ id: response.data.connection.id, empty: tools === 'empty' });
  }
  if (stillOff)
    return (
      <div class="db-setup">
        <p role="alert" class="notice">
          {stillOff.empty
            ? 'The connection is saved, but its queries could not be loaded. Refresh the catalog on the database page.'
            : 'The connection is saved, but some queries are still off. Approve them in its query list.'}
        </p>
        <button type="button" class="primary" onClick={() => onCreated(stillOff.id)}>
          Open the database
        </button>
      </div>
    );
  return (
    <div ref={panel} class="db-setup">
      {error && (
        <p role="alert" class="notice">
          {error}
        </p>
      )}
      {!tested && linked && (
        <p class="notice notice-warn" role="note">
          A link filled in this form. Nothing is connected until you press{' '}
          {selected.engine === 'runner' ? 'Review runner' : 'Test connection'}.
        </p>
      )}
      {!tested && start.unavailable && engines.length > 0 && selected.engine === 'runner' && (
        <p class="notice">This gateway cannot connect to {start.unavailable} directly. A database runner can.</p>
      )}
      {tested ? (
        <FieldAccess
          name={name}
          engine={tested.source.engine}
          objects={tested.objects}
          onCancel={onCancel}
          onSave={submit}
          busy={save.busy}
          onBack={() => setTested(undefined)}
        />
      ) : (
        <CredentialStep
          engines={engines}
          name={name}
          setName={setName}
          selected={selected}
          setSelected={setSelected}
          onCreated={onCreated}
          onCancel={onCancel}
          onInspected={(source, objects) => {
            setError('');
            setTested({ source, objects });
          }}
        />
      )}
    </div>
  );
}

function InsecureContext() {
  return (
    <p class="notice" role="alert">
      Open the dashboard over HTTPS or on localhost before entering database credentials.
    </p>
  );
}

export function DatabaseSetup(actions: SetupActions & Prefill) {
  const { client } = useConsole();
  const capabilities = useResource(() => client.get('GET /databases/capabilities'), [client]);
  if (window.isSecureContext === false) return <InsecureContext />;
  if (capabilities.loading) return <p role="status">Loading connectors…</p>;
  return (
    <>
      {!capabilities.result?.ok && (
        <p class="notice" role="alert">
          Cannot load the direct connectors.{' '}
          <button type="button" onClick={capabilities.reload}>
            Retry
          </button>
        </p>
      )}
      <SetupWizard {...actions} engines={capabilities.result?.ok ? capabilities.result.data.engines : []} />
    </>
  );
}

export function DatabaseRotate({
  id,
  engine,
  revision,
  onSaved,
  onCancel,
}: {
  id: string;
  engine: string;
  revision: string;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const { client } = useConsole();
  const preset = presets.find((p) => p.engine === engine);
  const [form, setForm] = useState(() => credentials(preset ?? { label: '', engine: 'runner', hint: '' }));
  const [error, setError] = useState('');
  const save = useChange();
  if (!preset || engine === 'runner' || engine === 'sqlite')
    return <p>This source has no direct credential to rotate here.</p>;
  if (window.isSecureContext === false) return <InsecureContext />;
  async function rotate() {
    if (!preset || save.busy) return;
    const source = directSource(preset, form);
    if (!source.value) {
      setError(source.error);
      return;
    }
    setForm(credentials(preset));
    const result = await save.run('Replacing…', () =>
      client.post('POST /databases/{id}/rotate', { id }, { revision, source: source.value }),
    );
    if (result?.ok) onSaved();
    else if (result) setError(safeFailure(result));
  }
  return (
    <form
      class="db-setup"
      onSubmit={(e) => {
        e.preventDefault();
        void rotate();
      }}
      autocomplete="off"
      aria-label="Replace database credential"
    >
      <fieldset class="db-setup-fields" disabled={!!save.busy}>
        <p class="meta">
          Enter the same {preset.label} target with a new login. Review the queries again after saving.
        </p>
        <SourceInputs
          preset={preset}
          form={form}
          change={(patch) => {
            setError('');
            setForm({ ...form, ...patch });
          }}
        />
        {error && (
          <p class="notice" role="alert">
            {error}
          </p>
        )}
        <Actions busy={save.busy} label="Replace credential" cancel={onCancel} />
      </fieldset>
    </form>
  );
}
