import type { ConnectionView, ToolDetail } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import type { DatabaseDetails } from '../api.js';
import {
  ChangeOutcome,
  DataTable,
  Locked,
  Panel,
  RefreshButton,
  Resource,
  Status,
  Time,
  useNow,
} from '../components.js';
import {
  ADVANCED,
  type Advanced,
  databaseLink,
  databaseSection,
  databaseSelection,
  engineLabel,
  isAdvanced,
  isManaged,
  type Section,
} from '../databases.js';
import { codeLabel, connectionTone, formatDuration, holds, serverStatus, sinceFor } from '../format.js';
import { Icon } from '../icons.js';
import { DATABASE_ADD_PATH, takePrefill } from '../prefill.js';
import { href, navigate, segment, useTab } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useChange, useConsole, useResource } from '../state.js';
import { AuditRecords } from './audit-table.js';
import { connectionMessage } from './connection-messages.js';
import { CONNECTION_NAME } from './connection-new.js';
import { serverAddress } from './connections.js';
import { DatabaseAccess } from './database-access.js';
import { DatabaseLog } from './database-log.js';
import { SchemaExplorer, TryTool } from './database-queries.js';
import { DatabaseRotate, DatabaseSetup } from './database-setup.js';
import { DatabasePermissions, PublishedTools } from './database-tools.js';

const manage = 'mcp:manage';
const observe = 'observability:read';

export function DatabaseNewPage({ query }: { query: URLSearchParams }) {
  const { session } = useConsole();
  const shell = useShellData();
  // A chat link names the connector and a name; they fill the form, which never submits itself.
  const [given] = useState(() => takePrefill(query, DATABASE_ADD_PATH));
  const engine = given.get('engine');
  const name = (given.get('name') ?? '').slice(0, 32);
  return (
    <>
      <div class="panel-head">
        <p class="crumbs">
          <a href={href('/databases')}>Databases</a>
          <span aria-hidden="true">›</span>
        </p>
        <h1>Connect a database</h1>
      </div>
      {holds(session.scopes, manage) ? (
        <DatabaseSetup
          engine={engine}
          name={CONNECTION_NAME.test(name) ? name : ''}
          linked={given.has('name') || (engine !== null && engine !== 'runner')}
          onCreated={(id) => {
            shell.connections.reload();
            navigate(databaseLink(id, 'tools'), true);
          }}
          onCancel={() => navigate(href('/databases'))}
        />
      ) : (
        <Locked scope={manage} what="Connecting a database" />
      )}
    </>
  );
}

