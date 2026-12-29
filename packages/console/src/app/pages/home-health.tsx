import type {
  AuditPageView,
  ConnectionView,
  ObservabilityHealthView,
  ObservabilityOverviewView,
} from '@agentkit-mcp/core/console-api';
import type { ConsoleClient } from '../api.js';
import { DataTable, KeyValues, Locked, Panel, Resource, Status, Time } from '../components.js';
import { connectionTone, holds } from '../format.js';
import { href, segment } from '../router.js';
import { useShellData } from '../shell/data.js';
import { type ResourceState, useConsole } from '../state.js';
import { AuditTable } from './overview.js';

const MANAGE = 'mcp:manage';
const READ = 'observability:read';

type Healthz = Extract<Awaited<ReturnType<ConsoleClient['healthz']>>, { ok: true }>['data'];

/** What the Home page reads of the gateway; it reloads them with everything else. */
export interface HealthReads {
  healthz: ResourceState<Healthz>;
  health: ResourceState<ObservabilityHealthView>;
  overview: ResourceState<ObservabilityOverviewView>;
  audit: ResourceState<AuditPageView>;
}

/** The gateway's own state, below what concerns the person: closed until a connection needs a look. */
export function HomeHealth({ now, reads }: { now: number; reads: HealthReads }) {
  const { session, capabilities } = useConsole();
  const { connections, troubled } = useShellData();
  const { healthz, health, overview, audit } = reads;
  const manage = holds(session.scopes, MANAGE);
  const read = holds(session.scopes, READ);
  const observabilityOn = capabilities?.auth.scopesSupported.includes(READ);
  return (
    <details class="home-details" open={troubled.length > 0}>
      <summary>Gateway health and recent activity</summary>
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
                    {
                      header: 'Last error',
                      render: (item) => item.lastErrorCode ?? <span class="meta">none</span>,
                    },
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
      <Panel title="Recent audit" id="recent-audit" actions={<a href={href('/observability/audit')}>Open Audit</a>}>
        {!read ? (
          <Locked scope={READ} what="Recent activity" />
        ) : (
          <Resource state={audit} now={now} label="recent audit records">
            {(data) => <AuditTable rows={data.items} now={now} caption="The 10 most recent audit records" />}
          </Resource>
        )}
      </Panel>
    </details>
  );
}
