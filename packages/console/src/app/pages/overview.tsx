import type { ApprovalView, ConnectionView, DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { DataTable, KeyValues, Locked, Panel, RefreshButton, Resource, Status, Time, useNow } from '../components.js';
import { connectionTone, holds, outcomeTone } from '../format.js';
import { href, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { IncidentList } from './health.js';
import { GettingStarted } from './onboarding.js';
import { RunSummaryPanel } from './run-summary.js';

const MANAGE = 'mcp:manage';
const READ = 'observability:read';
/** The overview re-reads itself once a minute while visible. */
const REFRESH_MS = 60_000;

export function OverviewPage() {
  const { client, session, capabilities } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const read = holds(session.scopes, READ);
  const observabilityOn = capabilities?.auth.scopesSupported.includes(READ);

  const healthz = useResource(() => client.healthz(), [], REFRESH_MS);
  const overview = useResource(read ? () => client.get('GET /observability/overview') : null, [read], REFRESH_MS);
  const health = useResource(read ? () => client.get('GET /observability/health') : null, [read], REFRESH_MS);
  const connections = useResource(
    manage && !read ? () => client.get('GET /connections', {}, { limit: 50 }) : null,
    [manage, read],
    REFRESH_MS,
  );
  const approvals = useResource(
    manage ? () => client.get('GET /approvals', {}, { status: 'pending', limit: 10 }) : null,
    [manage],
    REFRESH_MS,
  );
  const audit = useResource(read ? () => client.get('GET /observability/audit', {}, { limit: 10 }) : null, [read]);
  const incidents = useResource(read ? () => client.get('GET /observability/incidents') : null, [read]);

  const busy = healthz.loading || overview.loading || health.loading || approvals.loading;
  const [generation, refresh] = useState(0);
  const refreshAll = () => {
    refresh((n) => n + 1);
    for (const state of [healthz, overview, health, connections, approvals, audit, incidents]) state.reload();
  };

  return (
    <>
      <div class="panel-head">
        <h1>Overview</h1>
        <RefreshButton onClick={refreshAll} busy={busy} />
      </div>
      <RunSummaryPanel generation={generation} />
      <GettingStarted
        generation={generation}
        pending={
          overview.result?.ok
            ? String(overview.result.data.approvals.pending)
            : approvals.result?.ok
              ? String(approvals.result.data.items.length) + (approvals.result.data.nextOffset !== null ? '+' : '')
              : approvals.loading
                ? undefined
                : 'Unavailable'
        }
      />
      <details class="setup-guide">
        <summary>Gateway and capabilities</summary>{' '}
        <div class="grid">
          <Panel title="Gateway" id="gateway">
            <Resource state={healthz} now={now} label="gateway status">
              {(data, checkedAt) => (
                <KeyValues
                  items={[
                    ['Status', <Status tone={data.status === 'ok' ? 'ok' : 'error'}>{data.status}</Status>],
                    ['Version', data.version],
                    ['Environment', data.environment],
                    ['Commit', data.commit ? <code>{data.commit.slice(0, 12)}</code> : null],
                    ['Auth mode', capabilities?.auth.mode],
                    ['Owner pinned', capabilities ? (capabilities.auth.ownerPinned ? 'yes' : 'no') : null],
                    ['Last checked', <Time value={checkedAt} now={now} />],
                  ]}
                />
              )}
            </Resource>
          </Panel>

          <Panel title="Capabilities" id="capabilities">
            {capabilities ? (
              <DataTable
                caption="Modules on this gateway"
                rows={capabilities.modules}
                rowKey={(module) => module.id}
                empty="No modules are known."
                columns={[
                  { header: 'Module', render: (module) => <code>{module.id}</code> },
                  {
                    header: 'State',
                    render: (module) => (
                      <Status tone={module.enabled ? 'ok' : 'unknown'}>{module.enabled ? 'enabled' : 'off'}</Status>
                    ),
                  },
                  { header: 'Detail', render: (module) => module.status },
                ]}
              />
            ) : (
              <p class="meta">The capability document could not be read; module state is unknown.</p>
            )}
            {capabilities ? (
              <p class="meta">
                Observability: {observabilityOn ? 'served' : 'not enabled on this gateway'}. Extensions served:{' '}
                {capabilities.extensions.filter((extension) => extension.enabled).length} of{' '}
                {capabilities.extensions.length}.
              </p>
            ) : null}
          </Panel>
        </div>
      </details>
      <Panel
        title="Connections health"
        id="connections-health"
        actions={<a href={href('/connections')}>All connections</a>}
      >
        {read ? (
          <Resource state={health} now={now} label="connection health">
            {(data) => (
              <>
                <p class="meta">
                  {data.connections.total} connections: {data.connections.healthy} healthy, {data.connections.unhealthy}{' '}
                  unhealthy, {data.connections.disabled} disabled. Checked <Time value={data.checkedAt} now={now} />.
                  The gateway never contacts an upstream for this view; states come from the last test or refresh.
                </p>
                <DataTable
                  caption="Connection health"
                  rows={data.connections.items}
                  rowKey={(item) => item.id}
                  empty="No connections yet."
                  columns={[
                    {
                      header: 'Connection',
                      render: (item) => <a href={href(`/connections/${segment(item.id)}`)}>{item.name}</a>,
                    },
                    {
                      header: 'Health',
                      render: (item) =>
                        !item.enabled ? (
                          <Status tone="unknown">disabled</Status>
                        ) : item.healthy ? (
                          <Status tone="ok">healthy</Status>
                        ) : (
                          <Status tone={connectionTone(item.status, item.enabled)}>{item.status}</Status>
                        ),
                    },
                    { header: 'Last success', render: (item) => <Time value={item.lastSuccessAt} now={now} /> },
                    { header: 'Last error', render: (item) => item.lastErrorCode ?? <span class="meta">none</span> },
                    {
                      header: 'Stale since',
                      render: (item) =>
                        item.staleSince ? (
                          <Time value={item.staleSince} now={now} />
                        ) : (
                          <span class="meta">not stale</span>
                        ),
                    },
                  ]}
                />
              </>
            )}
          </Resource>
        ) : manage ? (
          <Resource state={connections} now={now} label="connections">
            {(data) => (
              <DataTable
                caption="Connections (status from the last test or refresh)"
                rows={data.items}
                rowKey={(item: ConnectionView) => item.id}
                empty="No connections yet."
                columns={[
                  {
                    header: 'Connection',
                    render: (item) => <a href={href(`/connections/${segment(item.id)}`)}>{item.name}</a>,
                  },
                  {
                    header: 'Status',
                    render: (item) => (
                      <Status tone={connectionTone(item.status, item.enabled)}>
                        {item.enabled ? item.status : 'disabled'}
                      </Status>
                    ),
                  },
                  { header: 'Last refreshed', render: (item) => <Time value={item.lastRefreshedAt} now={now} /> },
                ]}
              />
            )}
          </Resource>
        ) : (
          <Locked scope={`${MANAGE} or ${READ}`} what="Connection health" />
        )}
      </Panel>

      <div class="grid">
        <Panel title="Activity (24 hours)" id="activity">
          {!read ? (
            <Locked scope={READ} what="Request and error summaries" />
          ) : (
            <Resource state={overview} now={now} label="activity">
              {(data) => (
                <>
                  <KeyValues
                    items={[
                      ['Audit records', String(data.outcomes.total)],
                      ['Succeeded or allowed', String(data.outcomes.success + data.outcomes.allowed)],
                      ['Held for approval', String(data.outcomes.approval_required)],
                      ['Denied', String(data.outcomes.denied)],
                      ['Failed', String(data.outcomes.error)],
                      ['Failed jobs', String(data.jobs.failed)],
                      ['Pending approvals', String(data.approvals.pending)],
                    ]}
                  />
                  {data.partial ? <p class="meta">Partial answer: {data.partialReasons.join(', ')}.</p> : null}
                </>
              )}
            </Resource>
          )}
        </Panel>

        <Panel
          title="Pending approvals"
          id="approvals"
          actions={manage ? <a href={href('/approvals')}>Review approvals</a> : undefined}
        >
          {!manage ? (
            <Locked scope={MANAGE} what="The approval queue" />
          ) : (
            <Resource state={approvals} now={now} label="pending approvals">
              {(data) => (
                <DataTable
                  caption="Calls waiting for a person's decision"
                  rows={data.items}
                  rowKey={(item: ApprovalView) => item.id}
                  empty="No call is waiting for approval."
                  columns={[
                    { header: 'Tool', render: (item) => <code>{item.toolName}</code> },
                    {
                      header: 'Connection',
                      render: (item) => (
                        <a href={href(`/connections/${segment(item.connectionId)}`)}>{item.connectionId}</a>
                      ),
                    },
                    { header: 'Requested by', render: (item) => <code>{item.requesterClientId}</code> },
                    { header: 'Expires', render: (item) => <Time value={item.expiresAt} now={now} /> },
                  ]}
                />
              )}
            </Resource>
          )}
        </Panel>
      </div>

      <Panel title="Attention inbox" id="incidents" actions={<a href={href('/observability/health')}>Health</a>}>
        {!read ? (
          <Locked scope={READ} what="The attention inbox" />
        ) : (
          <Resource state={incidents} now={now} label="incidents">
            {(data) => <IncidentList data={data} now={now} />}
          </Resource>
        )}
      </Panel>

      <Panel
        title="Recent audit"
        id="recent-audit"
        actions={<a href={href('/observability/audit')}>Open the Audit Explorer</a>}
      >
        {!read ? (
          <Locked scope={READ} what="Recent activity" />
        ) : (
          <Resource state={audit} now={now} label="recent audit records">
            {(data) => <AuditTable rows={data.items} now={now} caption="The 10 most recent audit records" />}
          </Resource>
        )}
      </Panel>
    </>
  );
}

export function AuditTable({
  rows,
  now,
  caption,
}: {
  rows: readonly DiagnosticRecord[];
  now: number;
  caption: string;
}) {
  return (
    <DataTable
      caption={caption}
      rows={rows}
      rowKey={(row) => row.id}
      empty="No audit records in this window."
      columns={[
        { header: 'Time', render: (row) => <Time value={row.eventTime} now={now} /> },
        {
          header: 'Action',
          render: (row) => <a href={href('/observability/audit', { record: row.id })}>{row.action}</a>,
        },
        { header: 'Outcome', render: (row) => <Status tone={outcomeTone(row.outcome)}>{row.outcome}</Status> },
        { header: 'Error', render: (row) => row.errorCode ?? <span class="meta">none</span> },
        {
          header: 'Target',
          render: (row) => (row.target ? <code>{row.target}</code> : <span class="meta">none</span>),
        },
        { header: 'Client', render: (row) => row.principal.clientId ?? <span class="meta">unknown</span> },
      ]}
    />
  );
}
