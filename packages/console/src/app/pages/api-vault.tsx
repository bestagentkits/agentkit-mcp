import '../../styles/api-vault.css';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { type Draft, object, stringValue } from '../api-vault-draft.js';
import {
  type DiffView,
  type DryRunView,
  effectText,
  readDryRun,
  readEnvironments,
  readHistory,
  readVersionDiff,
  readVersions,
} from '../api-vault-views.js';
import {
  ChangeOutcome,
  DataTable,
  FailureNotice,
  Locked,
  Panel,
  RefreshButton,
  Resource,
  Status,
  Time,
  useNow,
} from '../components.js';
import { connectionTone, formatDuration, holds, outcomeTone } from '../format.js';
import { Icon } from '../icons.js';
import { href, navigate, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import {
  CollectionList,
  collectionUrl,
  connectionLabel,
  OperationList,
  type Section,
  sections,
} from './api-vault-browser.js';
import { VaultEditor } from './api-vault-editor.js';
import { type CredentialTarget, VaultEnvironments } from './api-vault-environments.js';
import { PAGE_SIZE, pageOffset } from './connections.js';

const MANAGE = 'mcp:manage';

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
      <code>API_VAULT_ENABLED=true</code>. REST collections are unavailable until then.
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
  const off = probe.result && !probe.result.ok && probe.result.status === 404;
  return (
    <>
      <div class="panel-head">
        <h1>API Vault</h1>
        <RefreshButton
          busy={list.loading || probe.loading}
          onClick={() => {
            list.reload();
            probe.reload();
          }}
        />
      </div>
      <p class="meta">Manage the endpoints, destinations and credentials your agents can use.</p>
      {probe.result && !probe.result.ok && !off ? (
        <FailureNotice failure={probe.result} onRetry={probe.reload} />
      ) : null}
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
                  <Icon name="export" /> Import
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
                <CollectionList items={data.items} total={data.total} now={now} />
                {offset > 0 || data.nextOffset !== null ? (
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
                ) : null}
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
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog class="vault-editor" ref={dialog} onCancel={onCancel} aria-label={`Preview: ${pending.label}`}>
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
    </dialog>
  );
}