/** One page per database: its tools and Try, its connection, and the rest under Advanced. */
export function DatabasesPage({ query }: { query: URLSearchParams }) {
  const { session, client } = useConsole();
  const now = useNow();
  const [tab] = useTab();
  const section = databaseSection(tab);
  const allowed = holds(session.scopes, manage);
  const list = useResource(
    allowed ? () => client.get('GET /connections', {}, { kind: 'database', limit: 100 }) : null,
    [allowed],
  );
  const requested = query.get('database');
  const rows = (list.last?.data.items ?? []).filter((item) => item.kind === 'database');
  const selected = databaseSelection(rows, requested);
  return (
    <>
      <div class="panel-head">
        <h1>Databases</h1>
        {allowed && (
          <>
            <a href={href('/databases/new', { engine: 'runner' })}>Use a database runner</a>
            <a href={href('/databases/new')} class="button-primary">
              <Icon name="database" />
              Connect a database
            </a>
          </>
        )}
      </div>
      {allowed ? (
        <div class="db-workspace">
          <Resource state={list} label="database connections" now={now}>
            {() =>
              rows.length === 0 ? (
                <div class="empty-hero">
                  <span class="db-mark">
                    <Icon name="database" />
                  </span>
                  <h2>Connect your first database</h2>
                  <p>Paste a connection URL, choose what agents can do, then save.</p>
                  <p class="meta">PostgreSQL · MySQL · MongoDB · SQLite · Supabase · Cloudflare D1</p>
                  <a class="button" href={href('/databases/new')}>
                    Choose a connector
                  </a>
                </div>
              ) : (
                <>
                  {!selected && (
                    <p class="notice notice-warn" role="alert">
                      That database is no longer available. Choose another one.
                    </p>
                  )}
                  <div class="db-picker">
                    {rows.length > 1 || !selected ? (
                      <label class="field">
                        Database
                        <select
                          value={selected?.id ?? ''}
                          onChange={(event) => navigate(databaseLink(event.currentTarget.value))}
                        >
                          {!selected && <option value="">Choose a database</option>}
                          {rows.map((row) => (
                            <option key={row.id} value={row.id}>
                              {row.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <h2>{selected.name}</h2>
                    )}
                    {selected && <ConnectionStatus item={selected} />}
                  </div>
                  {selected && (
                    <DatabaseHome
                      key={selected.id}
                      connection={selected}
                      section={section}
                      toolName={query.get('tool')}
                      reload={list.reload}
                    />
                  )}
                </>
              )
            }
          </Resource>
        </div>
      ) : (
        <Locked scope={manage} what="Databases" />
      )}
    </>
  );
}

function ConnectionStatus({ item }: { item: ConnectionView }) {
  return <Status tone={connectionTone(item.status, item.enabled)}>{serverStatus(item)}</Status>;
}

function ManageConnection({ connection, reload }: { connection: ConnectionView; reload: () => void }) {
  const { client } = useConsole();
  const { id, enabled } = connection;
  const shell = useShellData();
  const now = useNow();
  const change = useChange();
  const [rotating, setRotating] = useState(false);
  const [rotated, setRotated] = useState(false);
  const detail = useResource(() => client.get('GET /databases/{id}', { id }), [id]);
  function updated() {
    shell.connections.reload();
    reload();
    detail.reload();
  }
  const run = async (label: string, send: Parameters<typeof change.run>[1]) => {
    setRotated(false);
    if (await change.run(label, send)) updated();
  };
  const busy = change.busy !== null;
  return (
    <Panel title="Connection" id="database-settings">
      <Resource state={detail} now={now} label="database settings">
        {(data) => (
          <>
            <p>
              {data.managed
                ? `${engineLabel(data.engine)} · Direct connection`
                : `Private runner · ${serverAddress(connection.url)}`}
              {connection.lastRefreshedAt ? (
                <>
                  {' · queries read '}
                  <Time value={connection.lastRefreshedAt} now={now} />
                </>
              ) : null}
            </p>
            {data.managed &&
              data.engine &&
              data.engine !== 'sqlite' &&
              data.revision &&
              (rotating ? (
                <DatabaseRotate
                  id={id}
                  engine={data.engine}
                  revision={data.revision}
                  onSaved={() => {
                    setRotating(false);
                    setRotated(true);
                    change.clear();
                    updated();
                  }}
                  onCancel={() => setRotating(false)}
                />
              ) : (
                <button type="button" disabled={busy} onClick={() => setRotating(true)}>
                  Replace credentials
                </button>
              ))}
          </>
        )}
      </Resource>
      {rotated && (
        <p class="notice" role="status">
          Credentials replaced. Review the queries again before running queries.
        </p>
      )}
      {connection.lastError && (
        <p class="notice notice-warn">Last check failed. Verify access to the source and test the connection again.</p>
      )}
      <div class="db-actions db-toolbar">
        <button
          type="button"
          disabled={busy || !enabled || rotating}
          onClick={() => run('Test connection', () => client.post('POST /connections/{id}/test', { id }))}
        >
          Test connection
        </button>
        <button
          type="button"
          disabled={busy || !enabled || rotating}
          onClick={() => run('Refresh catalog', () => client.post('POST /connections/{id}/refresh', { id }))}
        >
          Refresh catalog
        </button>
        <button
          type="button"
          disabled={busy || rotating}
          onClick={() =>
            run(enabled ? 'Disable' : 'Enable', () =>
              client.patch('PATCH /connections/{id}', { id }, { enabled: !enabled }),
            )
          }
        >
          {enabled ? 'Disable' : 'Enable'}
        </button>
        <a href={href(`/connections/${segment(id)}`)}>
          {isManaged(connection) ? 'Health and disconnect' : 'Health, grant and disconnect'}
        </a>
      </div>
      {change.busy && <p role="status">{change.busy}…</p>}
      {change.last && (
        <ChangeOutcome {...change.last} success={(data) => connectionMessage(change.last?.label ?? '', data)} />
      )}
      <p class="meta">
        Testing checks the connection. Use <a href={databaseLink(id, 'playground')}>Try</a> to check that it reads data.
      </p>
    </Panel>
  );
}

export interface DatabaseContext {
  connection: ConnectionView;
  tools: ToolDetail[];
  details: DatabaseDetails;
  reload: () => void;
}

function DatabaseHome({
  connection,
  section,
  toolName,
  reload,
}: {
  connection: ConnectionView;
  section: Section;
  toolName: string | null;
  reload: () => void;
}) {
  const { client } = useConsole();
  const now = useNow();
  const { id } = connection;
  const detail = useResource(() => client.get('GET /databases/{id}', { id }), [id]);
  const catalog = useResource(() => client.get('GET /connections/{id}/tools', { id }, { limit: 100 }), [id]);
  function refresh() {
    detail.reload();
    catalog.reload();
    reload();
  }
  const details = detail.last?.data;
  const tools = catalog.last?.data.items;
  const context = details && tools ? { connection, details, tools, reload: refresh } : null;
  return (
    <>
      <Resource state={detail} label="database settings" now={now}>
        {(details) => (
          <Resource state={catalog} label="database queries" now={now}>
            {({ items, nextOffset }) => {
              const ctx = { connection, details, tools: items, reload: refresh };
              return (
                <>
                  {nextOffset !== null && (
                    <p class="notice notice-warn">
                      Showing the first {items.length} queries.{' '}
                      <a href={href(`/connections/${segment(id)}`)}>View the complete catalog</a>
                    </p>
                  )}
                  {section === 'playground' && <TryTool {...ctx} toolName={toolName} />}
                  {details.managed && <DatabaseAccess {...ctx} />}
                  <PublishedTools {...ctx} toolName={section === 'playground' ? null : toolName} />
                </>
              );
            }}
          </Resource>
        )}
      </Resource>
      <ManageConnection connection={connection} reload={refresh} />
      <AdvancedViews connection={connection} context={context} section={section} />
    </>
  );
}

/** Schema, permissions and activity, closed until asked for; each reads only once it is shown. */
function AdvancedViews({
  connection,
  context,
  section,
}: {
  connection: ConnectionView;
  context: DatabaseContext | null;
  section: Section;
}) {
  const linked: Advanced | null = isAdvanced(section) ? section : null;
  const [open, setOpen] = useState(linked !== null);
  useEffect(() => {
    if (!linked) return;
    setOpen(true);
    document.getElementById('db-advanced')?.scrollIntoView({ block: 'nearest' });
  }, [linked]);
  const view = linked ?? 'schema';
  return (
    <details class="db-advanced" id="db-advanced" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Advanced: schema, permissions, activity and saved queries</summary>
      {open && (
        <>
          <nav class="db-tabs" aria-label="Advanced database views">
            {(Object.keys(ADVANCED) as Advanced[]).map((key) => (
              <a key={key} href={databaseLink(connection.id, key)} aria-current={key === view ? 'page' : undefined}>
                {ADVANCED[key]}
              </a>
            ))}
          </nav>
          {view === 'activity' ? (
            <DatabaseActivity connection={connection} />
          ) : !context ? (
            <p class="meta">The database settings are not loaded yet.</p>
          ) : view === 'permissions' ? (
            <DatabasePermissions {...context} />
          ) : (
            <SchemaExplorer {...context} />
          )}
        </>
      )}
    </details>
  );
}

function DatabaseActivity({ connection }: { connection: ConnectionView }) {
  const { client, session } = useConsole();
  const read = holds(session.scopes, observe);
  const now = useNow();
  const { id, name } = connection;
  const params = () => ({ connectionId: id, since: sinceFor(24, Date.now()), limit: 10 });
  const audit = useResource(read ? () => client.get('GET /observability/audit', {}, params()) : null, [read, id]);
  const traces = useResource(read ? () => client.get('GET /observability/traces', {}, params()) : null, [read, id]);
  if (!read)
    return (
      <>
        <DatabaseLog connectionId={id} />
        <Locked scope={observe} what="Database activity and traces" />
      </>
    );
  return (
    <>
      <DatabaseLog connectionId={id} />
      <div class="panel-head">
        <h2>Activity and traces</h2>
        <span class="meta">Last 24 hours</span>
        <RefreshButton
          busy={audit.loading || traces.loading}
          onClick={() => {
            audit.reload();
            traces.reload();
          }}
        />
      </div>
      <Panel
        title="Recent activity"
        actions={<a href={href('/observability/audit', { connectionId: id })}>All audit records</a>}
      >
        <Resource state={audit} label="database activity" now={now}>
          {(data) => (
            <AuditRecords
              rows={data.items}
              names={new Map([[id, name]])}
              now={now}
              caption="Latest database events"
              open={(record) => href('/observability/audit', { connectionId: id, record })}
            />
          )}
        </Resource>
      </Panel>
      <Panel title="Traces" actions={<a href={href('/observability/traces', { connectionId: id })}>Trace Explorer</a>}>
        <p class="meta">Only sampled requests appear here. Audit records remain available when a trace is missing.</p>
        <Resource state={traces} label="database traces" now={now}>
          {(data) => (
            <DataTable
              stack
              rows={data.items}
              caption="Latest database requests"
              rowKey={(row) => row.traceId + row.spanId}
              empty="No traces recorded in this window."
              columns={[
                {
                  header: 'Request',
                  render: (row) => <a href={href(`/observability/traces/${segment(row.traceId)}`)}>{row.name}</a>,
                },
                { header: 'Started', render: (row) => <Time value={row.startTime} now={now} /> },
                { header: 'Duration', render: (row) => formatDuration(row.durationMs) },
                { header: 'Outcome', render: (row) => codeLabel(row.outcome ?? row.status) },
              ]}
            />
          )}
        </Resource>
      </Panel>
    </>
  );
}
