import type { ApiResult } from '../api.js';
import { type DiffView, readHistory, readVersions } from '../api-vault-views.js';
import { DataTable, Resource, Status, Time } from '../components.js';
import { formatDuration, outcomeTone } from '../format.js';
import { type ResourceState, useConsole } from '../state.js';
import { DiffSummary } from './api-vault-changes.js';

export function VaultVersions({
  id,
  state,
  now,
  busy,
  diff,
  showDiff,
  preview,
}: {
  id: string;
  state: ResourceState<unknown>;
  now: number;
  busy: boolean;
  diff: { version: number; view: DiffView | null } | null;
  showDiff: (version: number) => void;
  preview: (
    label: string,
    dry: () => Promise<ApiResult<unknown>>,
    commit: () => Promise<ApiResult<unknown>>,
  ) => Promise<void>;
}) {
  const { client } = useConsole();
  return (
    <section id="versions" aria-labelledby="versions-title">
      <h2 id="versions-title" class="visually-hidden">
        Versions
      </h2>
      <p class="vault-intro">
        A rollback restores operations for review and records a new version. Existing credentials, variables and
        policies stay in place. Preview the changes before saving.
      </p>
      <Resource state={state} now={now} label="versions">
        {(data) => {
          const view = readVersions(data);
          const head = view.items[0]?.version;
          return (
            <DataTable
              stack
              caption={`${view.items.length} of ${view.total ?? view.items.length} versions, newest first`}
              rows={view.items}
              rowKey={(row) => String(row.version)}
              empty="No versions recorded."
              columns={[
                { header: 'Version', numeric: true, render: (row) => `v${row.version}` },
                { header: 'Change', render: (row) => <code>{row.reason}</code> },
                { header: 'Operations', numeric: true, render: (row) => String(row.operations ?? '') },
                { header: 'Recorded', render: (row) => <Time value={row.createdAt} now={now} /> },
                {
                  header: 'Actions',
                  render: (row) => (
                    <span class="actions">
                      {row.version > 1 ? (
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Diff version ${row.version}`}
                          onClick={() => showDiff(row.version)}
                        >
                          Diff
                        </button>
                      ) : null}
                      {head !== undefined && row.version !== head ? (
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`Preview a rollback to version ${row.version}`}
                          onClick={() => {
                            const rollback = (params: { dryRun?: boolean }) =>
                              client.post(
                                'POST /connections/{id}/versions/{version}/rollback',
                                { id, version: String(row.version) },
                                { expectedVersion: head },
                                params,
                              );
                            preview(
                              `Roll back to v${row.version}`,
                              () => rollback({ dryRun: true }),
                              () => rollback({}),
                            );
                          }}
                        >
                          Roll back…
                        </button>
                      ) : null}
                    </span>
                  ),
                },
              ]}
            />
          );
        }}
      </Resource>
      {diff ? (
        <section aria-label={`Changes in version ${diff.version}`}>
          <h3>Changes in v{diff.version}</h3>
          {diff.view ? <DiffSummary diff={diff.view} /> : <p class="meta">This diff could not be read.</p>}
        </section>
      ) : null}
    </section>
  );
}

export function VaultHistory({ state, now }: { state: ResourceState<unknown>; now: number }) {
  return (
    <section id="history" aria-labelledby="history-title">
      <h2 id="history-title" class="visually-hidden">
        Recent calls
      </h2>
      <Resource state={state} now={now} label="call history">
        {(data) => {
          const view = readHistory(data);
          return (
            <DataTable
              stack
              caption={`${view.items.length} most recent calls`}
              rows={view.items}
              rowKey={(row) => row.id}
              empty="No calls recorded."
              columns={[
                { header: 'When', render: (row) => <Time value={row.at} now={now} /> },
                { header: 'Operation', render: (row) => <code>{row.operation}</code> },
                { header: 'Environment', render: (row) => row.environment ?? <span class="meta">active</span> },
                { header: 'Outcome', render: (row) => <Status tone={outcomeTone(row.outcome)}>{row.outcome}</Status> },
                { header: 'Status', numeric: true, render: (row) => String(row.status ?? '') },
                { header: 'Duration', numeric: true, render: (row) => formatDuration(row.durationMs) },
              ]}
            />
          );
        }}
      </Resource>
    </section>
  );
}
