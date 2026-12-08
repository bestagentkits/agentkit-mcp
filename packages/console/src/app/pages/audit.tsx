import type { AuditPageView, DiagnosticRecord } from '@agentkit-mcp/core/console-api';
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
import { holds, outcomeTone, sinceFor, WINDOW_PRESETS } from '../format.js';
import { href, navigate, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { AuditTable } from './overview.js';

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
  const filters = readAuditFilters(query);
  const recordId = query.get('record');
  const filterKey = JSON.stringify(filters);
  const [draft, setDraft] = useState(filters);
  const [older, setOlder] = useState<AuditPageView[]>([]);
  const [olderFailure, setOlderFailure] = useState<Failure | undefined>();
  const [loadingOlder, setLoadingOlder] = useState(false);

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

  if (!read) {
    return (
      <>
        <h1>Audit Explorer</h1>
        <Locked scope={READ} what="The Audit Explorer" />
      </>
    );
  }

  const pages = first.result?.ok ? [first.result.data, ...older] : [];
  const lastPage = pages[pages.length - 1];
  const rows: DiagnosticRecord[] = pages.flatMap((page) => page.items);

  const apply = (event: Event) => {
    event.preventDefault();
    navigate(
      href('/observability/audit', {
        hours: String(draft.hours),
        outcome: draft.outcome,
        severity: draft.severity,
        action: draft.action.trim(),
        connectionId: draft.connectionId.trim(),
        errorCode: draft.errorCode.trim(),
      }),
      true,
    );
  };
  const set = (key: keyof AuditFilters) => (event: InputEvent) => {
    const value = event.currentTarget.value;
    setDraft({ ...draft, [key]: key === 'hours' ? Number(value) : value });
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

  return (
    <>
      <div class="panel-head">
        <h1>Audit Explorer</h1>
        <RefreshButton busy={first.loading} onClick={first.reload} />
      </div>
      <p>
        <a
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
          Export or share these records
        </a>
      </p>
      <form class="filters" onSubmit={apply} aria-label="Audit filters">
        <label class="field">
          Window
          <select value={String(draft.hours)} onChange={set('hours')}>
            {WINDOW_PRESETS.map((preset) => (
              <option key={preset.hours} value={String(preset.hours)}>
                {preset.label}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          Outcome
          <select value={draft.outcome} onChange={set('outcome')}>
            <option value="">Any</option>
            {OUTCOMES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          Severity
          <select value={draft.severity} onChange={set('severity')}>
            <option value="">Any</option>
            {SEVERITIES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
        <label class="field">
          Action
          <input value={draft.action} onInput={set('action')} placeholder="gateway.tool.*" maxLength={100} />
        </label>
        <label class="field">
          Connection id
          <input value={draft.connectionId} onInput={set('connectionId')} maxLength={128} />
        </label>
        <label class="field">
          Error code
          <input value={draft.errorCode} onInput={set('errorCode')} maxLength={64} />
        </label>
        <button type="submit" class="primary">
          Search
        </button>
      </form>

      {recordId ? (
        <Panel
          title="Record"
          id="record"
          actions={
            <a href={href('/observability/audit', { ...Object.fromEntries(query), record: undefined })}>Close</a>
          }
        >
          <Resource state={record} now={now} label="the audit record">
            {(data) => <RecordDetail record={data.record} now={now} />}
          </Resource>
        </Panel>
      ) : null}

      <Panel title="Records" id="records">
        <Resource state={first} now={now} label="audit records" maxAgeMs={60 * 60_000}>
          {(data) => (
            <>
              <p class="meta">
                Window <Time value={data.window.since} now={now} /> to <Time value={data.window.until} now={now} />.
                Audit records are kept {data.retentionDays} days, diagnostic records {data.diagnosticRetentionDays}{' '}
                days.
                {data.partial ? ` Partial answer: ${data.partialReasons.join(', ')}.` : ''}
              </p>
              <AuditTable rows={rows} now={now} caption={`${rows.length} records, newest first`} />
              {olderFailure ? <FailureNotice failure={olderFailure} onRetry={loadOlder} /> : null}
              {lastPage?.nextCursor ? (
                <button type="button" onClick={loadOlder} disabled={loadingOlder} aria-busy={loadingOlder}>
                  {loadingOlder ? 'Loading…' : 'Load older records'}
                </button>
              ) : rows.length > 0 ? (
                <p class="meta">No older records in this window.</p>
              ) : null}
            </>
          )}
        </Resource>
      </Panel>
    </>
  );
}

function RecordDetail({ record, now }: { record: DiagnosticRecord; now: number }) {
  const { correlation, principal } = record;
  return (
    <>
      <KeyValues
        items={[
          ['Action', <code>{record.action}</code>],
          ['Outcome', <Status tone={outcomeTone(record.outcome)}>{record.outcome}</Status>],
          ['Severity', record.severity],
          ['Error code', record.errorCode],
          ['Event time', <Time value={record.eventTime} now={now} />],
          ['Target', record.target ? <code>{record.target}</code> : null],
          ['Principal', principal.kind],
          ['Client', principal.clientId],
          ['Actor chain', principal.actorChain?.join(' → ') ?? null],
          [
            'Trace',
            correlation.traceId ? (
              <a href={href(`/observability/traces/${segment(correlation.traceId)}`)}>{correlation.traceId}</a>
            ) : (
              'not recorded'
            ),
          ],
          ['Invocation', correlation.invocationId ? <code>{correlation.invocationId}</code> : null],
          [
            'Connection',
            correlation.connectionId ? (
              <a href={href(`/connections/${segment(correlation.connectionId)}`)}>{correlation.connectionId}</a>
            ) : null,
          ],
          ['Approval', correlation.approvalId ? <code>{correlation.approvalId}</code> : null],
        ]}
      />
      <h3>Detail</h3>
      <p class="meta">Gateway-written and redacted; never arguments, results or credentials.</p>
      <pre>{JSON.stringify(record.detail, null, 2)}</pre>
    </>
  );
}