/** One REST collection: operations with their review state, environments, versions and call history. */
export function ApiCollectionPage({ id, query }: { id: string; query: URLSearchParams }) {
  const view = query.get('view') ?? '';
  const section: Section = Object.hasOwn(sections, view) ? (view as Section) : 'operations';
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const load = <T,>(fetch: () => Promise<ApiResult<T>>) => (manage ? fetch : null);
  const connection = useResource(
    load(() => client.get('GET /connections/{id}', { id })),
    [manage, id],
  );
  const [offset, setOffset] = useState(0);
  const browsing = section === 'operations';
  const operations = useResource(
    browsing ? load(() => client.get('GET /connections/{id}/operations', { id }, { limit: 100, offset })) : null,
    [manage, id, offset, browsing],
  );
  const tools = useResource(
    browsing ? load(() => client.get('GET /connections/{id}/tools', { id }, { limit: 100, offset })) : null,
    [manage, id, offset, browsing],
  );
  const environments = useResource(
    load(() => client.get('GET /connections/{id}/environments', { id }, { limit: 100 })),
    [manage, id],
  );
  const versions = useResource(
    section === 'versions' ? load(() => client.get('GET /connections/{id}/versions', { id }, { limit: 20 })) : null,
    [manage, id, section === 'versions'],
  );
  const history = useResource(
    section === 'history' ? load(() => client.get('GET /api-history', {}, { connection: id, limit: 20 })) : null,
    [manage, id, section === 'history'],
  );
  const change = useChange<unknown>();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [diff, setDiff] = useState<{ version: number; view: DiffView | null } | null>(null);

  if (!manage) {
    return (
      <>
        <h1>REST collection</h1>
        <Locked scope={MANAGE} what="REST collections" />
      </>
    );
  }

  const active = readEnvironments(environments.result?.ok ? environments.result.data : null).items.find(
    (item) => item.active,
  );
  const reloadAll = () => {
    for (const resource of [connection, operations, tools, environments, versions, history]) resource.reload();
  };
  const busy = change.busy !== null;
  const open = (next: Draft) => {
    setPending(null);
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
    clearSharedCredential = false,
  ) => {
    setPending(null);
    const result = await change.run(`Preview: ${label}`, dry);
    if (!result?.ok) return;
    const plan = readDryRun(result.data);
    if (plan) {
      change.clear();
      if (clearSharedCredential) {
        plan.effects = plan.effects.map((effect) => (effect === 'credential_sealed' ? 'credential_removed' : effect));
      }
      setPending({ label, plan, commit });
    }
  };
  const confirm = async () => {
    if (!pending) return;
    const current = pending;
    setPending(null);
    await run(current.label, current.commit);
  };

  const saveCredential = ({ environment, shared, replace }: CredentialTarget, credential: Record<string, unknown>) => {
    const body = { credential, baseUrl: environment.baseUrl };
    const action = replace ? 'Rotate' : 'Set';
    return run(shared ? `${action} collection credential` : `${action} credential for ${environment.name}`, () =>
      shared
        ? client.patch('PATCH /connections/{id}', { id }, body)
        : client.put('PUT /connections/{id}/environments/{envId}/credential', { id, envId: environment.id }, body),
    );
  };
  const removeCredential = ({ environment, shared }: CredentialTarget) => {
    const send = (dryRun: boolean) => {
      const params = dryRun ? { dryRun: true } : {};
      return shared
        ? client.patch(
            'PATCH /connections/{id}',
            { id },
            { baseUrl: environment.baseUrl, credential: { type: 'none' } },
            params,
          )
        : client.del('DELETE /connections/{id}/environments/{envId}/credential', { id, envId: environment.id }, params);
    };
    return preview(
      shared
        ? 'Remove the collection credential from all inheriting environments'
        : `Remove the credential of ${environment.name}`,
      () => send(true),
      () => send(false),
      shared,
    );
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
              {connectionLabel(data.connection)}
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
      {active ? (
        <div class="vault-destination">
          <Icon name="connections" />
          <a href={collectionUrl(id, 'environments')}>Active environment · {active.name}</a>
          <code>{active.baseUrl}</code>
        </div>
      ) : null}
      <nav class="vault-nav" aria-label="Collection sections">
        {(Object.keys(sections) as Section[]).map((key) => (
          <a key={key} href={collectionUrl(id, key)} aria-current={section === key ? 'page' : undefined}>
            {sections[key]}
          </a>
        ))}
      </nav>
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
      {environments.result &&
      !environments.result.ok &&
      environments.result.status === 404 &&
      environments.result.kind === 'unavailable' ? (
        <OffNotice />
      ) : null}
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(result) => {
            const data = object(result);
            return (
              <>
                {change.last?.label} completed.
                {data?.error ? (
                  <p>Review the connection status. The gateway could not refresh the collection.</p>
                ) : null}
                {Array.isArray(data?.warnings)
                  ? data.warnings.map((message) => <p key={stringValue(message)}>{stringValue(message)}</p>)
                  : null}
              </>
            );
          }}
        />
      ) : null}
      {pending ? (
        <PendingChange pending={pending} busy={busy} onConfirm={confirm} onCancel={() => setPending(null)} />
      ) : null}

      {section === 'operations' ? (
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
            A person must review changes from a different client than the one that edited them. In Automatic mode, new
            collections created by agents can run immediately, including writes.
          </p>
          {tools.result && !tools.result.ok ? <FailureNotice failure={tools.result} onRetry={tools.reload} /> : null}
          <Resource state={operations} now={now} label="operations">
            {(data) => (
              <OperationList
                id={id}
                data={data}
                tools={tools.result?.ok ? tools.result.data : null}
                offset={offset}
                page={setOffset}
                open={open}
                busy={busy || operations.loading || tools.loading || !operations.result?.ok}
                approve={(row) =>
                  run(`Approve ${row.name}`, () =>
                    client.patch(
                      'PATCH /connections/{id}/tools/{name}',
                      { id, name: row.name },
                      { approve: true, fingerprint: row.fingerprint },
                    ),
                  )
                }
              />
            )}
          </Resource>
        </Panel>
      ) : null}

      {section === 'environments' || section === 'credentials' ? (
        <Panel
          title={section === 'environments' ? 'Environments' : 'Credentials & secrets'}
          id={section}
          actions={
            environments.result?.ok && section === 'environments' ? (
              <button type="button" class="primary" disabled={busy} onClick={() => open({ kind: 'environment', id })}>
                New environment
              </button>
            ) : null
          }
        >
          <p class="meta">
            {section === 'credentials'
              ? 'Secrets are write-only. Check the host before adding a key, token or password.'
              : 'Set a destination, variables and call policy for each environment. Switching the active environment changes where agents send requests.'}
          </p>
          <Resource state={environments} now={now} label="environments">
            {(data) => (
              <VaultEnvironments
                key={section}
                id={id}
                data={data}
                authType={connection.result?.ok ? connection.result.data.connection.authType : 'none'}
                secrets={section === 'credentials'}
                open={open}
                busy={
                  busy ||
                  !connection.result?.ok ||
                  !environments.result?.ok ||
                  environments.loading ||
                  connection.loading
                }
                save={saveCredential}
                remove={removeCredential}
              />
            )}
          </Resource>
        </Panel>
      ) : null}

      {section === 'versions' ? (
        <Panel title="Versions" id="versions">
          <p class="meta">
            A rollback restores operations for review and records a new version. Existing credentials, variables and
            policies stay in place. Preview the changes before saving.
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
      ) : null}

      {section === 'history' ? (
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
      ) : null}
    </>
  );
}
