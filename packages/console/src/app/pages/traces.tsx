import type { TracePageView, TraceSummary } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import type { Failure, Query } from '../api.js';
import {
  DataTable,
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
import { barGeometry, codeLabel, formatDuration, holds, sinceFor, WINDOW_PRESETS } from '../format.js';
import { href, navigate, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { ExplorerHeader } from './activity-header.js';
import { ServerFilter, useServerNames } from './audit-table.js';
import { AuditTable } from './overview.js';

const READ = 'observability:read';
const PAGE_SIZE = 50;

interface TraceFilters {
  hours: number;
  errorOnly: boolean;
  minDurationMs: string;
  connectionId: string;
}

export function readTraceFilters(query: URLSearchParams): TraceFilters {
  const hours = Number(query.get('hours'));
  const min = query.get('minDurationMs') ?? '';
  return {
    hours: WINDOW_PRESETS.some((preset) => preset.hours === hours) ? hours : 24,
    errorOnly: query.get('error') === 'true',
    minDurationMs: /^\d{1,8}$/.test(min) ? min : '',
    connectionId: query.get('connectionId') ?? '',
  };
}

export function traceQuery(filters: TraceFilters, now: number): Query {
  return {
    since: sinceFor(filters.hours, now),
    error: filters.errorOnly ? true : undefined,
    minDurationMs: filters.minDurationMs ? Number(filters.minDurationMs) : undefined,
    connectionId: filters.connectionId.trim(),
    limit: PAGE_SIZE,
  };
}

const statusTone = (trace: TraceSummary) => (trace.error ? 'error' : trace.status === 'ok' ? 'ok' : 'unknown');

/** A request's result in words, with the reported code where an operator hovers. */
const outcomeOf = (trace: TraceSummary) => {
  const code = trace.outcome ?? trace.status;
  return (
    <Status tone={statusTone(trace)}>
      <span title={code}>{codeLabel(code)}</span>
    </Status>
  );
};

export function TracesPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const read = holds(session.scopes, READ);
  const names = useServerNames();
  const filters = readTraceFilters(query);
  const filterKey = JSON.stringify(filters);
  const [draft, setDraft] = useState(filters);
  const [older, setOlder] = useState<TracePageView[]>([]);
  const [olderFailure, setOlderFailure] = useState<Failure | undefined>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(
    Boolean(filters.errorOnly || filters.minDurationMs || filters.connectionId),
  );

  useEffect(() => {
    setDraft(filters);
    setOlder([]);
    setOlderFailure(undefined);
  }, [filterKey]);

  const first = useResource(
    read ? () => client.get('GET /observability/traces', {}, traceQuery(filters, Date.now())) : null,
    [read, filterKey],
  );

  if (!read) {
    return (
      <>
        <h1>Traces</h1>
        <Locked scope={READ} what="The Trace Explorer" />
      </>
    );
  }
  const pages = first.result?.ok ? [first.result.data, ...older] : [];
  const lastPage = pages[pages.length - 1];
  const rows = pages.flatMap((page) => page.items);

  const show = (next: TraceFilters) =>
    navigate(
      href('/observability/traces', {
        hours: String(next.hours),
        error: next.errorOnly ? 'true' : undefined,
        minDurationMs: next.minDurationMs,
        connectionId: next.connectionId.trim(),
      }),
      true,
    );
  const apply = (event: Event) => {
    event.preventDefault();
    show({ ...draft, hours: filters.hours });
  };
  const loadOlder = async () => {
    if (!lastPage?.nextCursor) return;
    setLoadingOlder(true);
    const answer = await client.get('GET /observability/traces', {}, { cursor: lastPage.nextCursor, limit: PAGE_SIZE });
    setLoadingOlder(false);
    if (answer.ok) {
      setOlder([...older, answer.data]);
      setOlderFailure(undefined);
    } else setOlderFailure(answer);
  };

  return (
    <>
      <ExplorerHeader
        title="Traces"
        hours={filters.hours}
        onHours={(hours) => show({ ...filters, hours })}
        filtersId="trace-filters"
        filtersOpen={filtersOpen}
        onToggle={() => setFiltersOpen(!filtersOpen)}
      >
        <RefreshButton busy={first.loading} onClick={first.reload} />
      </ExplorerHeader>
      <form id="trace-filters" class="filters" hidden={!filtersOpen} onSubmit={apply} aria-label="Trace filters">
        <label class="field">
          Slower than (ms)
          <input
            inputMode="numeric"
            pattern="[0-9]*"
            value={draft.minDurationMs}
            onInput={(event: InputEvent) =>
              setDraft({ ...draft, minDurationMs: event.currentTarget.value.replace(/\D/g, '') })
            }
          />
        </label>
        <ServerFilter
          names={names}
          value={draft.connectionId}
          onInput={(event: InputEvent) => setDraft({ ...draft, connectionId: event.currentTarget.value })}
        />
        <label class="field field-check">
          <input
            type="checkbox"
            checked={draft.errorOnly}
            onChange={(event: InputEvent) =>
              setDraft({ ...draft, errorOnly: (event.currentTarget as HTMLInputElement).checked })
            }
          />{' '}
          Failed requests only
        </label>
        <button type="submit" class="primary">
          Search
        </button>
      </form>
      <div class="flat">
        <Panel title="Stored requests" id="traces">
          <Resource state={first} now={now} label="traces" maxAgeMs={60 * 60_000}>
            {(data) => (
              <>
                <p class="meta">
                  Errors are always kept; refusals and slow requests (over {data.sampling.slowThresholdMs} ms) next,
                  then {Math.round(data.sampling.successSampleRatio * 100)}% of the rest, at most{' '}
                  {data.sampling.maxTracesPerOwner} per owner for {data.retentionDays} days. A missing trace was not
                  sampled; it does not mean the request did not happen.
                  {data.partial ? ` Partial answer: ${data.partialReasons.join(', ')}.` : ''}
                </p>
                <DataTable
                  stack
                  caption={`${rows.length} stored requests, newest first`}
                  rows={rows}
                  rowKey={(row) => `${row.traceId}:${row.spanId}`}
                  empty="No stored request in this window."
                  columns={[
                    { header: 'Start', render: (row) => <Time value={row.startTime} now={now} /> },
                    {
                      header: 'Request',
                      render: (row) => <a href={href(`/observability/traces/${segment(row.traceId)}`)}>{row.name}</a>,
                    },
                    { header: 'Outcome', render: outcomeOf },
                    { header: 'Duration', numeric: true, render: (row) => formatDuration(row.durationMs) },
                    { header: 'Kept because', render: (row) => codeLabel(row.kept) },
                    {
                      header: 'Spans',
                      numeric: true,
                      render: (row) => `${row.spanCount}${row.partial ? ' (partial)' : ''}`,
                    },
                  ]}
                />
                {olderFailure ? <FailureNotice failure={olderFailure} onRetry={loadOlder} /> : null}
                {lastPage?.nextCursor ? (
                  <button type="button" onClick={loadOlder} disabled={loadingOlder} aria-busy={loadingOlder}>
                    {loadingOlder ? 'Loading…' : 'Load older requests'}
                  </button>
                ) : null}
              </>
            )}
          </Resource>
        </Panel>
      </div>
    </>
  );
}

export function TracePage({ traceId }: { traceId: string }) {
  const { client, session } = useConsole();
  const now = useNow();
  const read = holds(session.scopes, READ);
  const names = useServerNames();
  const trace = useResource(read ? () => client.get('GET /observability/traces/{traceId}', { traceId }) : null, [
    read,
    traceId,
  ]);
  if (!read) {
    return (
      <>
        <h1>Trace</h1>
        <Locked scope={READ} what="Trace details" />
      </>
    );
  }
  return (
    <>
      <div class="panel-head">
        <p class="crumbs">
          <a href={href('/observability/traces')}>← All traces</a>
        </p>
        <h1>
          Trace <code>{traceId}</code>
        </h1>
      </div>
      <div class="flat">
        <Resource state={trace} now={now} label="the trace" maxAgeMs={24 * 60 * 60_000}>
          {(data) => {
            const total = Math.max(1, ...data.spans.map((span) => span.offsetMs + span.durationMs));
            return (
              <>
                <Panel title="Requests" id="requests">
                  <DataTable
                    stack
                    caption="Your requests in this trace, oldest first"
                    rows={data.requests}
                    rowKey={(row) => row.spanId}
                    empty="No request."
                    columns={[
                      { header: 'Request', render: (row) => row.name },
                      { header: 'Outcome', render: outcomeOf },
                      { header: 'Duration', numeric: true, render: (row) => formatDuration(row.durationMs) },
                      { header: 'Upstream', numeric: true, render: (row) => formatDuration(row.timing.upstreamMs) },
                      { header: 'Waiting', numeric: true, render: (row) => formatDuration(row.timing.waitMs) },
                      { header: 'Gateway', numeric: true, render: (row) => formatDuration(row.timing.overheadMs) },
                    ]}
                  />
                  {data.partial ? <p class="meta">Partial trace: {data.partialReasons.join(', ')}.</p> : null}
                </Panel>
                <Panel title="Waterfall" id="waterfall">
                  <ol class="waterfall" aria-label={`Spans over ${formatDuration(total)}`}>
                    {data.spans.map((span) => {
                      const { left, width } = barGeometry(span.offsetMs, span.durationMs, total);
                      return (
                        <li key={span.spanId}>
                          <span class="span-name" style={{ paddingLeft: `${Math.min(span.depth, 8)}rem` }}>
                            {span.name} <span class="meta">({span.kind})</span>
                          </span>
                          <span
                            class="track"
                            role="img"
                            aria-label={`${span.name}: starts at ${formatDuration(span.offsetMs)}, takes ${formatDuration(span.durationMs)}, status ${codeLabel(span.status)}`}
                          >
                            <span
                              class={span.status === 'error' ? 'bar bar-error' : 'bar'}
                              style={{ left: `${left}%`, width: `${width}%` }}
                            />
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                </Panel>
                <Panel title="Related audit records" id="related">
                  <AuditTable
                    rows={data.related.audit}
                    now={now}
                    caption="Audit records of the invocations in this trace"
                  />
                  {data.related.connectionIds.length > 0 ? (
                    <KeyValues
                      items={[
                        [
                          'Servers',
                          data.related.connectionIds.map((id) => (
                            <a key={id} href={href(`/connections/${segment(id)}`)} title={id}>
                              {names.get(id) ?? id}{' '}
                            </a>
                          )),
                        ],
                      ]}
                    />
                  ) : null}
                </Panel>
              </>
            );
          }}
        </Resource>
      </div>
    </>
  );
}
