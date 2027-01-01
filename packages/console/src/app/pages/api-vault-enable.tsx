import type { OperationRow } from '../api-vault-views.js';

/**
 * The operations a link asks for that wait for the owner: named ones, or `_waiting` for every one.
 * One the owner switched off is not waiting, so a link never offers to undo that.
 */
export function askedFor(asked: string, rows: OperationRow[]): OperationRow[] {
  const names = asked === '_waiting' ? null : new Set(asked.split('~'));
  return rows.filter((row) => row.state === 'quarantined' && (!names || names.has(row.name)));
}

/** What an agent's link asks the owner to switch on, answered with one button. */
export function EnableRequest({
  asked,
  rows,
  busy,
  setEnabled,
}: {
  asked: string;
  rows: OperationRow[];
  busy: boolean;
  setEnabled: (rows: OperationRow[], enabled: boolean) => void;
}) {
  const waiting = askedFor(asked, rows);
  if (!waiting.length) {
    return (
      <p class="vault-enable" role="status">
        Nothing waits for your OK here. Go back to your chat and ask to run it.
      </p>
    );
  }
  return (
    <section class="vault-enable" aria-label="Switch on">
      <h3>Let your agent use {waiting.length === 1 ? 'this endpoint' : `these ${waiting.length} endpoints`}?</h3>
      <ul>
        {waiting.map((row) => (
          <li key={row.name}>
            <code class="vault-method" data-method={row.method}>
              {row.method}
            </code>{' '}
            <strong>{row.name}</strong> <code>{row.path}</code>
          </li>
        ))}
      </ul>
      {waiting.some((row) => row.risk !== 'read') ? <p class="meta">These can change or remove data.</p> : null}
      <div class="actions">
        <button type="button" class="primary" disabled={busy} onClick={() => setEnabled(waiting, true)}>
          Switch on {waiting.length}
        </button>
      </div>
    </section>
  );
}
