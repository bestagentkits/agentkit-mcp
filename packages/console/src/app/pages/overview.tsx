import type { DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import { DataTable, FailureNotice, Locked, Panel, Status, Time, useNow } from '../components.js';
import { codeLabel, holds, outcomeTone } from '../format.js';
import { Icon } from '../icons.js';
import { outageOf, Section } from '../outage.js';
import { href } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useConsole, useResource } from '../state.js';
import { actionLabel } from './audit-table.js';
import { IncidentList } from './health.js';
import { HomeHealth } from './home-health.js';
import { HomeSessions, StartFromChat } from './home-sessions.js';
import { SetupChecklist, useOnboarding } from './onboarding.js';
import { RunSummaryPanel } from './run-summary.js';
import {
  callItems,
  homeHeadline,
  homeLead,
  runItems,
  signInItems,
  skillItems,
  startItems,
  type WaitingItem,
} from './waiting-items.js';
import { WorkspaceSummary } from './workspace-summary.js';

const MANAGE = 'mcp:manage';
const READ = 'observability:read';
/** The overview re-reads itself once a minute while visible. */
const REFRESH_MS = 60_000;
/** Waiting items Home lists; Needs you has all of them. */
const LISTED = 5;

function Waiting({ items }: { items: readonly WaitingItem[] }) {
  return (
    <ul class="rows home-waiting">
      {items.slice(0, LISTED).map((item, index) => (
        <li key={item.key}>
          <span class="row-icon warn" aria-hidden="true">
            <Icon name={item.icon} />
          </span>
          <div class="row-main">
            <p class="row-title">{item.title}</p>
            <p class="row-sub">{item.sub}</p>
          </div>
          <a
            class={index === 0 ? 'button-primary' : 'button'}
            href={item.href}
            aria-label={`${item.action}: ${item.title}`}
          >
            {item.action}
          </a>
        </li>
      ))}
    </ul>
  );
}

