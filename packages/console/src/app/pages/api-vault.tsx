import { useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { type Draft, definition, object, stringValue } from '../api-vault-draft.js';
import {
  CREDENTIAL_TYPES,
  type CredentialType,
  credentialBody,
  credentialLabel,
  credentialTypeLabel,
  type DiffView,
  type DryRunView,
  type EnvironmentRow,
  effectText,
  ownsCredential,
  readDryRun,
  readEnvironments,
  readHistory,
  readOperations,
  readVersionDiff,
  readVersions,
} from '../api-vault-views.js';
import {
  ChangeOutcome,
  DataTable,
  type InputEvent,
  Locked,
  Panel,
  RefreshButton,
  Resource,
  Status,
  Time,
  useNow,
} from '../components.js';
import { connectionTone, formatDuration, holds, outcomeTone, type Tone } from '../format.js';
import { href, navigate, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { VaultEditor } from './api-vault-editor.js';
import { PAGE_SIZE, pageOffset } from './connections.js';

const MANAGE = 'mcp:manage';

const stateTone = (state: string): Tone =>
  state === 'active' ? 'ok' : state === 'quarantined' ? 'warn' : state === 'stale' ? 'error' : 'unknown';

/**
 * The flag probe: the history route is mounted only with API_VAULT_ENABLED, so a 404 "No such route"
 * (read as `unavailable`) means API Vault is off on this gateway.
 */
function useApiVaultProbe(enabled: boolean) {
  const { client } = useConsole();
  return useResource(enabled ? () => client.get('GET /api-history', {}, { limit: 1, fields: 'id' }) : null, [enabled]);
}

function OffNotice() {
  return (
    <div class="notice notice-warn" role="status">
      <strong>API Vault is off on this gateway.</strong> An operator turns it on with{' '}
      <code>API_VAULT_ENABLED=true</code>; until then REST collections cannot be added or called.
    </div>
  );
}

/** The REST collections (API Vault): REST connections whose tools are their stored operations. */
export function ApiVaultPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const [draft, setDraft] = useState<Draft | null>(null);
  const offset = pageOffset(query, 'offset');
  const probe = useApiVaultProbe(manage);
  const list = useResource(
    manage ? () => client.get('GET /connections', {}, { kind: 'rest', limit: PAGE_SIZE, offset }) : null,
    [manage, offset],
  );
  if (!manage) {
    return (
      <>
        <h1>API Vault</h1>
        <Locked scope={MANAGE} what="REST collections" />
      </>
    );
  }
  const off = probe.result && !probe.result.ok && probe.result.kind === 'unavailable';
  return (
    <>
      <div class="panel-head">
        <h1>API Vault</h1>
        <RefreshButton busy={list.loading} onClick={list.reload} />
      </div>
      <p class="meta">
        REST collections the gateway calls for your agents. Credentials are sealed on the gateway and never shown;
        agents call operations through <code>mcp_call_tool</code> or <code>api_call_batch</code>, and every new or
        changed operation waits here for your approval.
      </p>
      {off ? (
        <OffNotice />
      ) : (
        <Panel
          title="REST collections"
          id="collections"
          actions={
            probe.result?.ok ? (
              <div class="actions">
                <button class="primary" type="button" onClick={() => setDraft({ kind: 'create' })}>
                  New collection
                </button>
                <button type="button" onClick={() => setDraft({ kind: 'import' })}>
                  Import
                </button>
              </div>
            ) : null
          }
        >
          {draft ? (
            <VaultEditor
              draft={draft}
              close={() => setDraft(null)}
              saved={(data) => {
                setDraft(null);
                const id = stringValue(object(object(data)?.connection)?.id);
                if (id) navigate(href(`/api-vault/${segment(id)}`));
                else list.reload();
              }}
            />
          ) : null}
          <Resource state={list} now={now} label="collections">
            {(data) => (
              <>
                <DataTable
                  caption={`Collections ${data.items.length === 0 ? 0 : offset + 1} to ${offset + data.items.length} of ${data.total}`}
                  rows={data.items}
                  rowKey={(item) => item.id}
                  empty="No REST collections yet. Create a collection or import a definition."
                  columns={[
                    {
                      header: 'Name',
                      render: (item) => <a href={href(`/api-vault/${segment(item.id)}`)}>{item.name}</a>,
                    },
                    {
                      header: 'Status',
                      render: (item) => (
                        <Status tone={connectionTone(item.status, item.enabled)}>
                          {item.enabled ? item.status : 'disabled'}
                        </Status>
                      ),
                    },
                    { header: 'Auth', render: (item) => item.authType },
                    { header: 'Last changed', render: (item) => <Time value={item.lastRefreshedAt} now={now} /> },
                  ]}
                />
                <nav aria-label="Collection pages" class="filters">
                  {offset > 0 ? (
                    <a class="button" href={href('/api-vault', { offset: String(Math.max(0, offset - PAGE_SIZE)) })}>
                      Previous page
                    </a>
                  ) : null}
                  {data.nextOffset !== null ? (
                    <a class="button" href={href('/api-vault', { offset: String(data.nextOffset) })}>
                      Next page
                    </a>
                  ) : null}
                </nav>
              </>
            )}
          </Resource>
        </Panel>
      )}
    </>
  );
}

function DiffSummary({ diff }: { diff: DiffView }) {
  const rows: [string, string[]][] = [
    ['Operations added', diff.added],
    ['Operations removed', diff.removed],
    ['Operations changed', diff.changed],
    ['Environments added', diff.environments.added],
    ['Environments removed', diff.environments.removed],
    ['Environments changed', diff.environments.changed],
  ];
  const shown = rows.filter(([, names]) => names.length > 0);
  return (
    <>
      {shown.length === 0 ? <p class="meta">No definition changes.</p> : null}
      <ul>
        {shown.map(([label, names]) => (
          <li key={label}>
            {label}:{' '}
            {names.map((name) => (
              <code key={name}>{name} </code>
            ))}
          </li>
        ))}
      </ul>
      {diff.breaking.length > 0 ? (
        <div class="notice notice-warn" role="status">
          <strong>Breaking for callers:</strong>
          <ul>
            {diff.breaking.map((entry) => (
              <li key={entry}>
                <code>{entry}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

/** A change previewed with `dryRun=true`, waiting for the person to confirm it. */
interface Pending {
  label: string;
  plan: DryRunView;
  commit: () => Promise<ApiResult<unknown>>;
}

function PendingChange({
  pending,
  busy,
  onConfirm,
  onCancel,
}: {
  pending: Pending;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section class="notice" aria-label={`Preview: ${pending.label}`}>
      <h3>Preview: {pending.label}</h3>
      <p class="meta">Nothing has changed yet. Confirming would:</p>
      {pending.plan.effects.length === 0 ? (
        <p>change nothing (the collection already matches).</p>
      ) : (
        <ul>
          {pending.plan.effects.map((effect) => (
            <li key={effect}>{effectText(effect)}</li>
          ))}
        </ul>
      )}
      {pending.plan.diff ? <DiffSummary diff={pending.plan.diff} /> : null}
      <div class="filters">
        <button type="button" class="primary" disabled={busy} onClick={onConfirm}>
          {busy ? 'Applying…' : `Confirm: ${pending.label}`}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </section>
  );
}

function CredentialForm({
  environment,
  busy,
  onSubmit,
  onCancel,
}: {
  environment: EnvironmentRow;
  busy: boolean;
  onSubmit: (body: { credential: Record<string, unknown> }) => void;
  onCancel: () => void;
}) {
  const [type, setType] = useState<CredentialType>('bearer');
  const [header, setHeader] = useState('X-API-Key');
  const [value, setValue] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <form
      aria-label={`Set the credential of ${environment.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        const built = credentialBody(type, value, header);
        if ('problem' in built) {
          setProblem(built.problem);
          return;
        }
        // The value leaves the page once, to the route that seals it.
        setValue('');
        setProblem(null);
        onSubmit(built.body);
      }}
    >
      <h3>
        Set the credential of <code>{environment.name}</code>
      </h3>
      <p class="meta">
        Sealed on the gateway and never shown again. Setting it voids every approval of this collection still usable.
      </p>
      <div class="filters">
        <label class="field">
          Type
          <select value={type} onChange={(e: InputEvent) => setType(e.currentTarget.value as CredentialType)}>
            {CREDENTIAL_TYPES.map((choice) => (
              <option key={choice} value={choice}>
                {credentialTypeLabel(choice)}
              </option>
            ))}
          </select>
        </label>
        {type === 'api_key' ? (
          <label class="field">
            Header
            <input value={header} onInput={(e: InputEvent) => setHeader(e.currentTarget.value)} />
          </label>
        ) : null}
        <label class="field">
          Value
          <input
            type="password"
            autocomplete="off"
            spellcheck={false}
            value={value}
            onInput={(e: InputEvent) => setValue(e.currentTarget.value)}
          />
        </label>
      </div>
      {problem ? (
        <p class="notice notice-warn" role="alert">
          {problem}
        </p>
      ) : null}
      <div class="filters">
        <button type="submit" class="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Seal credential'}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** One REST collection: operations with their review state, environments, versions and call history. */
export function ApiCollectionPage({ id }: { id: string }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const load = <T,>(fetch: () => Promise<ApiResult<T>>) => (manage ? fetch : null);
  const connection = useResource(
    load(() => client.get('GET /connections/{id}', { id })),
    [manage, id],
  );
  const [offset, setOffset] = useState(0);
  const operations = useResource(
    load(() => client.get('GET /connections/{id}/operations', { id }, { limit: 100, offset })),
    [manage, id, offset],
  );
  const tools = useResource(
    load(() => client.get('GET /connections/{id}/tools', { id }, { limit: 100, offset })),
    [manage, id, offset],
  );
  const environments = useResource(
    load(() => client.get('GET /connections/{id}/environments', { id }, { limit: 100 })),
    [manage, id],
  );
  const versions = useResource(
    load(() => client.get('GET /connections/{id}/versions', { id }, { limit: 20 })),
    [manage, id],
  );
  const history = useResource(
    load(() => client.get('GET /api-history', {}, { connection: id, limit: 20 })),
    [manage, id],
  );
  const change = useChange<unknown>();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [diff, setDiff] = useState<{ version: number; view: DiffView | null } | null>(null);
  const [editing, setEditing] = useState<EnvironmentRow | null>(null);

  if (!manage) {
    return (
      <>
        <h1>REST collection</h1>
        <Locked scope={MANAGE} what="REST collections" />
      </>
    );
  }

  const reloadAll = () => {
    for (const resource of [connection, operations, tools, environments, versions, history]) resource.reload();
  };
  const busy = change.busy !== null;
  const open = (next: Draft) => {
    setPending(null);
    setEditing(null);
    change.clear();
    setDraft(next);
  };
  const run = async (label: string, send: () => Promise<ApiResult<unknown>>) => {
    const result = await change.run(label, send);
    if (result?.ok) reloadAll();
    return result;
  };
  /** Preview a change with dryRun, then hold it for confirmation. */
  const preview = async (
    label: string,
    dry: () => Promise<ApiResult<unknown>>,
    commit: () => Promise<ApiResult<unknown>>,
  ) => {
    setPending(null);
    const result = await change.run(`Preview: ${label}`, dry);
    if (!result?.ok) return;
    const plan = readDryRun(result.data);
    if (plan) {
      change.clear();
      setPending({ label, plan, commit });
    }
  };
  const confirm = async () => {
    if (!pending) return;
    const current = pending;
    setPending(null);
    await run(current.label, current.commit);
  };

  const showDiff = async (version: number) => {
    const result = await change.run(`Diff v${version}`, () =>
      client.get('GET /connections/{id}/versions/{version}/diff', { id, version: String(version) }),
    );
    if (result?.ok) {
      change.clear();
      setDiff({ version, view: readVersionDiff(result.data) });
    }
  };

  return (
    <>
      <p>
        <a href={href('/api-vault')}>← API Vault</a>
      </p>
      <Resource state={connection} now={now} label="the collection">
        {(data) => (
          <div class="panel-head">
            <h1>{data.connection.name}</h1>
            <Status tone={connectionTone(data.connection.status, data.connection.enabled)}>
              {data.connection.enabled ? data.connection.status : 'disabled'}
            </Status>
            {object(data.connection)?.kind === 'rest' ? (
              <span class="actions">
                <button type="button" disabled={busy} onClick={() => open({ kind: 'import', id })}>
                  Import
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    open({ kind: 'toggle', id, name: data.connection.name, enabled: data.connection.enabled })
                  }
                >
                  {data.connection.enabled ? 'Disable' : 'Enable'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => open({ kind: 'remove', id, name: data.connection.name })}
                >
                  Delete collection
                </button>
              </span>
            ) : null}
            <RefreshButton busy={connection.loading} onClick={reloadAll} />
          </div>
        )}
      </Resource>
      {draft && 'id' in draft && draft.id === id ? (
        <VaultEditor
          draft={draft}
          close={() => setDraft(null)}
          saved={() => {
            setDraft(null);
            if (draft.kind === 'remove') navigate(href('/api-vault'), true);
            else reloadAll();
          }}
        />
      ) : null}
      {connection.result && !connection.result.ok && connection.result.kind === 'unavailable' ? <OffNotice /> : null}
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={() => `${change.last?.label}: done.`}
        />
      ) : null}
      {pending ? (
        <PendingChange pending={pending} busy={busy} onConfirm={confirm} onCancel={() => setPending(null)} />
      ) : null}

      <Panel
        title="Operations"
        id="operations"
        actions={
          operations.result?.ok ? (
            <button type="button" class="primary" disabled={busy} onClick={() => open({ kind: 'operation', id })}>
              New endpoint
            </button>
          ) : null
        }
      >
        <p class="meta">
          A new or changed operation is quarantined until a person approves its definition, from a client other than the
          one that wrote it. Agents cannot approve. In Automatic mode an API that an agent adds as a new collection runs
          at once, writes included, and keeps running when you enter its first credential.
        </p>
        <Resource state={operations} now={now} label="operations">
          {(data) => {
            const view = readOperations(data, tools.result?.ok ? tools.result.data : null);
            return (
              <>
                <DataTable
                  caption={`${view.items.length} of ${view.total ?? view.items.length} operations`}
                  rows={view.items}
                  rowKey={(row) => row.name}
                  empty="No operations yet."
                  columns={[
                    { header: 'Operation', render: (row) => <code>{row.name}</code> },
                    {
                      header: 'Request',
                      render: (row) => (
                        <code>
                          {row.method} {row.path}
                        </code>
                      ),
                    },
                    { header: 'Risk', render: (row) => row.risk },
                    { header: 'State', render: (row) => <Status tone={stateTone(row.state)}>{row.state}</Status> },
                    {
                      header: 'Actions',
                      render: (row) => {
                        const original = definition(data, 'name', row.name);
                        if (!original) return null;
                        return (
                          <span class="actions">
                            {original.protocol ? (
                              <span class="meta">GraphQL</span>
                            ) : (
                              <button
                                type="button"
                                disabled={busy}
                                aria-label={`Edit endpoint ${row.name}`}
                                onClick={() => open({ kind: 'operation', id, original })}
                              >
                                Edit
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              aria-label={`Delete endpoint ${row.name}`}
                              onClick={() => open({ kind: 'operation', id, original, remove: true })}
                            >
                              Delete
                            </button>
                          </span>
                        );
                      },
                    },
                    {
                      header: 'Review',
                      render: (row) =>
                        row.fingerprint ? (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Approve ${row.name}`}
                            onClick={() =>
                              run(`Approve ${row.name}`, () =>
                                client.patch(
                                  'PATCH /connections/{id}/tools/{name}',
                                  { id, name: row.name },
                                  { approve: true, fingerprint: row.fingerprint },
                                ),
                              )
                            }
                          >
                            Approve
                          </button>
                        ) : (
                          <span class="meta">{row.state === 'active' ? 'approved' : '—'}</span>
                        ),
                    },
                  ]}
                />
                {offset > 0 || view.nextOffset !== null ? (
                  <nav class="filters" aria-label="Endpoint pages">
                    {offset > 0 ? (
                      <button
                        type="button"
                        disabled={operations.loading}
                        onClick={() => setOffset(Math.max(0, offset - 100))}
                      >
                        Previous page
                      </button>
                    ) : null}
                    {view.nextOffset !== null ? (
                      <button
                        type="button"
                        disabled={operations.loading}
                        onClick={() => setOffset(view.nextOffset ?? 0)}
                      >
                        Next page
                      </button>
                    ) : null}
                  </nav>
                ) : null}
                {view.dropped > 0 ? (
                  <p class="meta">{view.dropped} operations could not be read by this console version.</p>
                ) : null}
              </>
            );
          }}
        </Resource>
      </Panel>

      <Panel
        title="Environments"
        id="environments"
        actions={
          environments.result?.ok ? (
            <button type="button" disabled={busy} onClick={() => open({ kind: 'environment', id })}>
              New environment
            </button>
          ) : null
        }
      >
        <p class="meta">Credentials are sealed on the gateway: this page shows only whether one is set.</p>
        <Resource state={environments} now={now} label="environments">
          {(data) => {
            const view = readEnvironments(data);
            return (
              <DataTable
                caption={`${view.items.length} environments`}
                rows={view.items}
                rowKey={(row) => row.id}
                empty="No environments."
                columns={[
                  {
                    header: 'Environment',
                    render: (row) => (
                      <>
                        <code>{row.name}</code> {row.active ? <Status tone="ok">active</Status> : null}
                      </>
                    ),
                  },
                  { header: 'Base URL', render: (row) => <code>{row.baseUrl}</code> },
                  { header: 'Calls', render: (row) => row.invoke },
                  {
                    header: 'Credential',
                    render: (row) => credentialLabel(row),
                  },
                  {
                    header: 'Actions',
                    render: (row) => (
                      <span class="actions">
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Edit environment ${row.name}`}
                          onClick={() => {
                            const original = definition(data, 'id', row.id);
                            if (original) open({ kind: 'environment', id, original });
                          }}
                        >
                          Edit
                        </button>
                        {!row.active ? (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Delete environment ${row.name}`}
                            onClick={() => {
                              const original = definition(data, 'id', row.id);
                              if (original) open({ kind: 'environment', id, original, remove: true });
                            }}
                          >
                            Delete
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Set the credential of ${row.name}`}
                          onClick={() => {
                            setPending(null);
                            setEditing(row);
                          }}
                        >
                          Set credential
                        </button>
                        {ownsCredential(row) && row.hasCredential ? (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Remove the credential of ${row.name}`}
                            onClick={() =>
                              preview(
                                `Remove the credential of ${row.name}`,
                                () =>
                                  client.del(
                                    'DELETE /connections/{id}/environments/{envId}/credential',
                                    { id, envId: row.id },
                                    { dryRun: true },
                                  ),
                                () =>
                                  client.del('DELETE /connections/{id}/environments/{envId}/credential', {
                                    id,
                                    envId: row.id,
                                  }),
                              )
                            }
                          >
                            Remove credential
                          </button>
                        ) : null}
                      </span>
                    ),
                  },
                ]}
              />
            );
          }}
        </Resource>
        {editing ? (
          <CredentialForm
            environment={editing}
            busy={busy}
            onCancel={() => setEditing(null)}
            onSubmit={(body) => {
              const target = editing;
              setEditing(null);
              run(`Set the credential of ${target.name}`, () =>
                client.put(
                  'PUT /connections/{id}/environments/{envId}/credential',
                  { id, envId: target.id },
                  { ...body, baseUrl: target.baseUrl },
                ),
              );
            }}
          />
        ) : null}
      </Panel>

      <Panel title="Versions" id="versions">
        <p class="meta">
          Every definition change records a version. A rollback restores that version's operations (credentials,
          variables and policy stay), quarantines what it restores and records a new version; it is always previewed
          first.
        </p>
        <Resource state={versions} now={now} label="versions">
          {(data) => {
            const view = readVersions(data);
            const head = view.items[0]?.version;
            return (
              <DataTable
                caption={`${view.items.length} of ${view.total ?? view.items.length} versions, newest first`}
                rows={view.items}
                rowKey={(row) => String(row.version)}
                empty="No versions recorded."
                columns={[
                  { header: 'Version', numeric: true, render: (row) => `v${row.version}` },
                  { header: 'Change', render: (row) => <code>{row.reason}</code> },
                  { header: 'Operations', numeric: true, render: (row) => String(row.operations ?? '') },
                  { header: 'Recorded', render: (row) => <Time value={row.createdAt} now={now} /> },
                  {
                    header: 'Actions',
                    render: (row) => (
                      <span class="actions">
                        {row.version > 1 ? (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Diff version ${row.version}`}
                            onClick={() => showDiff(row.version)}
                          >
                            Diff
                          </button>
                        ) : null}
                        {head !== undefined && row.version !== head ? (
                          <button
                            type="button"
                            disabled={busy}
                            aria-label={`Preview a rollback to version ${row.version}`}
                            onClick={() =>
                              preview(
                                `Roll back to v${row.version}`,
                                () =>
                                  client.post(
                                    'POST /connections/{id}/versions/{version}/rollback',
                                    { id, version: String(row.version) },
                                    { expectedVersion: head },
                                    { dryRun: true },
                                  ),
                                () =>
                                  client.post(
                                    'POST /connections/{id}/versions/{version}/rollback',
                                    { id, version: String(row.version) },
                                    { expectedVersion: head },
                                  ),
                              )
                            }
                          >
                            Roll back…
                          </button>
                        ) : null}
                      </span>
                    ),
                  },
                ]}
              />
            );
          }}
        </Resource>
        {diff ? (
          <section aria-label={`Changes in version ${diff.version}`}>
            <h3>Changes in v{diff.version}</h3>
            {diff.view ? <DiffSummary diff={diff.view} /> : <p class="meta">This diff could not be read.</p>}
          </section>
        ) : null}
      </Panel>

      <Panel title="Recent calls" id="history">
        <Resource state={history} now={now} label="call history">
          {(data) => {
            const view = readHistory(data);
            return (
              <DataTable
                caption={`${view.items.length} most recent calls`}
                rows={view.items}
                rowKey={(row) => row.id}
                empty="No calls recorded."
                columns={[
                  { header: 'When', render: (row) => <Time value={row.at} now={now} /> },
                  { header: 'Operation', render: (row) => <code>{row.operation}</code> },
                  { header: 'Environment', render: (row) => row.environment ?? <span class="meta">active</span> },
                  {
                    header: 'Outcome',
                    render: (row) => <Status tone={outcomeTone(row.outcome)}>{row.outcome}</Status>,
                  },
                  { header: 'Status', numeric: true, render: (row) => String(row.status ?? '') },
                  { header: 'Duration', numeric: true, render: (row) => formatDuration(row.durationMs) },
                ]}
              />
            );
          }}
        </Resource>
      </Panel>
    </>
  );
}
