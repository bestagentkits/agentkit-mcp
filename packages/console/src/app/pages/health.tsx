import { DataTable, KeyValues, Locked, Panel, RefreshButton, Resource, Status, Time, useNow } from '../components.js';
import { connectionTone, holds, signalTone, type Tone } from '../format.js';
import { readIncidents, readSnapshot, type SignalView } from '../optional-views.js';
import { href, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import {
  AttentionRules,
  type IncidentAction,
  IncidentActionOutcome,
  incidentActions,
  useIncidentActions,
} from './attention.js';

const READ = 'observability:read';

const severityTone = (severity: string): Tone =>
  severity === 'error' ? 'error' : severity === 'warning' ? 'warn' : severity === 'info' ? 'ok' : 'unknown';

/** The Attention Inbox incidents of an inbox answer, with acknowledge and resolve when `onAction` is given. */
export function IncidentList({
  data,
  now,
  onAction,
  busy = false,
}: {
  data: unknown;
  now: number;
  onAction?: (id: string, title: string, action: IncidentAction) => void;
  busy?: boolean;
}) {
  const { items, dropped, truncated } = readIncidents(data);
  return (
    <>
      <DataTable
        stack
        caption="Incidents, most recently seen first"
        rows={items}
        rowKey={(item) => item.id}
        empty="No open incident."
        columns={[
          { header: 'Severity', render: (item) => <Status tone={severityTone(item.severity)}>{item.severity}</Status> },
          {
            header: 'Incident',
            render: (item) => (
              <>
                <strong>{item.title}</strong>
                {item.summary ? <div class="meta">{item.summary}</div> : null}
                {item.nextStep ? <div>Next: {item.nextStep}</div> : null}
              </>
            ),
          },
          { header: 'Resource', render: (item) => item.resource ?? <span class="meta">unknown</span> },
          { header: 'Status', render: (item) => item.status },
          { header: 'Last seen', render: (item) => <Time value={item.lastSeenAt} now={now} /> },
          ...(onAction
            ? [
                {
                  header: 'Actions',
                  render: (item: (typeof items)[number]) => (
                    <span class="actions">
                      {incidentActions(item.status).map((action) => (
                        <button
                          key={action}
                          type="button"
                          disabled={busy}
                          onClick={() => onAction(item.id, item.title, action)}
                          aria-label={`${action === 'acknowledge' ? 'Acknowledge' : 'Resolve'} ${item.title}`}
                        >
                          {action === 'acknowledge' ? 'Acknowledge' : 'Resolve'}
                        </button>
                      ))}
                    </span>
                  ),
                },
              ]
            : []),
        ]}
      />
      {dropped > 0 ? <p class="meta">{dropped} incidents could not be read by this console version.</p> : null}
      {truncated ? <p class="meta">More conditions hold than the inbox keeps.</p> : null}
    </>
  );
}

function SignalTable({ caption, rows, now }: { caption: string; rows: readonly SignalView[]; now: number }) {
  return (
    <DataTable
      stack
      caption={caption}
      rows={rows}
      rowKey={(row) => row.name}
      empty="No signal reported."
      columns={[
        { header: 'Signal', render: (row) => <code>{row.name}</code> },
        { header: 'Status', render: (row) => <Status tone={signalTone(row.status)}>{row.status}</Status> },
        { header: 'Count', numeric: true, render: (row) => (row.count === null ? '' : String(row.count)) },
        { header: 'Observed', render: (row) => <Time value={row.observedAt} now={now} /> },
        { header: 'Reason', render: (row) => row.reason ?? <span class="meta">none given</span> },
      ]}
    />
  );
}

export function HealthPage() {
  const { client, session } = useConsole();
  const now = useNow();
  const read = holds(session.scopes, READ);
  const health = useResource(read ? () => client.get('GET /observability/health') : null, [read], 60_000);
  const snapshot = useResource(read ? () => client.get('GET /observability/health/snapshot') : null, [read]);
  const incidents = useResource(read ? () => client.get('GET /observability/incidents') : null, [read]);
  const actions = useIncidentActions(() => {
    incidents.reload();
    snapshot.reload();
  });

  if (!read) {
    return (
      <>
        <h1>Health</h1>
        <Locked scope={READ} what="Health and incidents" />
      </>
    );
  }
  return (
    <>
      <div class="panel-head">
        <h1>Health</h1>
        <RefreshButton
          busy={health.loading}
          onClick={() => {
            health.reload();
            snapshot.reload();
            incidents.reload();
          }}
        />
      </div>
      <div class="flat">
        <Panel title="Health snapshot" id="snapshot">
          <Resource state={snapshot} now={now} label="health snapshot">
            {(data) => {
              const view = readSnapshot(data);
              if (!view) return <p class="meta">The snapshot answer could not be read; its state is unknown.</p>;
              return (
                <>
                  <KeyValues
                    items={[
                      ['Checked', <Time value={view.checkedAt} now={now} />],
                      [
                        'Liveness',
                        <Status tone={signalTone(view.liveness?.status ?? 'unknown')}>
                          {view.liveness?.status ?? 'unknown'}
                        </Status>,
                      ],
                      [
                        'Readiness',
                        <Status tone={signalTone(view.readiness?.status ?? 'unknown')}>
                          {view.readiness?.status ?? 'unknown'}
                        </Status>,
                      ],
                      [
                        'Your functions',
                        <Status tone={signalTone(view.functionalStatus)}>{view.functionalStatus}</Status>,
                      ],
                    ]}
                  />
                  <SignalTable caption="Your gateway functions" rows={view.functional} now={now} />
                  <SignalTable caption="This gateway instance (not specific to you)" rows={view.instance} now={now} />
                </>
              );
            }}
          </Resource>
        </Panel>
        <Panel title="Attention inbox" id="inbox">
          {actions.allowed ? null : (
            <p class="meta">Acknowledging and resolving incidents needs a session with mcp:manage.</p>
          )}
          <IncidentActionOutcome change={actions.change} />
          <Resource state={incidents} now={now} label="incidents">
            {(data) => (
              <IncidentList
                data={data}
                now={now}
                busy={actions.change.busy !== null}
                {...(actions.allowed ? { onAction: actions.run } : {})}
              />
            )}
          </Resource>
        </Panel>
        <AttentionRules />
        <Panel title="Recording and connections" id="recording">
          <Resource state={health} now={now} label="health">
            {(data) => (
              <>
                <KeyValues
                  items={[
                    ['Checked', <Time value={data.checkedAt} now={now} />],
                    ['Server', <Status tone="ok">{data.server.status}</Status>],
                    ['Dropped security records', String(data.recording.droppedSecurityRecords)],
                    ['Dropped diagnostic records', String(data.recording.droppedDiagnosticRecords)],
                    ['Counting since', <Time value={data.recording.since} now={now} />],
                    ['Audit retention', `${data.recording.auditRetentionDays} days`],
                  ]}
                />
                <p class="meta">Recording counts belong to the process that answered, not to the whole deployment.</p>
                <DataTable
                  stack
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
                      header: 'Status',
                      render: (item) => (
                        <Status tone={item.healthy ? 'ok' : connectionTone(item.status, item.enabled)}>
                          {item.enabled ? (item.healthy ? 'healthy' : item.status) : 'disabled'}
                        </Status>
                      ),
                    },
                    { header: 'Refresh failures', numeric: true, render: (item) => String(item.refreshFailures) },
                    { header: 'Last refreshed', render: (item) => <Time value={item.lastRefreshedAt} now={now} /> },
                  ]}
                />
              </>
            )}
          </Resource>
        </Panel>
      </div>
    </>
  );
}
