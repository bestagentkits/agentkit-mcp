import type { DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import { DataTable, type InputEvent, Status, Time } from '../components.js';
import { codeLabel, outcomeTone } from '../format.js';
import { useConsole, useResource } from '../state.js';

/** Anything that reads as an identifier rather than a name: a UUID or a long hex or digit run. */
const IDENTIFIER = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,}/i;

/** `gateway.connection.refresh` as a person reads it: `Connection refresh`. */
export function actionLabel(action: string): string {
  const words = action.replace(/^gateway\./, '').replace(/[._]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** What was called: the tool's own name for a tool call, else the action in words. */
export function callName({ action, target, correlation }: DiagnosticRecord): { tool: string | null; text: string } {
  if (action.startsWith('gateway.tool.') && target) {
    const own = correlation.connectionId ? `${correlation.connectionId}/` : '';
    const name = own && target.startsWith(own) ? target.slice(own.length) : target.slice(target.indexOf('/') + 1);
    if (name && !IDENTIFIER.test(name)) return { tool: name, text: name };
  }
  return { tool: null, text: actionLabel(action) };
}

/** Who asked: the client's name when it has a readable one, else the kind of principal. */
export function askedBy({ principal }: DiagnosticRecord): string {
  const { clientId, kind } = principal;
  if (clientId && !IDENTIFIER.test(clientId)) return clientId;
  return kind ? actionLabel(kind) : 'unknown';
}

/** Server names by connection id; empty for a session that may not list connections. */
export function useServerNames(): ReadonlyMap<string, string> {
  const { client, session } = useConsole();
  const manage = session.scopes.includes('mcp:manage');
  const list = useResource(manage ? () => client.get('GET /connections', {}, { limit: 100 }) : null, [manage]);
  return new Map((list.last?.data.items ?? []).map((item) => [item.id, item.name]));
}

/** Picks a server by name where the API filters by connection id; nothing to pick without a list. */
export function ServerFilter({
  names,
  value,
  onInput,
}: {
  names: ReadonlyMap<string, string>;
  value: string;
  onInput: (event: InputEvent) => void;
}) {
  if (!names.size && !value) return null;
  return (
    <label class="field">
      Server
      <select value={value} onInput={onInput}>
        <option value="">All servers</option>
        {value && !names.has(value) ? <option value={value}>A server not in your list</option> : null}
        {[...names].map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The Audit page's records. Identifiers stay in each record's detail, which the call opens. */
export function AuditRecords({
  rows,
  names,
  now,
  caption,
  open,
}: {
  /** The address that opens a record on the page as it is filtered now. */
  open: (id: string) => string;
  rows: readonly DiagnosticRecord[];
  names: ReadonlyMap<string, string>;
  now: number;
  caption: string;
}) {
  return (
    <div class="audit-table">
      <DataTable
        stack
        caption={caption}
        rows={rows}
        rowKey={(row) => row.id}
        empty="No audit records in this window."
        columns={[
          { header: 'Time', render: (row) => <Time value={row.eventTime} now={now} /> },
          {
            header: 'Call',
            render: (row) => {
              const call = callName(row);
              return <a href={open(row.id)}>{call.tool ? <code>{call.text}</code> : call.text}</a>;
            },
          },
          {
            header: 'Server',
            render: (row) => {
              const id = row.correlation.connectionId;
              if (!id) return <span class="meta">gateway</span>;
              return names.get(id) ?? <span class="meta">unknown server</span>;
            },
          },
          { header: 'Asked by', render: askedBy },
          {
            header: 'Result',
            render: (row) => (
              <>
                <Status tone={outcomeTone(row.outcome)}>{codeLabel(row.outcome)}</Status>
                {row.errorCode ? (
                  <span class="meta audit-error" title={row.errorCode}>
                    {codeLabel(row.errorCode)}
                  </span>
                ) : null}
              </>
            ),
          },
        ]}
      />
    </div>
  );
}
