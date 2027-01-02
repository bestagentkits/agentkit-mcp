import '../../styles/database-setup.css';
import { useState } from 'preact/hooks';
import type { DatabaseCall } from '../api.js';
import { ChangeOutcome, Panel, RefreshButton, Resource, Status, Time, useNow } from '../components.js';
import { callOutcome, rowsText, statementText } from '../database-log.js';
import { formatDuration } from '../format.js';
import { useChange, useConsole, useResource } from '../state.js';

const PAGE = 20;

function Statement({ value }: { value: Record<string, unknown> | null }) {
  const text = statementText(value);
  if (!text) return <p class="meta">The details were not kept.</p>;
  return (
    // A scrolling block must take keyboard focus so it can be scrolled without a pointer.
    // biome-ignore lint/a11y/noNoninteractiveTabindex: focus is how keyboards scroll it.
    <pre class="db-statement" tabIndex={0}>
      {text}
    </pre>
  );
}

function Call({ call, now }: { call: DatabaseCall; now: number }) {
  const outcome = callOutcome(call.outcome);
  const rows = rowsText(call);
  return (
    <li class="db-log-item">
      <div class="db-actions">
        <code>{call.tool}</code>
        <Status tone={outcome.tone}>{outcome.text}</Status>
        <span class="meta">
          <Time value={call.at} now={now} />
          {rows && ` · ${rows}`}
          {call.durationMs !== null && ` · ${formatDuration(call.durationMs)}`} · by {call.client}
        </span>
      </div>
      <Statement value={call.statement} />
    </li>
  );
}

function Calls({ connectionId }: { connectionId: string }) {
  const { client } = useConsole();
  const now = useNow();
  const [offset, setOffset] = useState(0);
  const log = useResource(
    () => client.get('GET /databases/{id}/queries', { id: connectionId }, { limit: PAGE, offset }),
    [connectionId, offset],
  );
  return (
    <Panel
      title="What agents ran"
      id="database-log"
      actions={<RefreshButton busy={log.loading} onClick={log.reload} />}
    >
      <p class="meta">Every call of the last 30 days, with what was sent. Returned data is never stored.</p>
      <Resource state={log} label="the query log" now={now}>
        {({ items, nextOffset }) => (
          <>
            {items.length === 0 ? (
              <p class="empty-state">{offset ? 'No older calls.' : 'Nothing has run yet.'}</p>
            ) : (
              <ul class="db-log">
                {items.map((call) => (
                  <Call key={call.id} call={call} now={now} />
                ))}
              </ul>
            )}
            {(offset > 0 || nextOffset !== null) && (
              <div class="db-actions">
                <button type="button" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                  Newer
                </button>
                <button type="button" disabled={nextOffset === null} onClick={() => setOffset(nextOffset ?? offset)}>
                  Older
                </button>
              </div>
            )}
          </>
        )}
      </Resource>
    </Panel>
  );
}

function Saved({ connectionId }: { connectionId: string }) {
  const { client } = useConsole();
  const now = useNow();
  const change = useChange();
  const saved = useResource(() => client.get('GET /databases/{id}/saved', { id: connectionId }), [connectionId]);
  async function remove(name: string) {
    const result = await change.run(`Delete ${name}`, () =>
      client.del('DELETE /databases/{id}/saved/{name}', { id: connectionId, name }),
    );
    if (result) saved.reload();
  }
  return (
    <Panel
      title="Saved queries"
      id="database-saved"
      actions={<RefreshButton busy={saved.loading} onClick={saved.reload} />}
    >
      {change.last && <ChangeOutcome {...change.last} success={() => `${change.last?.label} completed.`} />}
      <Resource state={saved} label="saved queries" now={now}>
        {({ items }) =>
          items.length === 0 ? (
            <p class="empty-state">
              Nothing saved yet. Ask your AI app to save a query under a name, then run it again by that name.
            </p>
          ) : (
            <ul class="db-log">
              {items.map((query) => (
                <li key={query.name} class="db-log-item">
                  <div class="db-actions">
                    <strong>{query.name}</strong>
                    <span class="meta">
                      <code>{query.tool}</code> · saved <Time value={query.updatedAt} now={now} />
                    </span>
                    <button
                      type="button"
                      aria-label={`Delete ${query.name}`}
                      disabled={!!change.busy}
                      onClick={() => remove(query.name)}
                    >
                      Delete
                    </button>
                  </div>
                  <Statement value={query.statement} />
                </li>
              ))}
            </ul>
          )
        }
      </Resource>
    </Panel>
  );
}

/** What agents ran on one database, and the queries they saved to run again. */
export function DatabaseLog({ connectionId }: { connectionId: string }) {
  return (
    <>
      <Calls key={`calls-${connectionId}`} connectionId={connectionId} />
      <Saved connectionId={connectionId} />
    </>
  );
}
