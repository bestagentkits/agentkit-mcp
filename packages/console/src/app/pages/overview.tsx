import type { DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import {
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
import { holds, outcomeTone } from '../format.js';
import { Icon } from '../icons.js';
import { href } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useConsole, useResource } from '../state.js';
import { IncidentList } from './health.js';
import { HomeHealth } from './home-health.js';
import { HomeSessions, StartFromChat } from './home-sessions.js';
import { GettingStarted } from './onboarding.js';
import { RunSummaryPanel } from './run-summary.js';
import { callItems, homeHeadline, runItems, startItems, type WaitingItem } from './waiting-items.js';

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
  const audit = useResource(read ? () => client.get('GET /observability/audit', {}, { limit: 10 }) : null, [read]);
  const incidents = useResource(read ? () => client.get('GET /observability/incidents') : null, [read]);
  const { approvals, swarmApprovals, runs, connections, limits } = shell;

  const sources = [...(shell.manage ? [approvals] : []), ...(shell.swarm ? [swarmApprovals, runs] : [])];
  const loading = sources.some((state) => state.loading);
  const failures = sources.flatMap((state, source) =>
    state.result && !state.result.ok ? [{ source, failure: state.result, retry: state.reload }] : [],
  );
  const busy = loading || healthz.loading || overview.loading || health.loading;
  const [generation, refresh] = useState(0);
  const refreshAll = () => {
    refresh((n) => n + 1);
    for (const state of [healthz, overview, health, audit, incidents, ...sources, connections]) state.reload();
    if (shell.swarm) limits.reload();
  };

  const items = [
    ...runItems(runs.last?.data.runs ?? [], now),
    ...startItems(swarmApprovals.last?.data.approvals ?? [], now),
    ...callItems(approvals.last?.data.items ?? [], connections.last?.data.items ?? [], now),
  ];
  const headline = homeHeadline(shell.waiting, { loading, failed: failures.length > 0 });

  return (
    <div class="home">
      <header class="home-hero">
        <h1>
          {headline === 'Home' ? null : <span class="visually-hidden">Home: </span>}
          {headline}
        </h1>
        <RefreshButton onClick={refreshAll} busy={busy} />
        <p>
          {items.length > 0
            ? 'Your agents wait for your answer before they go on.'
            : !shell.manage && !shell.swarm
              ? 'This session cannot see what waits for a person.'
              : shell.waiting?.count === 0 && failures.length === 0
                ? 'No decision is waiting. Your agents can go on by themselves.'
                : ''}
        </p>
      </header>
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
          <HomeSessions runs={runs} now={now} />
          <StartFromChat />
        </>
      ) : null}

      <div class="home-more">
        <RunSummaryPanel
          generation={generation}
          listed={[...(shell.manage ? ['approval'] : []), ...(shell.swarm ? ['swarm_approval', 'swarm_budget'] : [])]}
        />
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
        <Panel title="Attention inbox" id="incidents" actions={<a href={href('/observability/health')}>Health</a>}>
          {!read ? (
            <Locked scope={READ} what="The attention inbox" />
          ) : (
            <Resource state={incidents} now={now} label="incidents">
              {(data) => <IncidentList data={data} now={now} />}
            </Resource>
          )}
        </Panel>
        <HomeHealth now={now} reads={{ healthz, health, overview, audit }} />
      </div>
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
