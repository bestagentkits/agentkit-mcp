import type {
  ArtifactDownloadResult,
  DiagnosticsExport,
  DiagnosticsExportArtifact,
  DiagnosticsExportJob,
  ShareEnvelope,
  SharePage,
  ShareView,
} from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient } from '../api.js';
import {
  ChangeOutcome,
  DataTable,
  FailureNotice,
  type InputEvent,
  KeyValues,
  Locked,
  Panel,
  Status,
  Time,
  useNow,
} from '../components.js';
import {
  type DiagnosticsFilters,
  EXPORT_FORMATS,
  EXPORT_SOURCES,
  type ExportFormat,
  type ExportJobState,
  exportBody,
  exportJobState,
  isInlineExport,
  MAX_EXPORT_POLLS,
  MIN_POLL_MS,
  OUTCOMES,
  parseRecipients,
  readDiagnosticsFilters,
  SEVERITIES,
  SHARE_DURATIONS,
  sameOriginTarget,
  shareBody,
} from '../diagnostics.js';
import { codeLabel, countOf, holds, sentence, WINDOW_PRESETS } from '../format.js';
import { type Outage, outageOf, Section } from '../outage.js';
import { href, navigate } from '../router.js';
import { saveFile } from '../save-file.js';
import { type ResourceState, useChange, useConsole, useResource } from '../state.js';
import { ServerFilter, useServerNames } from './audit-table.js';
import { AuditTable } from './overview.js';

const MANAGE = 'mcp:manage';
const READ = 'observability:read';

/**
 * Fetch an exported artifact through its short-lived download target and save it. The target's
 * intent header authorizes the request, so no session cookie is sent; a target on another origin is
 * left to the management API, since the page may only connect to its own.
 */
async function downloadArtifact(
  client: ConsoleClient,
  artifact: DiagnosticsExportArtifact['artifact'],
): Promise<ApiResult<ArtifactDownloadResult>> {
  const answer = await client.post('POST /artifacts/{id}/download', { id: artifact.id });
  if (!answer.ok) return answer;
  const { download } = answer.data;
  const failure = (message: string): ApiResult<ArtifactDownloadResult> => ({
    ok: false,
    kind: 'error',
    status: null,
    code: 'download_failed',
    message,
    receivedAt: Date.now(),
  });
  if (!sameOriginTarget(download.url, window.location.origin)) {
    return failure(`The artifact is stored elsewhere; download artifact ${artifact.id} with the management API`);
  }
  try {
    const response = await fetch(download.url, {
      method: 'GET',
      headers: download.headers,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) return failure(`The download was refused (HTTP ${response.status}); export again`);
    saveFile(await response.blob(), artifact.mimeType, artifact.filename);
    return answer;
  } catch {
    return failure('The download did not complete; issue a new one');
  }
}

export function DiagnosticsPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const read = holds(session.scopes, READ);
  const allowed = holds(session.scopes, MANAGE) && read;
  const filters = readDiagnosticsFilters(query);
  const shareId = query.get('share');
  const shares = (role: 'owned' | 'received') => () => client.get('GET /observability/shares', {}, { role, limit: 50 });
  const owned = useResource(allowed ? shares('owned') : null, [allowed]);
  const received = useResource(read ? shares('received') : null, [read]);
  const outage = outageOf([owned, received]);

  if (!allowed) {
    return (
      <>
        <div class="panel-head">
          <h1>Export and share</h1>
        </div>
        <Locked scope={`${MANAGE} and ${READ}`} what="Exporting and sharing diagnostics" />
        <div class="flat">{read ? <ReceivedShares shareId={shareId} received={received} outage={outage} /> : null}</div>
      </>
    );
  }

  return (
    <>
      <div class="panel-head">
        <h1>Export and share</h1>
      </div>
      <p class="meta">
        An export or share holds your own audit records or stored request summaries exactly as the explorers show them:
        never tool arguments, results, prompts or credentials. Each one is recorded in your audit trail and counts
        against your query limit in proportion to its window.
      </p>
      {outage.notices}
      <div class="flat">
        <FilterForm filters={filters} />
        <ExportPanel filters={filters} />
        <SharePanel filters={filters} owned={owned} outage={outage} />
        <ReceivedShares shareId={shareId} received={received} outage={outage} />
      </div>
    </>
  );
}

