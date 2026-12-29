import type {
  ConnectionSetupResult,
  ConnectionView,
  CredentialInput,
  ImportApplyResult,
  ImportItem,
  ImportPreview,
} from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { ChangeOutcome, DataTable, type InputEvent, KeyValues, Locked, Panel, Status } from '../components.js';
import { holds, type Tone } from '../format.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';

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
    return 'The name must start with a lowercase letter and use only a-z, 0-9, "_" and "-" (at most 32 characters).';
  }
  let url: URL;
  try {
    url = new URL(form.url);
  } catch {
    return 'The URL must be an absolute https URL of the server’s Streamable HTTP endpoint.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'The URL must use https.';
  if (url.username || url.password || url.hash)
    return 'Remove credentials and fragments from the URL. Use a header for secrets.';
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

const actionTone = (action: ImportItem['action']): Tone =>
  action === 'create' ? 'ok' : action === 'skip' ? 'unknown' : 'error';

/** The `only` list of an apply: omitted when every creatable entry is selected. */
export function importOnly(items: readonly ImportItem[], selected: ReadonlySet<string>): string[] | undefined {
  const creatable = items.filter((item) => item.action === 'create').map((item) => item.source);
  const chosen = creatable.filter((source) => selected.has(source));
  return chosen.length === creatable.length ? undefined : chosen;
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

export function AddOne({
  name = '',
  url = '',
  headerName,
  connections,
}: {
  name?: string;
  url?: string;
  headerName?: string;
  connections: ReturnType<typeof useExistingConnections>;
}) {
  const { client } = useConsole();
  const [form, setForm] = useState<AddForm>(() => initialConnection(name, url, headerName));
  const rows = connections.result?.ok ? connections.result.data.items : [];
  const existing = matchingConnection(rows, form.url);
  const taken = rows.find((row) => row.name === form.name);
  const duplicate = existing ?? taken;
  const [reviewing, setReviewing] = useState(false);
  const change = useChange<ConnectionSetupResult>();
  const problem = addFormProblem(form) ?? (taken ? 'This name is already in use. Choose another name.' : null);
  const set = (patch: Partial<AddForm>) => {
    setForm({ ...form, ...patch });
    setReviewing(false);
  };

  const reviewed = reviewing && !problem ? new URL(form.url) : null;
  const submit = async () => {
    const body = {
      name: form.name,
      url: form.url,
      credential: credentialOf(form),
      ...(form.auth === 'database' ? { kind: 'database' } : {}),
    };
    // The secret leaves the page with this request; the form forgets it whatever the answer.
    setForm({ ...form, headerValue: '' });
    setReviewing(false);
    const result = await change.run('Add connection', () => client.post('POST /connections', {}, body));
    if (result?.ok) setForm(EMPTY);
    connections.reload();
  };

  return (
    <Panel title="Add one server" id="add-one">
      <form
        aria-label="Add one server"
        onSubmit={(event) => {
          event.preventDefault();
          if (!problem) setReviewing(true);
        }}
      >
        <div class="filters">
          <label class="field">
            Name
            <input
              value={form.name}
              required
              maxLength={32}
              autocomplete="off"
              spellcheck={false}
              onInput={(event: InputEvent) => set({ name: event.currentTarget.value })}
            />
          </label>
          <label class="field field-wide">
            {form.auth === 'database' ? 'Database runner HTTPS URL' : 'Streamable HTTP URL'}
            <input
              type="url"
              value={form.url}
              required
              maxLength={2048}
              autocomplete="off"
              spellcheck={false}
              onInput={(event: InputEvent) => set({ url: event.currentTarget.value })}
            />
          </label>
          <label class="field">
            Credential
            <select
              value={form.auth}
              onChange={(event: InputEvent) =>
                set({
                  auth:
                    event.currentTarget.value === 'database'
                      ? 'database'
                      : event.currentTarget.value === 'api_key'
                        ? 'api_key'
                        : 'none',
                  headerValue: '',
                })
              }
            >
              <option value="none">None, or OAuth after adding</option>
              <option value="api_key">One header (API key or token)</option>
              <option value="database">Database runner</option>
            </select>
          </label>
          {form.auth === 'database' ? (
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
          ) : null}
          {form.auth === 'api_key' ? (
            <>
              <label class="field">
                Header name
                <input
                  value={form.headerName}
                  maxLength={64}
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(event: InputEvent) => set({ headerName: event.currentTarget.value })}
                />
              </label>
              <label class="field">
                Header value
                <input
                  type="password"
                  value={form.headerValue}
                  maxLength={4096}
                  autocomplete="off"
                  spellcheck={false}
                  onInput={(event: InputEvent) => set({ headerValue: event.currentTarget.value })}
                />
              </label>
            </>
          ) : null}
        </div>
        {form.auth === 'database' ? (
          <p class="notice">
            Enter the grant for one tenant. Keep the database password on the runner. Query results travel through the
            gateway to your agent. Review the allowed tools on the connection before use.
          </p>
        ) : (
          <p class="meta">
            The gateway seals the credential when it stores it and never returns it; nothing here shows it again. For
            OAuth servers choose None, then authorize from the connection’s page. For several headers,{' '}
            <a href={href('/connections/new')}>import a client configuration</a>.
          </p>
        )}
        {duplicate ? (
          <p class="notice" role="status">
            {existing ? 'This endpoint is already saved.' : 'A connection uses this name.'}{' '}
            <a href={href(`/connections/${segment(duplicate.id)}`)}>Manage {duplicate.name}</a>
            {existing ? ' or choose another name for a separate account.' : null}
          </p>
        ) : null}
        {connections.result && !connections.result.ok ? (
          <p class="meta">Could not check for existing connections. Check Servers before adding.</p>
        ) : null}
        {problem && (form.name || form.url) ? <p class="meta">{problem}</p> : null}
        <button type="submit" disabled={problem !== null || change.busy !== null || connections.loading}>
          Review
        </button>
      </form>
      {reviewed ? (
        <section class="notice" aria-label="Review the new connection">
          <strong>Review before adding</strong>
          <KeyValues
            items={[
              ['Name', <code>{form.name}</code>],
              [
                'Endpoint',
                <code>
                  {reviewed.origin}
                  {reviewed.pathname}
                  {reviewed.search ? ' (query hidden)' : ''}
                </code>,
              ],
              [
                'Credential',
                form.auth === 'database' ? (
                  'Database runner grant (hidden, sealed on the gateway)'
                ) : form.auth === 'api_key' ? (
                  <>
                    one header, <code>{form.headerName}</code> (value hidden, sealed on the gateway)
                  </>
                ) : (
                  'none'
                ),
              ],
              ['Then', 'the gateway tests the server and reads its tool catalog once'],
            ]}
          />
          <button type="button" class="primary" onClick={submit} disabled={change.busy !== null}>
            Add connection
          </button>{' '}
          <button type="button" onClick={() => setReviewing(false)}>
            Edit
          </button>
        </section>
      ) : null}
      {change.busy ? (
        <p class="meta" role="status">
          Adding, testing and reading the catalog…
        </p>
      ) : null}
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(data) => (
            <>
              <Status tone={data.error ? 'warn' : 'ok'}>added</Status>{' '}
              <a href={href(`/connections/${segment(data.connection.id)}`)}>{data.connection.name}</a>{' '}
              {data.error
                ? `was stored, but its first check failed (${data.error.code}): ${data.error.message}`
                : `answered; ${data.catalog?.total ?? 0} tools catalogued, ${data.catalog?.quarantined ?? 0} waiting for review.`}
              <p>
                <a class="button" href={href(`/connections/${segment(data.connection.id)}`)}>
                  Manage server and authorize OAuth
                </a>
              </p>
              {(data.warnings ?? []).map((warning) => (
                <div key={warning} class="meta">
                  {warning}
                </div>
              ))}
            </>
          )}
        />
      ) : null}
    </Panel>
  );
}

