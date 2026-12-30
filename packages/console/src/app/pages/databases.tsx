import type { ConnectionView, ToolDetail } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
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
  databaseLink,
  databaseSection,
  databaseSelection,
  engineLabel,
  isManaged,
  SECTIONS,
  type Section,
} from '../databases.js';
import { codeLabel, connectionTone, formatDuration, holds, serverStatus, sinceFor } from '../format.js';
import { Icon } from '../icons.js';
import { href, navigate, segment, useTab } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useChange, useConsole, useResource } from '../state.js';
import { AuditRecords } from './audit-table.js';
import { connectionMessage } from './connection-messages.js';
import { serverAddress } from './connections.js';
import { QueryPlayground, SchemaExplorer } from './database-queries.js';
import { DatabaseRotate, DatabaseSetup } from './database-setup.js';
import { DatabasePermissions, PublishedTools } from './database-tools.js';

const manage = 'mcp:manage';
const observe = 'observability:read';

export function DatabaseNewPage() {
  const { session } = useConsole();
  const shell = useShellData();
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
          <a href={href('/databases/new')} class="button-primary">
            <Icon name="database" />
            Connect a database
          </a>
        )}
      </div>
      {allowed ? (
        <>
          <nav class="db-tabs" aria-label="Database sections">
            {(Object.keys(SECTIONS) as Section[]).map((key) => (
              <a key={key} href={databaseLink(selected?.id, key)} aria-current={key === section ? 'page' : undefined}>
                {SECTIONS[key]}
              </a>
            ))}
          </nav>
          <div class="db-workspace">
            <Resource state={list} label="database connections" now={now}>
              {() =>
                rows.length === 0 ? (
                  <div class="empty-hero">
                    <span class="db-mark">
                      <Icon name="database" />
                    </span>
                    <h2>Connect your first database</h2>
                    <p>Choose a source, select the fields agents can read, then approve the tools you want to share.</p>
                    <p class="meta">PostgreSQL · MySQL · MongoDB · SQLite · Supabase · Cloudflare D1</p>
                    <a class="button" href={href('/databases/new')}>
                      Choose a connector
                    </a>
                  </div>
                ) : (
                  <>
                    {!selected && (
                      <p class="notice notice-warn" role="alert">
                        That database is no longer available. Choose another connection.
                      </p>
                    )}
                    {section === 'connections' || !selected ? (
                      <ConnectionList
                        rows={rows}
                        selected={selected}
                        now={now}
                        reload={list.reload}
                        loading={list.loading}
                      />
                    ) : (
                      <>
                        <div class="db-picker">
                          <label class="field">
                            Database
                            <select
                              value={selected.id}
                              onChange={(event) => navigate(databaseLink(event.currentTarget.value, section))}
                            >
                              {rows.map((row) => (
                                <option key={row.id} value={row.id}>
                                  {row.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <ConnectionStatus item={selected} />
                          {!selected.enabled && <a href={databaseLink(selected.id)}>Manage connection</a>}
                        </div>
                        {section === 'activity' ? (
                          <DatabaseActivity key={selected.id} connection={selected} />
                        ) : (
                          <Workspace
                            key={selected.id}
                            connection={selected}
                            section={section}
                            toolName={query.get('tool')}
                            reload={list.reload}
                          />
                        )}
                      </>
                    )}
                  </>
                )
              }
            </Resource>
          </div>
        </>
      ) : (
        <Locked scope={manage} what="Databases" />
      )}
    </>
  );
}

function ConnectionStatus({ item }: { item: ConnectionView }) {
  return <Status tone={connectionTone(item.status, item.enabled)}>{serverStatus(item)}</Status>;
}

function ConnectionList({
  rows,
  selected,
  now,
  loading,
  reload,
}: {
  rows: ConnectionView[];
  selected?: ConnectionView;
  now: number;
  loading: boolean;
  reload: () => void;
}) {
  const [filter, setFilter] = useState('');
  const filtered = rows.filter((item) => item.name.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <>
      <Panel title="Connections" id="db-connections" actions={<RefreshButton busy={loading} onClick={reload} />}>
        {rows.length > 1 && (
          <label class="field db-filter">
            Find a database
            <input type="search" value={filter} onInput={(event) => setFilter(event.currentTarget.value)} />
          </label>
        )}
        <DataTable
          caption="Database connections"
          rows={filtered}
          stack
          rowKey={(item) => item.id}
          empty="No database matches that name."
          columns={[
            {
              header: 'Name',
              render: (item) => (
                <a href={databaseLink(item.id)} aria-current={selected?.id === item.id ? 'true' : undefined}>
                  {item.name}
                </a>
              ),
            },
            {
              header: 'Access',
              render: (item) => (isManaged(item) ? 'Direct' : <span title={serverAddress(item.url)}>Runner</span>),
            },
            { header: 'Status', render: (item) => <ConnectionStatus item={item} /> },
            {
              header: 'Catalog refreshed',
              render: (item) => (item.lastRefreshedAt ? <Time value={item.lastRefreshedAt} now={now} /> : 'Never'),
            },
            {
              header: 'Actions',
              render: (item) => (
                <div class="db-actions">
                  <a href={databaseLink(item.id)} aria-label={`Manage ${item.name}`}>
                    Manage
                  </a>
                  <a href={databaseLink(item.id, 'tools')} aria-label={`Tools for ${item.name}`}>
                    Tools
                  </a>
                  <a href={databaseLink(item.id, 'playground')} aria-label={`Query ${item.name}`}>
                    Query
                  </a>
                </div>
              ),
            },
          ]}
        />
      </Panel>
      {selected && <ManageConnection key={selected.id} connection={selected} reload={reload} />}
    </>
  );
}

function ManageConnection({ connection, reload }: { connection: ConnectionView; reload: () => void }) {
  const { client } = useConsole();
  const { id, enabled, name } = connection;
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
    <Panel title={name} id="database-settings" actions={<ConnectionStatus item={connection} />}>
      <Resource state={detail} now={now} label="database settings">
        {(data) => (
          <>
            <p>
              {data.managed
                ? `${engineLabel(data.engine)} · Direct connection`
                : `Private runner · ${serverAddress(connection.url)}`}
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
          Credentials replaced. Review the tools again before running queries.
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
        Testing checks the connection. Run a reviewed tool in the{' '}
        <a href={databaseLink(id, 'playground')}>Query Playground</a> to verify data access.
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

function Workspace({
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
  return (
    <Resource state={detail} label="database settings" now={now}>
      {(details) => (
        <Resource state={catalog} label="database tools" now={now}>
          {({ items, nextOffset }) => {
            const ctx = { connection, details, tools: items, reload: refresh };
            return (
              <>
                {nextOffset !== null && (
                  <p class="notice notice-warn">
                    Showing the first {items.length} tools.{' '}
                    <a href={href(`/connections/${segment(id)}`)}>View the complete catalog</a>
                  </p>
                )}
                {section === 'schema' ? (
                  <SchemaExplorer {...ctx} />
                ) : section === 'playground' ? (
                  <QueryPlayground {...ctx} toolName={toolName} />
                ) : section === 'permissions' ? (
                  <DatabasePermissions {...ctx} />
                ) : (
                  <PublishedTools {...ctx} toolName={toolName} />
                )}
              </>
            );
          }}
        </Resource>
      )}
    </Resource>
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
  if (!read) return <Locked scope={observe} what="Database activity and traces" />;
  return (
    <>
      <div class="panel-head">
        <h2>Activity &amp; Traces</h2>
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
