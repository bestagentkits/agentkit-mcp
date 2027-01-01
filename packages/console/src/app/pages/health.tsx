import { useEffect } from 'preact/hooks';
import { DataTable, KeyValues, Locked, Panel, RefreshButton, Status, Time, useNow } from '../components.js';
import {
  codeLabel,
  connectionTone,
  holds,
  plainSentence,
  sentence,
  serverStatus,
  signalTone,
  type Tone,
} from '../format.js';
import { incidentStep, readIncidents, readSnapshot, type SignalView } from '../optional-views.js';
import { outageOf, Section } from '../outage.js';
import { href, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { publishIncidentCount } from './activity-header.js';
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
          {
            header: 'Severity',
            render: (item) => <Status tone={severityTone(item.severity)}>{sentence(item.severity)}</Status>,
          },
          {
            header: 'Incident',
            render: (item) => {
              const step = incidentStep(item);
              return (
                <>
                  <strong>{item.title}</strong>
                  {item.summary ? <div class="meta">{plainSentence(item.summary)}</div> : null}
                  {step ? (
                    <div>
                      <a href={step.href}>{step.text}</a>
                    </div>
                  ) : null}
                  {item.nextStep ? (
                    <details class="operator-step">
                      <summary>For operators</summary>
                      <p class="meta">{item.nextStep}</p>
                    </details>
                  ) : null}
                </>
              );
            },
          },
          {
            header: 'About',
            render: (item) =>
              item.resource ?? (item.resourceType ? sentence(item.resourceType) : <span class="meta">unknown</span>),
          },
          { header: 'Status', render: (item) => sentence(item.status) },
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
        { header: 'Signal', render: (row) => <span title={row.name}>{codeLabel(row.name)}</span> },
        { header: 'Status', render: (row) => <Status tone={signalTone(row.status)}>{row.status}</Status> },
        { header: 'Count', numeric: true, render: (row) => (row.count === null ? '' : String(row.count)) },
        { header: 'Observed', render: (row) => <Time value={row.observedAt} now={now} /> },
        {
          header: 'Reason',
          render: (row) => (row.reason ? plainSentence(row.reason) : <span class="meta">none given</span>),
        },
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
  const rules = useResource(read ? () => client.get('GET /observability/attention/rules') : null, [read]);
  const inbox = incidents.last?.data;
  useEffect(() => {
    if (!inbox) return;
    publishIncidentCount(readIncidents(inbox).items.filter((item) => item.status !== 'resolved').length);
  }, [inbox]);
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
  const outage = outageOf([snapshot, incidents, rules, health]);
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
            rules.reload();
          }}
        />
      </div>
      {outage.notices}
      <div class="flat">
        <Panel title="Attention inbox" id="inbox">
          {actions.allowed ? null : (
            <p class="meta">This sign-in can only look; acknowledging and resolving needs more permission.</p>
          )}
          <IncidentActionOutcome change={actions.change} />
          <Section outage={outage} state={incidents} now={now} label="incidents">
            {(data) => (
              <IncidentList
                data={data}
                now={now}
                busy={actions.change.busy !== null}
                {...(actions.allowed ? { onAction: actions.run } : {})}
              />
            )}
          </Section>
        </Panel>
        <details class="health-advanced">
          <summary>Advanced: alert thresholds and system checks</summary>
          <AttentionRules rules={rules} outage={outage} />
          <Panel title="Recording and servers" id="recording">
            <Section outage={outage} state={health} now={now} label="health">
              {(data) => (
                <>
                  <KeyValues
                    items={[
                      ['Checked', <Time value={data.checkedAt} now={now} />],
                      ['Gateway', <Status tone="ok">{data.server.status}</Status>],
                      ['Dropped security records', String(data.recording.droppedSecurityRecords)],
                      ['Dropped diagnostic records', String(data.recording.droppedDiagnosticRecords)],
                      ['Counting since', <Time value={data.recording.since} now={now} />],
                      ['Audit retention', `${data.recording.auditRetentionDays} days`],
                    ]}
                  />
                  <p class="meta">Recording counts belong to the process that answered, not to the whole deployment.</p>
                  <DataTable
                    stack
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
                        header: 'Status',
                        render: (item) => (
                          <Status tone={item.healthy ? 'ok' : connectionTone(item.status, item.enabled)}>
                            {item.enabled && item.healthy ? 'Healthy' : serverStatus(item)}
                          </Status>
                        ),
                      },
                      { header: 'Refresh failures', numeric: true, render: (item) => String(item.refreshFailures) },
                      { header: 'Last refreshed', render: (item) => <Time value={item.lastRefreshedAt} now={now} /> },
                    ]}
                  />
                </>
              )}
            </Section>
          </Panel>
          <Panel title="Health snapshot" id="snapshot">
            <Section outage={outage} state={snapshot} now={now} label="health snapshot">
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
            </Section>
          </Panel>
        </details>
      </div>
    </>
  );
}