function FilterForm({ filters }: { filters: DiagnosticsFilters }) {
  const names = useServerNames();
  const [draft, setDraft] = useState(filters);
  const key = JSON.stringify(filters);
  useEffect(() => setDraft(filters), [key]);
  const set = (field: keyof DiagnosticsFilters) => (event: InputEvent) => {
    const value = event.currentTarget.value;
    setDraft({ ...draft, [field]: field === 'hours' ? Number(value) : value });
  };
  const apply = (event: Event) => {
    event.preventDefault();
    navigate(
      href('/observability/diagnostics', {
        source: draft.source,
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
  const audit = draft.source === 'audit';
  return (
    <Panel title="What to export or share" id="selection">
      <form class="filters" onSubmit={apply} aria-label="Export selection">
        <label class="field">
          Source
          <select value={draft.source} onChange={set('source')}>
            {EXPORT_SOURCES.map((value) => (
              <option key={value} value={value}>
                {value === 'audit' ? 'Audit records' : 'Request traces'}
              </option>
            ))}
          </select>
        </label>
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
        {audit ? (
          <>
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
              Action
              <input value={draft.action} onInput={set('action')} maxLength={100} placeholder="gateway.tool.*" />
            </label>
            <label class="field">
              Error code (optional)
              <input value={draft.errorCode} onInput={set('errorCode')} maxLength={64} />
            </label>
          </>
        ) : null}
        <ServerFilter names={names} value={draft.connectionId} onInput={set('connectionId')} />
        <button type="submit">Apply</button>
      </form>
      <p class="meta">
        The window is fixed when you export or share. A traces export applies the window and server only.{' '}
        <a href={href('/observability/audit', { hours: String(filters.hours), connectionId: filters.connectionId })}>
          Review these records in Audit
        </a>
        .
      </p>
    </Panel>
  );
}

function ExportPanel({ filters }: { filters: DiagnosticsFilters }) {
  const { client } = useConsole();
  const [format, setFormat] = useState<ExportFormat>('json');
  const exporting = useChange<DiagnosticsExport | DiagnosticsExportJob>();
  const downloading = useChange<ArtifactDownloadResult>();
  const [job, setJob] = useState<{ id: string; interval: number } | null>(null);

  const start = async () => {
    setJob(null);
    downloading.clear();
    const result = await exporting.run('Export', () =>
      client.post('POST /observability/exports', {}, exportBody(filters, format, Date.now())),
    );
    if (!result?.ok) return;
    if (isInlineExport(result.data)) {
      saveFile(result.data.content, result.data.mediaType, result.data.filename);
    } else {
      setJob({ id: result.data.jobId, interval: Math.max(MIN_POLL_MS, result.data.pollIntervalMs) });
    }
  };

  return (
    <Panel title="Export" id="export">
      <form
        class="filters"
        aria-label="Export"
        onSubmit={(event) => {
          event.preventDefault();
          start();
        }}
      >
        <label class="field">
          Format
          <select
            value={format}
            onChange={(event: InputEvent) =>
              setFormat(EXPORT_FORMATS.find((value) => value === event.currentTarget.value) ?? 'json')
            }
          >
            {EXPORT_FORMATS.map((value) => (
              <option key={value} value={value}>
                {value.toUpperCase()}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" class="primary" disabled={exporting.busy !== null} aria-busy={exporting.busy !== null}>
          {exporting.busy ? 'Exporting…' : 'Export'}
        </button>
      </form>
      <p class="meta">
        Up to 500 records download at once. A larger audit window becomes an artifact of up to 5000 records, kept 24
        hours, when artifacts are enabled on this gateway.
      </p>
      {exporting.last ? (
        <ChangeOutcome
          label={exporting.last.label}
          result={exporting.last.result}
          success={(data) =>
            isInlineExport(data) ? (
              <>
                <Status tone={data.partial ? 'warn' : 'ok'}>{data.partial ? 'partial' : 'exported'}</Status>{' '}
                {data.recordCount} records saved as <code>{data.filename}</code>
                {data.partial ? `; left out: ${data.partialReasons.join(', ')}` : ''}.
              </>
            ) : (
              <>
                <Status tone="ok">started</Status> The export runs as job <code>{data.jobId}</code>.
              </>
            )
          }
        />
      ) : null}
      {job ? (
        <ExportJob
          key={job.id}
          jobId={job.id}
          interval={job.interval}
          downloading={downloading.busy !== null}
          onDownload={(artifact) => downloading.run('Download', () => downloadArtifact(client, artifact))}
        />
      ) : null}
      {downloading.last ? (
        <ChangeOutcome
          label={downloading.last.label}
          result={downloading.last.result}
          success={() => (
            <>
              <Status tone="ok">downloaded</Status> The artifact was saved.
            </>
          )}
        />
      ) : null}
    </Panel>
  );
}

/** Polls one export job at its suggested pace, a bounded number of times, while it is shown. */
function ExportJob({
  jobId,
  interval,
  downloading,
  onDownload,
}: {
  jobId: string;
  interval: number;
  downloading: boolean;
  onDownload: (artifact: DiagnosticsExportArtifact['artifact']) => void;
}) {
  const { client, onSignedOut } = useConsole();
  const [state, setState] = useState<ExportJobState>({ state: 'running', message: null });
  const [failure, setFailure] = useState<ApiResult<never> | null>(null);
  const [polls, setPolls] = useState(0);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    let stopped = false;
    let count = 0;
    const poll = async () => {
      count += 1;
      setPolls(count);
      const answer = await client.get('GET /jobs/{id}', { id: jobId });
      if (stopped) return;
      if (!answer.ok) {
        if (answer.kind === 'signed_out') onSignedOut();
        setFailure(answer);
        return;
      }
      const next = exportJobState(answer.data.job);
      setState(next);
      if (next.state === 'running' && count < MAX_EXPORT_POLLS) timer.current = window.setTimeout(poll, interval);
    };
    timer.current = window.setTimeout(poll, interval);
    return () => {
      stopped = true;
      window.clearTimeout(timer.current);
    };
  }, [jobId, interval]);

  if (failure && !failure.ok) return <FailureNotice failure={failure} />;
  if (state.state === 'failed') {
    return (
      <div class="notice notice-error" role="alert">
        <strong>Export failed.</strong> {state.message}
      </div>
    );
  }
  if (state.state === 'ready') {
    const { artifact } = state.artifact;
    return (
      <section class="notice" aria-label="Export ready">
        <KeyValues
          items={[
            ['File', <code>{artifact.filename}</code>],
            ['Records', String(state.artifact.recordCount)],
            ['Size', `${artifact.size} bytes`],
            ['Left out', state.artifact.partial ? state.artifact.partialReasons.join(', ') : 'nothing'],
            ['Kept until', <Time value={artifact.expiresAt} now={Date.now()} exact />],
          ]}
        />
        <button type="button" class="primary" onClick={() => onDownload(artifact)} disabled={downloading}>
          {downloading ? 'Downloading…' : 'Download'}
        </button>
      </section>
    );
  }
  return (
    <p class="meta" role="status">
      {polls >= MAX_EXPORT_POLLS
        ? `The export is still running; reload this page later to check job ${jobId}.`
        : `Exporting… ${state.message ?? ''}`}
    </p>
  );
}

function SharePanel({
  filters,
  owned,
  outage,
}: {
  filters: DiagnosticsFilters;
  owned: ResourceState<SharePage>;
  outage: Outage;
}) {
  const { client, session } = useConsole();
  const now = useNow();
  const [recipients, setRecipients] = useState('');
  const [duration, setDuration] = useState(SHARE_DURATIONS[1]?.seconds ?? 86_400);
  const sharing = useChange<ShareEnvelope>();
  const revoking = useChange<ShareEnvelope>();
  const parsed = parseRecipients(recipients, session.subject);

  const share = async () => {
    if (!parsed.ok) return;
    const result = await sharing.run('Share', () =>
      client.post('POST /observability/shares', {}, shareBody(filters, parsed.recipients, duration, Date.now())),
    );
    if (result?.ok) setRecipients('');
    if (result) owned.reload();
  };
  const revoke = async (item: ShareView) => {
    const result = await revoking.run('Revoke share', () =>
      client.post('POST /observability/shares/{id}/revoke', { id: item.id }),
    );
    if (result) owned.reload();
  };

  return (
    <Panel title="Share" id="share">
      <form
        aria-label="Share"
        onSubmit={(event) => {
          event.preventDefault();
          share();
        }}
      >
        <label class="field">
          Recipients (token subjects, one per line or comma separated)
          <textarea
            value={recipients}
            rows={3}
            maxLength={4000}
            spellcheck={false}
            autocomplete="off"
            onInput={(event: Event & { readonly currentTarget: HTMLTextAreaElement }) =>
              setRecipients(event.currentTarget.value)
            }
          />
        </label>
        <div class="filters">
          <label class="field">
            Expires after
            <select
              value={String(duration)}
              onChange={(event: InputEvent) => setDuration(Number(event.currentTarget.value))}
            >
              {SHARE_DURATIONS.map((option) => (
                <option key={option.seconds} value={String(option.seconds)}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" class="primary" disabled={!parsed.ok || sharing.busy !== null}>
            {sharing.busy ? 'Sharing…' : 'Share a snapshot'}
          </button>
        </div>
        {recipients.trim() && !parsed.ok ? <p class="meta">{parsed.reason}.</p> : null}
      </form>
      <p class="meta">
        A share freezes up to 200 records now. Only the people named, signed in with that subject and{' '}
        <code>{READ}</code>, can read it; recipients are not looked up. It needs artifacts enabled on this gateway.
      </p>
      {sharing.last ? (
        <ChangeOutcome
          label={sharing.last.label}
          result={sharing.last.result}
          success={(data) => (
            <>
              <Status tone="ok">shared</Status> {countOf(data.share.recordCount, 'record')} with{' '}
              {countOf(data.share.recipients?.length ?? 0, 'person', 'people')}. The share ends{' '}
              <Time value={data.share.expiresAt} now={now} exact />.
            </>
          )}
        />
      ) : null}
      {revoking.last ? (
        <ChangeOutcome
          label={revoking.last.label}
          result={revoking.last.result}
          success={() => (
            <>
              <Status tone="ok">revoked</Status> Nobody can read the share any more; its snapshot was removed.
            </>
          )}
        />
      ) : null}
      <h3>Your shares</h3>
      <Section outage={outage} state={owned} now={now} label="your shares">
        {(data) => (
          <DataTable
            caption="Shares you created, newest first; ended ones stay listed for a while"
            rows={data.items}
            rowKey={(item) => item.id}
            empty="You have not shared anything."
            columns={[
              { header: 'Created', render: (item) => <Time value={item.createdAt} now={now} /> },
              { header: 'Source', render: (item) => item.source },
              { header: 'Records', numeric: true, render: (item) => String(item.recordCount) },
              {
                header: 'Recipients',
                render: (item) =>
                  (item.recipients ?? []).map((recipient) => (
                    <div key={recipient.subject}>
                      <code>{recipient.subject}</code>{' '}
                      <span class="meta">
                        {recipient.accessCount === 0 ? 'not read yet' : `read ${recipient.accessCount}×`}
                      </span>
                    </div>
                  )),
              },
              {
                header: 'Status',
                render: (item) => (
                  <Status tone={item.status === 'active' ? 'ok' : 'unknown'}>
                    {item.status === 'active' ? 'active' : item.status}
                  </Status>
                ),
              },
              { header: 'Expires', render: (item) => <Time value={item.expiresAt} now={now} exact /> },
              {
                header: 'Action',
                render: (item) =>
                  item.status === 'active' ? (
                    <button type="button" onClick={() => revoke(item)} disabled={revoking.busy !== null}>
                      Revoke
                    </button>
                  ) : null,
              },
            ]}
          />
        )}
      </Section>
    </Panel>
  );
}

/** Active shares naming this person, and the one opened from the list (an audited read). */
function ReceivedShares({
  shareId,
  received,
  outage,
}: {
  shareId: string | null;
  received: ResourceState<SharePage>;
  outage: Outage;
}) {
  const { client } = useConsole();
  const now = useNow();
  const opened = useResource(shareId ? () => client.get('GET /observability/shares/{id}', { id: shareId }) : null, [
    shareId,
  ]);
  return (
    <Panel title="Shared with you" id="received">
      <Section outage={outage} state={received} now={now} label="shares for you">
        {(data) => (
          <DataTable
            caption="Active shares naming you"
            rows={data.items}
            rowKey={(item) => item.id}
            empty="Nothing is shared with you."
            columns={[
              { header: 'Shared by', render: (item) => <code>{item.sharedBy}</code> },
              { header: 'Source', render: (item) => item.source },
              { header: 'Records', numeric: true, render: (item) => String(item.recordCount) },
              { header: 'Expires', render: (item) => <Time value={item.expiresAt} now={now} exact /> },
              {
                header: 'Action',
                render: (item) => <a href={href('/observability/diagnostics', { share: item.id })}>Open</a>,
              },
            ]}
          />
        )}
      </Section>
      {shareId ? (
        <Section outage={outage} state={opened} now={now} label="the share">
          {(data) =>
            data.snapshot ? (
              <section aria-label="Shared snapshot">
                <p class="meta">
                  A read-only snapshot shared by <code>{data.share.sharedBy}</code>, window{' '}
                  <Time value={data.share.window.since} now={now} exact /> to{' '}
                  <Time value={data.share.window.until} now={now} exact />.
                  {data.share.partial ? ` Left out: ${data.share.partialReasons.join(', ')}.` : ''}
                </p>
                {data.snapshot.source === 'audit' ? (
                  <AuditTable rows={data.snapshot.records} now={now} caption={`${data.snapshot.recordCount} records`} />
                ) : (
                  <DataTable
                    caption={`${data.snapshot.recordCount} requests`}
                    rows={data.snapshot.traces}
                    rowKey={(trace) => trace.traceId}
                    empty="No requests."
                    columns={[
                      { header: 'Started', render: (trace) => <Time value={trace.startTime} now={now} /> },
                      { header: 'Request', render: (trace) => <code>{trace.name}</code> },
                      {
                        header: 'Outcome',
                        render: (trace) => (trace.outcome ? codeLabel(trace.outcome) : 'Not classified'),
                      },
                      { header: 'Duration', numeric: true, render: (trace) => `${trace.durationMs} ms` },
                    ]}
                  />
                )}
                <button
                  type="button"
                  onClick={() =>
                    saveFile(
                      JSON.stringify(data.snapshot, null, 2),
                      'application/json',
                      `diagnostics-share-${data.share.id.slice(0, 8)}.json`,
                    )
                  }
                >
                  Save as JSON
                </button>
              </section>
            ) : (
              <p class="meta">This share no longer holds a snapshot.</p>
            )
          }
        </Section>
      ) : null}
    </Panel>
  );
}