function ImportItems({
  items,
  selected,
  onToggle,
}: {
  items: readonly ImportItem[];
  selected?: ReadonlySet<string>;
  onToggle?: (source: string, on: boolean) => void;
}) {
  return (
    <DataTable
      caption="Servers in the configuration"
      rows={items}
      rowKey={(item) => item.source}
      empty="The configuration lists no server."
      columns={[
        ...(selected && onToggle
          ? [
              {
                header: 'Import',
                render: (item: ImportItem) =>
                  item.action === 'create' ? (
                    <input
                      type="checkbox"
                      aria-label={`Import ${item.source}`}
                      checked={selected.has(item.source)}
                      onChange={(event: InputEvent) =>
                        onToggle(item.source, (event.currentTarget as HTMLInputElement).checked)
                      }
                    />
                  ) : null,
              },
            ]
          : []),
        { header: 'Entry', render: (item) => <code>{item.source}</code> },
        {
          header: 'Result',
          render: (item) => (
            <>
              <Status tone={actionTone(item.action)}>{item.action}</Status>
              {item.message ? <div class="meta">{item.message}</div> : null}
            </>
          ),
        },
        {
          header: 'Connection',
          render: (item) =>
            item.id ? (
              <a href={href(`/connections/${segment(item.id)}`)}>{item.name}</a>
            ) : (
              (item.name ?? <span class="meta">none</span>)
            ),
        },
        { header: 'URL', render: (item) => (item.url ? <code>{item.url}</code> : <span class="meta">none</span>) },
        {
          header: 'Credential',
          render: (item) =>
            item.credential ? (
              <>
                {item.credential.type}
                {item.credential.headerNames.length > 0 ? (
                  <div class="meta">headers {item.credential.headerNames.join(', ')} (values hidden)</div>
                ) : null}
              </>
            ) : (
              <span class="meta">none</span>
            ),
        },
        {
          header: 'Notes',
          render: (item) =>
            item.warnings.length > 0 ? item.warnings.map((warning) => <div key={warning}>{warning}</div>) : null,
        },
      ]}
    />
  );
}

