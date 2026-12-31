import type {
  AuditPageView,
  ConnectionView,
  ObservabilityHealthView,
  ObservabilityOverviewView,
} from '@agentkit-mcp/core/console-api';
import type { ConsoleClient } from '../api.js';
import { DataTable, KeyValues, Locked, Panel, Status, Time } from '../components.js';
import { codeLabel, connectionTone, holds, serverStatus } from '../format.js';
import { type Outage, Section } from '../outage.js';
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

/** The gateway's own state, shown with the other gateway details below what concerns the person. */
export function HomeHealth({ now, reads, outage }: { now: number; reads: HealthReads; outage: Outage }) {
  const { session, capabilities } = useConsole();
  const { connections } = useShellData();
  const { healthz, health, overview, audit } = reads;
  const manage = holds(session.scopes, MANAGE);
  const read = holds(session.scopes, READ);
  const observabilityOn = capabilities?.auth.scopesSupported.includes(READ);
  return (
    <>
      <Panel title="Server health" id="connections-health" actions={<a href={href('/connections')}>All servers</a>}>
        {read ? (
          <Section outage={outage} state={health} now={now} label="server health">
            {(data) => (
              <>
                <p class="meta">
                  {data.connections.total} servers: {data.connections.healthy} healthy, {data.connections.unhealthy}{' '}
                  unhealthy, {data.connections.disabled} off. Checked <Time value={data.checkedAt} now={now} />. The
                  gateway never contacts a server for this view; states come from the last test or refresh.
                </p>
                <DataTable
                  caption="Server health"
                  rows={data.connections.items}
                  rowKey={(item) => item.id}
                  empty="No servers yet."
                  columns={[
                    {
                      header: 'Server',
                      render: (item) => <a href={href(`/connections/${segment(item.id)}`)}>{item.name}</a>,
                    },
                    {
                      header: 'Health',
                      render: (item) =>
                        item.enabled && item.healthy ? (
                          <Status tone="ok">Healthy</Status>
                        ) : (
                          <Status tone={connectionTone(item.status, item.enabled)}>{serverStatus(item)}</Status>
                        ),
                    },
                    { header: 'Last success', render: (item) => <Time value={item.lastSuccessAt} now={now} /> },
                    {
                      header: 'Last error',
                      render: (item) =>
                        item.lastErrorCode ? (
                          <span title={item.lastErrorCode}>{codeLabel(item.lastErrorCode)}</span>
                        ) : (
                          <span class="meta">none</span>
                        ),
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
          </Section>
        ) : manage ? (
          <Section outage={outage} state={connections} now={now} label="servers">
            {(data) => (
              <DataTable
                caption="Servers (status from the last test or refresh)"
                rows={data.items}
                rowKey={(item: ConnectionView) => item.id}
                empty="No servers yet."
                columns={[
                  {
                    header: 'Server',
                    render: (item) => <a href={href(`/connections/${segment(item.id)}`)}>{item.name}</a>,
                  },
                  {
                    header: 'Status',
                    render: (item) => (
                      <Status tone={connectionTone(item.status, item.enabled)}>{serverStatus(item)}</Status>
                    ),
                  },
                  { header: 'Last refreshed', render: (item) => <Time value={item.lastRefreshedAt} now={now} /> },
                ]}
              />
            )}
          </Section>
        ) : (
          <Locked scope={`${MANAGE} or ${READ}`} what="Connection health" />
        )}
      </Panel>

      <Panel title="Activity (24 hours)" id="activity">
        {!read ? (
          <Locked scope={READ} what="Request and error summaries" />
        ) : (
          <Section outage={outage} state={overview} now={now} label="activity">
            {(data) => (
              <>
                <KeyValues
                  items={[
                    ['Actions', String(data.outcomes.total)],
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
          </Section>
        )}
      </Panel>

      <div class="grid">
        <Panel title="Gateway" id="gateway">
          <Section outage={outage} state={healthz} now={now} label="gateway status">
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
          </Section>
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
      <Panel
        title="Recent activity"
        id="recent-audit"
        actions={<a href={href('/observability/audit')}>All activity</a>}
      >
        {!read ? (
          <Locked scope={READ} what="Recent activity" />
        ) : (
          <Section outage={outage} state={audit} now={now} label="recent activity">
            {(data) => <AuditTable rows={data.items} now={now} caption="The 10 most recent actions" />}
          </Section>
        )}
      </Panel>
    </>
  );
}
