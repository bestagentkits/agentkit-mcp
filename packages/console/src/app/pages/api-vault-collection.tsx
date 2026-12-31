import type { ToolBulkResult } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { type Draft, object, stringValue } from '../api-vault-draft.js';
import {
  type DiffView,
  type OperationRow,
  readDryRun,
  readEnvironments,
  readOperations,
  readVersionDiff,
} from '../api-vault-views.js';
import {
  ChangeOutcome,
  FailureNotice,
  Locked,
  OverflowMenu,
  RefreshButton,
  Resource,
  Status,
  useNow,
} from '../components.js';
import { connectionTone, holds } from '../format.js';
import { href, navigate } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { collectionUrl, connectionLabel, PlusIcon, type Section, sections } from './api-vault-browser.js';
import { type Pending, PendingChange } from './api-vault-changes.js';
import { type CredentialTarget, VaultCredentials } from './api-vault-credentials.js';
import { VaultEditor } from './api-vault-editor.js';
import { EnableRequest } from './api-vault-enable.js';
import { VaultEnvironments } from './api-vault-environments.js';
import { VaultHistory, VaultVersions } from './api-vault-history.js';
import { OffNotice } from './api-vault-off.js';
import { OperationList } from './api-vault-operations.js';
import { useSends } from './api-vault-send.js';

const MANAGE = 'mcp:manage';
/** The most endpoints one bulk request switches. */
const BATCH = 25;

/** Every page of a list, as one answer. */
async function everyPage(fetch: (offset: number) => Promise<ApiResult<unknown>>): Promise<ApiResult<unknown>> {
  const items: unknown[] = [];
  for (let offset = 0; ; ) {
    const answer = await fetch(offset);
    if (!answer.ok) return answer;
    const page = answer.data as { items: unknown[]; nextOffset: number | null };
    items.push(...page.items);
    if (page.nextOffset === null) return { ...answer, data: { ...page, items } };
    offset = page.nextOffset;
  }
}

/** Why some endpoints stayed off, in words. */
function refusalSummary(reasons: string[]): string {
  const why = reasons.includes('separation_of_duties')
    ? 'this sign-in changed them and cannot approve its own change; sign in to the console as the owner'
    : reasons.includes('fingerprint_mismatch')
      ? 'they changed while this page was open; try again'
      : `AgentKit could not switch them (${[...new Set(reasons)].join(', ')})`;
  return `${reasons.length} were not switched: ${why}.`;
}