function ImportConfig() {
  const { client } = useConsole();
  const [config, setConfig] = useState('');
  const [preview, setPreview] = useState<{ text: string; data: ImportPreview } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const previewing = useChange<ImportPreview>();
  const applying = useChange<ImportApplyResult>();

  const runPreview = async () => {
    const text = config;
    const result = await previewing.run('Preview import', () =>
      client.post('POST /connections/import/preview', {}, { config: text }),
    );
    if (result?.ok) {
      setPreview({ text, data: result.data });
      setSelected(new Set(result.data.items.filter((item) => item.action === 'create').map((item) => item.source)));
      applying.clear();
    } else setPreview(null);
  };

  const apply = async () => {
    if (!preview) return;
    const only = importOnly(preview.data.items, selected);
    const body = { config: preview.text, ...(only ? { only } : {}) };
    // The pasted configuration may carry header secrets; it leaves the page with this request.
    setConfig('');
    setPreview(null);
    previewing.clear();
    await applying.run('Import connections', () => client.post('POST /connections/import/apply', {}, body));
  };

  const current = preview && preview.text === config ? preview : null;
  const chosen = current
    ? current.data.items.filter((item) => item.action === 'create' && selected.has(item.source))
    : [];

  return (
    <Panel title="Import a client configuration" id="import">
      <p class="meta">
        Paste the <code>mcpServers</code> (or VS Code <code>servers</code>) JSON of an MCP client. Only remote
        Streamable HTTP servers can be imported; local commands are refused, because the gateway never runs commands.
        Header values are sealed on the gateway and never shown again; the preview names headers only. The box is
        cleared once you import.
      </p>
      <label class="field" for="import-config">
        Configuration JSON
      </label>
      <textarea
        id="import-config"
        rows={8}
        spellcheck={false}
        autocomplete="off"
        value={config}
        maxLength={60_000}
        onInput={(event) => setConfig((event.currentTarget as HTMLTextAreaElement).value)}
      />
      <div class="filters">
        <button type="button" onClick={runPreview} disabled={config.trim() === '' || previewing.busy !== null}>
          {previewing.busy ? 'Previewing…' : 'Preview'}
        </button>
      </div>
      {previewing.last && !previewing.last.result.ok ? (
        <ChangeOutcome label={previewing.last.label} result={previewing.last.result} success={() => null} />
      ) : null}
      {preview && !current ? (
        <p class="meta" role="status">
          The configuration changed since the preview; preview it again.
        </p>
      ) : null}
      {current ? (
        <>
          <p class="meta">
            {current.data.summary.create} to create, {current.data.summary.skip} skipped, {current.data.summary.refuse}{' '}
            refused. The gateway checks everything again when you import.
          </p>
          <ImportItems
            items={current.data.items}
            selected={selected}
            onToggle={(source, on) => {
              const next = new Set(selected);
              if (on) next.add(source);
              else next.delete(source);
              setSelected(next);
            }}
          />
          <button
            type="button"
            class="primary"
            onClick={apply}
            disabled={chosen.length === 0 || applying.busy !== null}
          >
            Import {chosen.length} connection{chosen.length === 1 ? '' : 's'}
          </button>
        </>
      ) : null}
      {applying.last ? (
        <ChangeOutcome
          label={applying.last.label}
          result={applying.last.result}
          success={(data) => (
            <>
              <p>
                {data.summary.create} created, {data.summary.skip} skipped, {data.summary.refuse} refused. New
                connections are pending: open each one and test it.
              </p>
              <ImportItems items={data.items} />
            </>
          )}
        />
      ) : null}
      {applying.last && !applying.last.result.ok && applying.last.result.code === 'import_failed' ? (
        <p class="meta">
          Some connections may exist: <a href={href('/connections')}>list your connections</a> before importing again.
        </p>
      ) : null}
    </Panel>
  );
}

export function ConnectionNewPage() {
  const connections = useExistingConnections();
  const { session } = useConsole();
  if (!holds(session.scopes, MANAGE)) {
    return (
      <>
        <h1>Add a connection</h1>
        <Locked scope={MANAGE} what="Adding connections" />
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
        <h1>Add a connection</h1>
        <a class="button" href={href('/discover')}>
          Browse the registry
        </a>
      </div>
      <div class="narrow-page">
        <AddOne connections={connections} />
        <ImportConfig />
      </div>
    </>
  );
}