export function OverviewPage() {
  const { client, session } = useConsole();
  const shell = useShellData();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const read = holds(session.scopes, READ);

  const healthz = useResource(() => client.healthz(), [], REFRESH_MS);
  const overview = useResource(read ? () => client.get('GET /observability/overview') : null, [read], REFRESH_MS);
  const health = useResource(read ? () => client.get('GET /observability/health') : null, [read], REFRESH_MS);
  const audit = useResource(
    read ? () => client.get('GET /observability/audit', {}, { limit: 10 }) : null,
    [read],
    REFRESH_MS,
  );
  const incidents = useResource(read ? () => client.get('GET /observability/incidents') : null, [read], REFRESH_MS);
  const { approvals, swarmApprovals, runs, connections, savedSkills } = shell;

  // Coming back to the tab reads the summaries of this page again; the shell re-reads what waits.
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState === 'visible') setGeneration((n) => n + 1);
    };
    document.addEventListener('visibilitychange', wake);
    return () => document.removeEventListener('visibilitychange', wake);
  }, []);
  const onboarding = useOnboarding(generation);

  const sources = [
    ...(shell.manage ? [approvals, connections, savedSkills] : []),
    ...(shell.swarm ? [swarmApprovals, runs] : []),
  ];
  // What waits has no section of its own here, so a source that fails alone still gets a notice.
  const outage = outageOf([...sources, healthz, overview, health, audit, incidents], () => setGeneration((n) => n + 1));
  const failures = sources.flatMap((state, source) =>
    state.result && !state.result.ok && !outage.covers(state)
      ? [{ source, failure: state.result, retry: state.reload }]
      : [],
  );

  const items = [
    ...runItems(runs.last?.data.runs ?? [], now),
    ...signInItems(connections.last?.data.items ?? []),
    ...startItems(swarmApprovals.last?.data.approvals ?? [], now),
    ...callItems(approvals.last?.data.items ?? [], connections.last?.data.items ?? [], now),
    ...skillItems(savedSkills.last?.data.items ?? []),
  ];
  const headline = homeHeadline(shell.waiting, { loading: shell.checking, failed: shell.unchecked });
  const pending = overview.result?.ok
    ? String(overview.result.data.approvals.pending)
    : approvals.result?.ok
      ? String(approvals.result.data.items.length) + (approvals.result.data.nextOffset !== null ? '+' : '')
      : approvals.loading
        ? undefined
        : 'Unavailable';

  return (
    <div class="home">
      <header class="home-hero">
        <h1>
          {headline === 'Home' ? null : <span class="visually-hidden">Home: </span>}
          {headline}
        </h1>
        <p>
          {homeLead({
            items: items.length,
            savedOnly: items.every((item) => item.kind === 'skill'),
            reads: shell.manage || shell.swarm,
            settled: !shell.checking && !shell.unchecked && shell.waiting?.count === 0 && !shell.waiting.more,
            agents: shell.agents,
          })}
        </p>
      </header>
      {outage.notices}
      {failures.map(({ source, failure, retry }) => (
        <FailureNotice key={source} failure={failure} onRetry={retry} />
      ))}
      {!manage ? <Locked scope={MANAGE} what="The approval queue" /> : null}
      {items.length > 0 ? <Waiting items={items} /> : null}
      {items.length > LISTED ? (
        <p>
          <a href={href('/approvals')}>See all in Needs you</a>
        </p>
      ) : null}
      {shell.swarm ? (
        <>
          <HomeSessions runs={outage.quiet(runs)} now={now} />
          <StartFromChat />
        </>
      ) : null}
      {onboarding.incomplete ? <SetupChecklist onboarding={onboarding} /> : null}

      <details class="home-more home-details">
        <summary>
          Gateway details
          {shell.troubled.length > 0
            ? ` · ${shell.troubled.length === 1 ? '1 server needs' : `${shell.troubled.length} servers need`} a look`
            : ''}
        </summary>
        {/* These read on their own; during an outage they would only repeat it. */}
        {outage.active ? null : (
          <RunSummaryPanel
            generation={generation}
            listed={[
              ...(shell.manage ? ['approval', 'sign_in'] : []),
              ...(shell.swarm ? ['swarm_approval', 'swarm_budget'] : []),
            ]}
          />
        )}
        <Panel title="Attention inbox" id="incidents" actions={<a href={href('/observability/health')}>Health</a>}>
          {!read ? (
            <Locked scope={READ} what="The attention inbox" />
          ) : (
            <Section outage={outage} state={incidents} now={now} label="incidents">
              {(data) => <IncidentList data={data} now={now} />}
            </Section>
          )}
        </Panel>
        {outage.active ? null : (
          <WorkspaceSummary
            generation={generation}
            pending={pending}
            verified={onboarding.complete}
            connected={onboarding.connected}
          />
        )}
        {onboarding.incomplete || outage.active ? null : (
          <details class="setup-guide">
            <summary>Server setup checklist</summary>
            <SetupChecklist onboarding={onboarding} />
          </details>
        )}
        <HomeHealth now={now} reads={{ healthz, health, overview, audit }} outage={outage} />
      </details>
    </div>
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
          render: (row) => (
            <a href={href('/observability/audit', { record: row.id })} title={row.action}>
              {actionLabel(row.action)}
            </a>
          ),
        },
        {
          header: 'Outcome',
          render: (row) => <Status tone={outcomeTone(row.outcome)}>{codeLabel(row.outcome)}</Status>,
        },
        {
          header: 'Error',
          render: (row) =>
            row.errorCode ? (
              <span title={row.errorCode}>{codeLabel(row.errorCode)}</span>
            ) : (
              <span class="meta">none</span>
            ),
        },
        {
          header: 'Target',
          render: (row) => (row.target ? <code>{row.target}</code> : <span class="meta">none</span>),
        },
        { header: 'Client', render: (row) => row.principal.clientId ?? <span class="meta">unknown</span> },
      ]}
    />
  );
}
