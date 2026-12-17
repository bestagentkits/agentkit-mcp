import type { ApprovalView } from '@agentkit-mcp/core/console-api';
import {
  DataTable,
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
import { holds, type Tone } from '../format.js';
import { approvalLink } from '../links.js';
import { href, navigate, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { PermissionModePanel } from './permission-mode.js';

const MANAGE = 'mcp:manage';
const PAGE_SIZE = 50;
export const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'consumed', 'expired'] as const;

const statusTone = (status: string): Tone =>
  status === 'pending'
    ? 'warn'
    : status === 'approved' || status === 'consumed'
      ? 'ok'
      : status === 'denied'
        ? 'error'
        : 'unknown';

/** Risk words the gateway uses, as impact a person can read. */
export function riskImpact(risk: string): string {
  switch (risk) {
    case 'read':
      return 'Reads data only';
    case 'write':
      return 'Changes data';
    case 'destructive':
      return 'Can delete or overwrite data';
    case 'unknown':
      return 'Unknown: the upstream declares nothing the gateway can classify';
    default:
      return `Risk ${risk}`;
  }
}

const short = (value: string) => (value.length > 16 ? `${value.slice(0, 16)}…` : value);

/** A link to the trusted approval page, or an explanation when it cannot be built. */
function DecideLink({ id, label = 'Decide on the approval page' }: { id: string; label?: string }) {
  const { session } = useConsole();
  const link = approvalLink(session, id);
  if (!link) return <span class="meta">The approval page address is not configured.</span>;
  return (
    <a class="button" href={link} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
}

export function ApprovalsPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const status = APPROVAL_STATUSES.find((value) => value === query.get('status')) ?? 'pending';
  const selected = query.get('approval');
  const offsetText = query.get('offset') ?? '';
  const offset = /^\d{1,6}$/.test(offsetText) ? Number(offsetText) : 0;
  const list = useResource(
    manage ? () => client.get('GET /approvals', {}, { status, limit: PAGE_SIZE, offset }) : null,
    [manage, status, offset],
    60_000,
  );
  const connections = useResource(manage ? () => client.get('GET /connections', {}, { limit: 100 }) : null, [manage]);
  const detail = useResource(manage && selected ? () => client.get('GET /approvals/{id}', { id: selected }) : null, [
    manage,
    selected,
  ]);

  if (!manage) {
    return (
      <>
        <h1>Approvals</h1>
        <Locked scope={MANAGE} what="The approval queue" />
      </>
    );
  }
  const names = new Map((connections.result?.ok ? connections.result.data.items : []).map((c) => [c.id, c.name]));
  const connectionName = (id: string) => names.get(id) ?? id;
  const keep = (extra: Record<string, string | undefined>) =>
    href('/approvals', { status: status === 'pending' ? undefined : status, ...extra });

  return (
    <>
      <div class="panel-head">
        <h1>Approvals</h1>
        <RefreshButton busy={list.loading} onClick={list.reload} />
      </div>
      <p class="meta">
        Calls an agent made that wait for a person. Each approval is bound to the exact tool definition (fingerprint)
        and arguments (digest) it was requested with. Decide on the trusted approval page, never here: the console only
        shows the queue and links there.
      </p>
      <details class="setup-guide">
        <summary>Review access and revoke permissions</summary>
        <p>
          Discovery lets a client list permitted tools. Invocation requires a separate grant and still follows the
          server’s policy. A decision here applies only to the requested call.
        </p>
        <ul>
          <li>
            <a href={href('/tools')}>Inspect a tool</a> to see exposure and policy. Disable it on its server to stop new
            calls.
          </li>
          <li>
            <a href={href('/connections')}>Disable or disconnect a server</a> to stop access for all clients.
          </li>
          <li>
            {holds(session.scopes, 'observability:read') ? (
              <a href={href('/observability/audit')}>Review clients and decisions in Audit Explorer</a>
            ) : (
              'Sign in with observability:read to see client activity.'
            )}{' '}
            To withdraw a client grant, revoke it with the authorization provider.
          </li>
        </ul>
      </details>
      <div class="filters">
        <label class="field">
          Status
          <select
            value={status}
            onChange={(event: InputEvent) =>
              navigate(
                href('/approvals', {
                  status: event.currentTarget.value === 'pending' ? undefined : event.currentTarget.value,
                }),
                true,
              )
            }
          >
            {APPROVAL_STATUSES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </select>
        </label>
      </div>
      <PermissionModePanel connectionName={connectionName} />
      {selected ? (
        <Panel title="Approval details" id="approval" actions={<a href={keep({})}>Close</a>}>
          <p class="meta">
            Opening the details shows the call's arguments, with credential values hidden, and records that you read
            them in the audit log, as the approval page does.
          </p>
          <Resource state={detail} now={now} label="the approval">
            {(data) => {
              const approval = data.approval;
              return (
                <>
                  <KeyValues
                    items={[
                      ['Status', <Status tone={statusTone(approval.status)}>{approval.status}</Status>],
                      ['Connection', approval.connectionName ?? <span class="meta">deleted</span>],
                      ['Tool', <code>{approval.toolName}</code>],
                      ['Title', approval.tool?.title],
                      ['Description', approval.tool?.description],
                      [
                        'Impact',
                        approval.tool ? (
                          `${riskImpact(approval.tool.risk)} (${approval.tool.risk})`
                        ) : (
                          <span class="meta">the tool is no longer catalogued</span>
                        ),
                      ],
                      [
                        'Definition',
                        <>
                          <code>{approval.fingerprint}</code>{' '}
                          {approval.tool === null ? null : approval.tool.current ? (
                            <Status tone="ok">current</Status>
                          ) : (
                            <Status tone="warn">changed since the request</Status>
                          )}
                        </>,
                      ],
                      ['Arguments digest', <code>{approval.argsDigest}</code>],
                      ['Requested by', <code>{approval.requesterClientId}</code>],
                      ['Requested', <Time value={approval.createdAt} now={now} />],
                      ['Expires', <Time value={approval.expiresAt} now={now} />],
                      ['Decided', approval.decidedAt ? <Time value={approval.decidedAt} now={now} /> : 'not yet'],
                    ]}
                  />
                  {approval.tool?.annotations ? (
                    <>
                      <h3>Annotations (as the upstream declares them)</h3>
                      <pre>{JSON.stringify(approval.tool.annotations, null, 2)}</pre>
                    </>
                  ) : null}
                  <h3>Arguments</h3>
                  {approval.arguments ? (
                    <>
                      <pre>{JSON.stringify(approval.arguments, null, 2)}</pre>
                      {approval.argumentsRedacted ? (
                        <p class="meta">Credential values are hidden; the digest covers the exact values.</p>
                      ) : null}
                    </>
                  ) : (
                    <p class="meta">
                      Not shown: the approval is no longer pending, or the arguments were too large to keep. The digest
                      identifies them.
                    </p>
                  )}
                  {approval.status === 'pending' ? <DecideLink id={approval.id} /> : null}
                </>
              );
            }}
          </Resource>
        </Panel>
      ) : null}
      <Panel title={`${status[0]?.toUpperCase()}${status.slice(1)} approvals`} id="approvals">
        <Resource state={list} now={now} label="approvals">
          {(data) => (
            <>
              <DataTable
                caption={`${status} approvals, newest first`}
                rows={data.items}
                rowKey={(item: ApprovalView) => item.id}
                empty={status === 'pending' ? 'No call is waiting for approval.' : `No ${status} approval.`}
                columns={[
                  {
                    header: 'Target',
                    render: (item) => (
                      <>
                        <code>{item.toolName}</code>
                        <div class="meta">
                          on{' '}
                          <a href={href(`/connections/${segment(item.connectionId)}`)}>
                            {connectionName(item.connectionId)}
                          </a>
                        </div>
                      </>
                    ),
                  },
                  { header: 'Requested by', render: (item) => <code>{item.requesterClientId}</code> },
                  { header: 'Requested', render: (item) => <Time value={item.createdAt} now={now} /> },
                  {
                    header: 'Expires',
                    render: (item) =>
                      item.status === 'pending' && new Date(item.expiresAt).getTime() <= now ? (
                        <Status tone="unknown">expired</Status>
                      ) : (
                        <Time value={item.expiresAt} now={now} />
                      ),
                  },
                  {
                    header: 'Definition and arguments',
                    render: (item) => (
                      <>
                        <code title={item.fingerprint}>{short(item.fingerprint)}</code>
                        <div class="meta">
                          args <code title={item.argsDigest}>{short(item.argsDigest)}</code>
                        </div>
                      </>
                    ),
                  },
                  {
                    header: 'Actions',
                    render: (item) => (
                      <span class="actions">
                        <a href={keep({ approval: item.id, offset: offset ? String(offset) : undefined })}>Details</a>
                        {item.status === 'pending' ? <DecideLink id={item.id} label="Decide" /> : null}
                      </span>
                    ),
                  },
                ]}
              />
              <nav aria-label="Approval pages" class="filters">
                {offset > 0 ? (
                  <a class="button" href={keep({ offset: String(Math.max(0, offset - PAGE_SIZE)) || undefined })}>
                    Previous page
                  </a>
                ) : null}
                {data.nextOffset !== null ? (
                  <a class="button" href={keep({ offset: String(data.nextOffset) })}>
                    Next page
                  </a>
                ) : null}
              </nav>
            </>
          )}
        </Resource>
      </Panel>
    </>
  );
}
