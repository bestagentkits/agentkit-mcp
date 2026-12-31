import { useState } from 'preact/hooks';
import type { ConsoleClient } from '../api.js';
import type { OperationRow } from '../api-vault-views.js';
import { readOperations } from '../api-vault-views.js';

const BATCH = 25;

/** Every operation that waits for review, over all pages. */
async function waiting(client: ConsoleClient, id: string): Promise<OperationRow[]> {
  const rows: OperationRow[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const query = { limit: 100, offset };
    const [operations, tools] = await Promise.all([
      client.get('GET /connections/{id}/operations', { id }, query),
      client.get('GET /connections/{id}/tools', { id }, query),
    ]);
    if (!operations.ok) throw new Error(operations.message);
    if (!tools.ok) throw new Error(tools.message);
    const page = readOperations(operations.data, tools.data);
    rows.push(...page.items.filter((row) => row.fingerprint));
    offset = page.nextOffset;
  }
  return rows;
}

/** Approve everything waiting, after showing how much of it writes or destroys. */
export function ApproveAll({ client, id, done }: { client: ConsoleClient; id: string; done: () => void }) {
  const [rows, setRows] = useState<OperationRow[] | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'The request failed.');
    }
    setBusy(false);
  };
  const review = () =>
    run(async () => {
      setStatus('Reading the operations…');
      const found = await waiting(client, id);
      setRows(found);
      setStatus(found.length ? '' : 'Nothing waits for approval.');
    });
  const approve = () =>
    run(async () => {
      const all = rows ?? [];
      let approved = 0;
      let refused = 0;
      try {
        for (let start = 0; start < all.length; start += BATCH) {
          setStatus(`Approving ${start} of ${all.length}…`);
          const tools = all
            .slice(start, start + BATCH)
            .map((row) => ({ name: row.name, fingerprint: row.fingerprint as string }));
          const result = await client.post('POST /connections/{id}/tools/approve', { id }, { tools });
          if (!result.ok) throw new Error(`${result.message} Approved ${approved} so far; try again for the rest.`);
          approved += result.data.approved.length;
          refused += result.data.failed.length;
        }
        setStatus(`Approved ${approved}.${refused ? ` ${refused} were refused; review them one by one.` : ''}`);
      } finally {
        setRows(null);
        done();
      }
    });

  const count = (risk: string) => rows?.filter((row) => row.risk === risk).length ?? 0;
  return (
    <div class="actions">
      {rows?.length ? (
        <>
          <span>
            {rows.length} waiting: {count('read')} read, {count('write')} write, {count('destructive')} destructive,{' '}
            {count('unknown')} unknown. Agents can call them once approved.
          </span>
          <button type="button" class="primary" disabled={busy} onClick={approve}>
            Approve {rows.length}
          </button>
          <button type="button" disabled={busy} onClick={() => setRows(null)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={review}>
          Approve all…
        </button>
      )}
      <span role="status" class="meta">
        {status}
      </span>
    </div>
  );
}
