import type { AuditPageView, DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { Failure, Query } from '../api.js';
import {
  FailureNotice,
  type InputEvent,
  KeyValues,
  Locked,
  Panel,
  RefreshButton,
  Resource,
  Status,
  Time,
  useNow,
} from '../components.js';
import { codeLabel, holds, outcomeTone, sentence, sinceFor, WINDOW_PRESETS } from '../format.js';
import { Icon } from '../icons.js';
import { linkTo, useReveal } from '../reveal.js';
import { href, navigate, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { ExplorerHeader } from './activity-header.js';
import { AuditChart, countLabel } from './audit-chart.js';
import { AuditRecords, askedBy, callName, ServerFilter, useServerNames } from './audit-table.js';

const READ = 'observability:read';
const OUTCOMES = ['success', 'allowed', 'approval_required', 'denied', 'error'] as const;
const SEVERITIES = ['info', 'warning', 'error'] as const;
const PAGE_SIZE = 50;

/** Explorer filters as they appear in the URL, so a filtered view is a shareable deep link. */
interface AuditFilters {
  hours: number;
  outcome: string;
  severity: string;
  action: string;
  connectionId: string;
  errorCode: string;
}

export function readAuditFilters(query: URLSearchParams): AuditFilters {
  const hours = Number(query.get('hours'));
  return {
    hours: WINDOW_PRESETS.some((preset) => preset.hours === hours) ? hours : 24,
    outcome: OUTCOMES.find((value) => value === query.get('outcome')) ?? '',
    severity: SEVERITIES.find((value) => value === query.get('severity')) ?? '',
    action: query.get('action') ?? '',
    connectionId: query.get('connectionId') ?? '',
    errorCode: query.get('errorCode') ?? '',
  };
}

/** The API query of the filters; the window is anchored when the search runs. */
export function auditQuery(filters: AuditFilters, now: number): Query {
  return {
    since: sinceFor(filters.hours, now),
    outcome: filters.outcome,
    severity: filters.severity,
    action: filters.action.trim(),
    connectionId: filters.connectionId.trim(),
    errorCode: filters.errorCode.trim(),
    limit: PAGE_SIZE,
  };
}

export function AuditPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const read = holds(session.scopes, READ);
  const names = useServerNames();
  const filters = readAuditFilters(query);
  const recordId = query.get('record');
  const filterKey = JSON.stringify(filters);
  const [draft, setDraft] = useState(filters);
  const [older, setOlder] = useState<AuditPageView[]>([]);
  const [olderFailure, setOlderFailure] = useState<Failure | undefined>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const narrowed = Boolean(
    filters.outcome || filters.severity || filters.action || filters.connectionId || filters.errorCode,
  );
  const [filtersOpen, setFiltersOpen] = useState(narrowed);

  useEffect(() => {
    setDraft(filters);
    setOlder([]);
    setOlderFailure(undefined);
  }, [filterKey]);

  const first = useResource(
    read ? () => client.get('GET /observability/audit', {}, auditQuery(filters, Date.now())) : null,
    [read, filterKey],
  );
  const record = useResource(
    read && recordId ? () => client.get('GET /observability/logs/{id}', { id: recordId }) : null,
    [read, recordId],
  );
  const recordLink = (id: string | undefined) =>
    href('/observability/audit', { ...Object.fromEntries(query), record: id });
  useReveal(
    recordId,
    () => document.getElementById('record-title'),
    (id) => linkTo(recordLink(id)),
  );

  if (!read) {
    return (
      <>
        <h1>Activity</h1>
        <Locked scope={READ} what="Activity" />
      </>
    );
  }

  const pages = first.result?.ok ? [first.result.data, ...older] : [];
  const lastPage = pages[pages.length - 1];
  const rows: DiagnosticRecord[] = pages.flatMap((page) => page.items);
  const errorCodes = [...new Set([...rows.map((row) => row.errorCode), draft.errorCode])].filter(
    (code): code is string => Boolean(code),
  );

  const apply = (event: Event) => {
    event.preventDefault();
    show({ ...draft, hours: filters.hours });
  };
  const set = (key: keyof AuditFilters) => (event: InputEvent) => {
    const value = event.currentTarget.value;
    setDraft({ ...draft, [key]: value });
  };
  const loadOlder = async () => {
    if (!lastPage?.nextCursor) return;
    setLoadingOlder(true);
    // The cursor carries the window and filters; sending them again with a new anchor would change them.
    const answer = await client.get('GET /observability/audit', {}, { cursor: lastPage.nextCursor, limit: PAGE_SIZE });
    setLoadingOlder(false);
    if (answer.ok) {
      setOlder([...older, answer.data]);
      setOlderFailure(undefined);
    } else setOlderFailure(answer);
  };

  const show = (next: AuditFilters) =>
    navigate(
      href('/observability/audit', {
        hours: String(next.hours),
        outcome: next.outcome,
        severity: next.severity,
        action: next.action.trim(),
        connectionId: next.connectionId.trim(),
        errorCode: next.errorCode.trim(),
      }),
      true,
    );

  return (
    <>
      <ExplorerHeader
        title="Activity"
        hours={filters.hours}
        onHours={(hours) => show({ ...filters, hours })}
        filtersId="audit-filters"
        filtersOpen={filtersOpen}
        onToggle={() => setFiltersOpen(!filtersOpen)}
      >
        <a
          class="button"
          href={href('/observability/diagnostics', {
            source: 'audit',
            hours: String(filters.hours),
            outcome: filters.outcome,
            severity: filters.severity,
            action: filters.action,
            connectionId: filters.connectionId,
            errorCode: filters.errorCode,
          })}
        >
          <Icon name="export" />
          Export or share
        </a>
        <RefreshButton busy={first.loading} onClick={first.reload} />
      </ExplorerHeader>
      <form id="audit-filters" class="filters" hidden={!filtersOpen} onSubmit={apply} aria-label="Activity filters">
        <label class="field">
          Outcome
          <select value={draft.outcome} onChange={set('outcome')}>
            <option value="">Any</option>
            {OUTCOMES.map((value) => (
              <option key={value} value={value}>
                {codeLabel(value)}
              </option>
            ))}
          </select>
        </label>
        <ServerFilter names={names} value={draft.connectionId} onInput={set('connectionId')} />
        {errorCodes.length ? (
          <label class="field">
            Error
            <select value={draft.errorCode} onInput={set('errorCode')}>
              <option value="">Any</option>
              {errorCodes.map((code) => (
                <option key={code} value={code}>
                  {codeLabel(code)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <details class="more-filters" open={Boolean(filters.severity || filters.action)}>
          <summary>More filters</summary>
          <div class="filters">
            <label class="field">
              Severity
              <select value={draft.severity} onChange={set('severity')}>
                <option value="">Any</option>
                {SEVERITIES.map((value) => (
                  <option key={value} value={value}>
                    {sentence(value)}
                  </option>
                ))}
              </select>
            </label>
            <label class="field">
              Action code
              <input value={draft.action} onInput={set('action')} placeholder="gateway.tool.*" maxLength={100} />
            </label>
          </div>
        </details>
        <button type="submit" class="primary">
          Search
        </button>
      </form>

      <div class="flat titled-by-page">
        {recordId ? (
          <Panel title="One action" id="record" actions={<a href={recordLink(undefined)}>Close</a>}>
            <Resource state={record} now={now} label="this action">
              {(data) => <RecordDetail record={data.record} names={names} now={now} />}
            </Resource>
          </Panel>
        ) : null}

        <Panel title="What happened" id="records">
          <Resource state={first} now={now} label="activity" maxAgeMs={60 * 60_000}>
            {(data) => {
              const complete = !lastPage?.nextCursor && !data.partial;
              const failed = rows.filter((row) => row.outcome === 'error').length;
              return (
                <>
                  <p class="headline">
                    {complete ? countLabel(rows.length, failed) : `The newest ${rows.length}, ${failed} failed`}
                  </p>
                  <p class="meta">
                    From <Time value={data.window.since} now={now} /> to <Time value={data.window.until} now={now} />.
                    Records are kept {data.retentionDays} days.
                    {data.partial
                      ? ` Not everything could be read: ${data.partialReasons.map(sentence).join(', ')}.`
                      : ''}
                  </p>
                  {complete ? (
                    <AuditChart
                      rows={rows}
                      since={new Date(data.window.since).getTime()}
                      until={new Date(data.window.until).getTime()}
                    />
                  ) : null}
                  <AuditRecords
                    rows={rows}
                    names={names}
                    now={now}
                    caption={`${rows.length} actions, newest first`}
                    open={recordLink}
                  />
                  {olderFailure ? <FailureNotice failure={olderFailure} onRetry={loadOlder} /> : null}
                  {lastPage?.nextCursor ? (
                    <button type="button" onClick={loadOlder} disabled={loadingOlder} aria-busy={loadingOlder}>
                      {loadingOlder ? 'Loading…' : 'Load older'}
                    </button>
                  ) : rows.length > 0 ? (
                    <p class="meta">Nothing older in this time.</p>
                  ) : null}
                </>
              );
            }}
          </Resource>
        </Panel>
      </div>
    </>
  );
}

function RecordDetail({
  record,
  names,
  now,
}: {
  record: DiagnosticRecord;
  names: ReadonlyMap<string, string>;
  now: number;
}) {
  const { correlation, principal } = record;
  const coded = (code: string) => <span title={code}>{codeLabel(code)}</span>;
  const call = callName(record);
  const server = correlation.connectionId;
  const plain: [string, ComponentChildren][] = [
    ['What', call.tool ? <code>{call.text}</code> : call.text],
    [
      'Server',
      server ? <a href={href(`/connections/${segment(server)}`)}>{names.get(server) ?? 'Open the server'}</a> : null,
    ],
    ['Asked by', askedBy(record)],
    ['Result', <Status tone={outcomeTone(record.outcome)}>{coded(record.outcome)}</Status>],
    ['Error', record.errorCode ? coded(record.errorCode) : null],
    ['When', <Time value={record.eventTime} now={now} />],
  ];
  const technical: [string, ComponentChildren][] = [
    ['Record', <code>{record.id}</code>],
    ['Action', <code>{record.action}</code>],
    ['Severity', record.severity ? sentence(record.severity) : null],
    ['Target', record.target ? <code>{record.target}</code> : null],
    ['Principal', principal.kind],
    ['Client', principal.clientId],
    ['Actor chain', principal.actorChain?.join(' → ') ?? null],
    [
      'Trace',
      correlation.traceId ? (
        <a href={href(`/observability/traces/${segment(correlation.traceId)}`)}>{correlation.traceId}</a>
      ) : null,
    ],
    ['Invocation', correlation.invocationId ? <code>{correlation.invocationId}</code> : null],
    ['Approval', correlation.approvalId ? <code>{correlation.approvalId}</code> : null],
  ];
  // A row the record has nothing to say for is left out.
  const said = ([, value]: [string, ComponentChildren]) => value !== null && value !== undefined && value !== '';
  return (
    <>
      <KeyValues items={plain.filter(said)} />
      <details>
        <summary>Technical details</summary>
        <KeyValues items={technical.filter(said)} />
        <p class="meta">Gateway-written and redacted; never arguments, results or credentials.</p>
        <pre>{JSON.stringify(record.detail, null, 2)}</pre>
      </details>
    </>
  );
}
