import type { DiagnosticRecord } from '@agentkit-mcp/core/console-api';
import { DataTable, Status, Time } from '../components.js';
import { outcomeTone } from '../format.js';
import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';

const RESULTS: Record<string, string> = {
  success: 'Done',
  allowed: 'Allowed',
  approval_required: 'Needs approval',
  denied: 'Refused',
  error: 'Failed',
};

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

/** The Audit page's records. Identifiers stay in each record's detail, which the call opens. */
export function AuditRecords({
  rows,
  names,
  now,
  caption,
}: {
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
              return (
                <a href={href('/observability/audit', { record: row.id })}>
                  {call.tool ? <code>{call.text}</code> : call.text}
                </a>
              );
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
                <Status tone={outcomeTone(row.outcome)}>{RESULTS[row.outcome] ?? row.outcome}</Status>
                {row.errorCode ? <span class="meta audit-error">{row.errorCode}</span> : null}
              </>
            ),
          },
        ]}
      />
    </div>
  );
}