/** One REST collection: operations with their review state, environments, versions and call history. */
export function ApiCollectionPage({ id, query, enable }: { id: string; query: URLSearchParams; enable?: string }) {
  const view = query.get('view') ?? '';
  const section: Section = Object.hasOwn(sections, view) ? (view as Section) : 'operations';
  const { client, session, onSignedOut } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const load = <T,>(fetch: () => Promise<ApiResult<T>>) => (manage ? fetch : null);
  const connection = useResource(
    load(() => client.get('GET /connections/{id}', { id })),
    [manage, id],
  );
  const browsing = section === 'operations';
  // Every page, so search and bulk actions cover the whole collection.
  const operations = useResource(
    browsing
      ? load(() =>
          everyPage((offset) => client.get('GET /connections/{id}/operations', { id }, { limit: 100, offset })),
        )
      : null,
    [manage, id, browsing],
  );
  const tools = useResource(
    browsing
      ? load(() => everyPage((offset) => client.get('GET /connections/{id}/tools', { id }, { limit: 100, offset })))
      : null,
    [manage, id, browsing],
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
  const sender = useSends(
    (name, args, environment) =>
      client.post(
        'POST /connections/{id}/operations/{name}/send',
        { id, name },
        { arguments: args, ...(environment ? { environment } : {}) },
      ),
    onSignedOut,
  );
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
  const [progress, setProgress] = useState<string | null>(null);
  const switchOperations = (rows: OperationRow[], enabled: boolean) => {
    const label = `${enabled ? 'Switch on' : 'Switch off'} ${rows.length === 1 ? rows[0]?.name : `${rows.length} endpoints`}`;
    run(label, async () => {
      let queue = rows.map((row) => ({
        name: row.name,
        ...(enabled && row.fingerprint ? { fingerprint: row.fingerprint } : {}),
      }));
      const refused: string[] = [];
      let done = 0;
      for (;;) {
        const tools = queue.slice(0, BATCH);
        const result = await client.post('POST /connections/{id}/tools/bulk', { id }, { enabled, tools });
        if (!result.ok) {
          // A rate limit applied nothing, so a short one is waited out rather than left half done.
          if (result.kind === 'rate_limited' && (result.retryAfter ?? 60) <= 60) {
            setProgress(`${done} of ${rows.length} switched; waiting for the rate limit.`);
            await new Promise((resume) => setTimeout(resume, (result.retryAfter ?? 60) * 1000));
            continue;
          }
          setProgress(null);
          reloadAll();
          return { ...result, message: `${done} of ${rows.length} switched. ${result.message}` };
        }
        done += result.data ? (result.data as ToolBulkResult).changed.length : 0;
        setProgress(rows.length > BATCH ? `${done} of ${rows.length} switched.` : null);
        refused.push(...(result.data as ToolBulkResult).failed.map((item) => item.error));
        const deferred = new Set(result.data.deferred);
        queue = [...tools.filter((tool) => deferred.has(tool.name)), ...queue.slice(BATCH)];
        if (!queue.length) {
          setProgress(null);
          const warnings = refused.length ? [refusalSummary(refused)] : [];
          return { ...result, data: { ...result.data, warnings } };
        }
      }
    });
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

  const data = connection.result?.ok ? connection.result.data : connection.last?.data;
  const kind = object(data?.connection)?.kind;

  return (
    <>
      <div class="panel-head vault-head">
        <nav class="vault-crumbs" aria-label="Breadcrumb">
          <a href={href('/api-vault')}>API Vault</a>
          <span aria-hidden="true">›</span>
        </nav>
        <h1>{data ? data.connection.name : 'REST collection'}</h1>
        {data ? (
          <a class="vault-active" href={collectionUrl(id, 'environments')} title={active?.baseUrl}>
            <Status tone={connectionTone(data.connection.status, data.connection.enabled)}>
              {connectionLabel(data.connection)}
              {active ? ` · ${active.name} is active` : ''}
            </Status>
          </a>
        ) : null}
        {data && kind === 'rest' ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => open({ kind: 'import', id, name: data.connection.name })}
          >
            Import
          </button>
        ) : null}
        {section === 'operations' && operations.result?.ok ? (
          <button type="button" class="primary" disabled={busy} onClick={() => open({ kind: 'operation', id })}>
            <PlusIcon /> New endpoint
          </button>
        ) : null}
        {section === 'environments' && environments.result?.ok ? (
          <button type="button" class="primary" disabled={busy} onClick={() => open({ kind: 'environment', id })}>
            <PlusIcon /> New environment
          </button>
        ) : null}
        {data ? (
          <OverflowMenu label="More collection actions">
            <RefreshButton busy={connection.loading} onClick={reloadAll} />
            {kind === 'rest' ? (
              <>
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
                  class="vault-danger"
                  disabled={busy}
                  onClick={() => open({ kind: 'remove', id, name: data.connection.name })}
                >
                  Delete collection
                </button>
              </>
            ) : null}
          </OverflowMenu>
        ) : null}
      </div>
      <nav class="pills vault-nav" aria-label="Collection sections">
        {(Object.keys(sections) as Section[]).map((key) => (
          <a key={key} href={collectionUrl(id, key)} aria-current={section === key ? 'page' : undefined}>
            {sections[key]}
          </a>
        ))}
      </nav>
      <Resource state={connection} now={now} label="the collection">
        {() => null}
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
      {environments.result &&
      !environments.result.ok &&
      environments.result.status === 404 &&
      environments.result.kind === 'unavailable' ? (
        <OffNotice />
      ) : null}
      {progress ? (
        <p class="meta" role="status">
          {progress}
        </p>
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
                  <p>Check the connection status. The collection could not be refreshed.</p>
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
        <section id="operations" aria-labelledby="operations-title">
          <h2 id="operations-title" class="visually-hidden">
            Operations
          </h2>
          <p class="vault-intro">
            Agents can call only the endpoints that are switched on. New read endpoints start on; switch on writes
            yourself. One that changes later switches off until you turn it on again.
          </p>
          {tools.result && !tools.result.ok ? <FailureNotice failure={tools.result} onRetry={tools.reload} /> : null}
          {enable && operations.result?.ok && tools.result?.ok ? (
            <EnableRequest
              asked={enable}
              rows={readOperations(operations.result.data, tools.result.data).items}
              busy={busy || tools.loading}
              setEnabled={switchOperations}
            />
          ) : null}
          <Resource state={operations} now={now} label="operations">
            {(data) => (
              <OperationList
                id={id}
                data={data}
                tools={tools.result?.ok ? tools.result.data : null}
                environment={active}
                open={open}
                busy={busy || operations.loading || tools.loading || !operations.result?.ok || !tools.result?.ok}
                setEnabled={switchOperations}
                sender={sender}
              />
            )}
          </Resource>
        </section>
      ) : null}

      {section === 'environments' || section === 'credentials' ? (
        <section id={section} aria-labelledby={`${section}-title`}>
          {section === 'credentials' ? (
            <div class="vault-column vault-lead">
              <h2 id="credentials-title">Credentials &amp; secrets</h2>
              <p class="meta">Secrets are write-only. Check the host before adding a key, token or password.</p>
            </div>
          ) : (
            <>
              <h2 id="environments-title" class="visually-hidden">
                Environments
              </h2>
              <p class="vault-intro">
                Set a destination, variables and call policy for each environment. Switching the active environment
                changes where agents send requests.
              </p>
            </>
          )}
          <Resource state={environments} now={now} label="environments">
            {(data) => {
              const locked =
                busy ||
                !connection.result?.ok ||
                !environments.result?.ok ||
                environments.loading ||
                connection.loading;
              const authType = connection.result?.ok ? connection.result.data.connection.authType : 'none';
              return section === 'credentials' ? (
                <VaultCredentials
                  data={data}
                  authType={authType}
                  busy={locked}
                  save={saveCredential}
                  remove={removeCredential}
                />
              ) : (
                <VaultEnvironments id={id} data={data} authType={authType} busy={locked} open={open} />
              );
            }}
          </Resource>
        </section>
      ) : null}

      {section === 'versions' ? (
        <VaultVersions
          id={id}
          state={versions}
          now={now}
          busy={busy}
          diff={diff}
          showDiff={showDiff}
          preview={preview}
        />
      ) : null}
      {section === 'history' ? <VaultHistory state={history} now={now} /> : null}
    </>
  );
}
