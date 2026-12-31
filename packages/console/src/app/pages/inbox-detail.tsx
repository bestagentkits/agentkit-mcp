import type { PermissionTightenEnvelope } from '@agentkit-mcp/core/console-api';
import { ChangeOutcome, FailureNotice, KeyValues, Resource, Status, Time, useNow } from '../components.js';
import { holds, type Tone } from '../format.js';
import { Icon } from '../icons.js';
import { approvalLink } from '../links.js';
import { href, segment } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useChange, useConsole, useResource } from '../state.js';
import { TightenedNote } from './connection-tools.js';
import { riskImpact } from './risk.js';
import { APP_STOPPED, STOP_APP } from './swarm-parts.js';
import { StartRequest } from './swarm-requests.js';
import { approvalLabel, savedWorkflow } from './waiting-items.js';

export const statusTone = (status: string): Tone =>
  status === 'pending'
    ? 'warn'
    : status === 'approved' || status === 'consumed'
      ? 'ok'
      : status === 'denied'
        ? 'error'
        : 'unknown';

/** A link to the trusted approval page, or an explanation when it cannot be built. */
export function DecideLink({
  id,
  label = 'Decide on the approval page',
  primary = false,
}: {
  id: string;
  label?: string;
  primary?: boolean;
}) {
  const { session } = useConsole();
  const link = approvalLink(session, id);
  if (!link) return <span class="meta">The approval page address is not configured.</span>;
  return (
    <a class={primary ? 'button-primary' : 'button'} href={link} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
}

/** One held call, read on demand: opening it is recorded in the audit log. */
export function CallDetail({ id }: { id: string }) {
  const { client } = useConsole();
  const now = useNow();
  const detail = useResource(() => client.get('GET /approvals/{id}', { id }), [id]);
  const block = useChange<PermissionTightenEnvelope>();
  const blockTool = (connectionId: string, tool: string) =>
    block.run(`Block: ${tool}`, () =>
      client.post('POST /permissions/tighten', {}, { connectionId, tool, mode: 'deny' }),
    );
  return (
    <Resource state={detail} now={now} label="the approval">
      {({ approval }) => {
        const pending = approval.status === 'pending';
        // A workflow an agent asks to save has no server or tool behind it (ADR 0088).
        const workflow = savedWorkflow(approval);
        return (
          <>
            <span class="row-icon warn" aria-hidden="true">
              <Icon name="approvals" />
            </span>
            <h2>
              {approval.requesterClientId} {pending ? 'wants to' : 'asked to'}{' '}
              {workflow === null ? `run ${approval.toolName}` : `save the workflow ${workflow}`}
            </h2>
            {pending && approval.blocked ? (
              <p class="notice notice-warn" role="alert">
                {approval.blocked}
              </p>
            ) : null}
            <p class="inbox-lead">
              {workflow === null && approval.tool ? `${riskImpact(approval.tool.risk)}. ` : ''}
              {!pending || approval.blocked
                ? ''
                : workflow === null
                  ? 'A yes counts for this one call, with exactly these arguments.'
                  : 'A yes saves exactly this definition. Nothing runs now.'}
            </p>
            <KeyValues
              items={[
                ...(pending
                  ? []
                  : [
                      [
                        'Status',
                        <Status tone={statusTone(approval.status)}>
                          {approvalLabel(approval.status, workflow !== null)}
                        </Status>,
                      ] as [string, preact.ComponentChildren],
                    ]),
                workflow !== null
                  ? ['Workflow', <code>{workflow}</code>]
                  : [
                      'Tool',
                      <>
                        <code>{approval.toolName}</code> on{' '}
                        {approval.connectionName ? (
                          <a href={href(`/connections/${segment(approval.connectionId)}`)}>{approval.connectionName}</a>
                        ) : (
                          <span class="meta">a deleted server</span>
                        )}
                      </>,
                    ],
                ['Asked by', approval.requesterClientId],
                [
                  'Asked at',
                  <>
                    <Time value={approval.createdAt} now={now} />, {pending ? 'ends' : 'expiry'}{' '}
                    <Time value={approval.expiresAt} now={now} />
                  </>,
                ],
                ...(workflow !== null
                  ? []
                  : [
                      [
                        'Definition',
                        approval.tool === null ? (
                          <span class="meta">the tool is no longer catalogued</span>
                        ) : approval.tool.current ? (
                          <Status tone="ok">current, unchanged since the request</Status>
                        ) : (
                          <Status tone="warn">changed since the request</Status>
                        ),
                      ] as [string, preact.ComponentChildren],
                    ]),
              ]}
            />
            <details class="inbox-more">
              <summary>{workflow === null ? 'More about this call' : 'More about this change'}</summary>
              <KeyValues
                items={[
                  ['Title', approval.tool?.title],
                  ['Description', approval.tool?.description],
                  ['Impact', approval.tool ? `${riskImpact(approval.tool.risk)} (${approval.tool.risk})` : null],
                  ['Fingerprint', <code>{approval.fingerprint}</code>],
                  ['Arguments digest', <code>{approval.argsDigest}</code>],
                  ['Decided', approval.decidedAt ? <Time value={approval.decidedAt} now={now} /> : 'not yet'],
                ]}
              />
              {approval.tool?.annotations ? (
                <>
                  <h3>Annotations (as the upstream declares them)</h3>
                  <pre>{JSON.stringify(approval.tool.annotations, null, 2)}</pre>
                </>
              ) : null}
            </details>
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
            <p class="inbox-actions">
              {pending ? <DecideLink id={approval.id} primary /> : null}
              {/* Blocking decides nothing about this call: it stops the tool for the calls that follow. */}
              {workflow === null && approval.connectionName ? (
                <button
                  type="button"
                  disabled={block.busy !== null || block.last?.result.ok}
                  onClick={() => blockTool(approval.connectionId, approval.toolName)}
                >
                  Block this tool
                </button>
              ) : null}
              {pending ? (
                <span class="meta">
                  {workflow === null ? 'Tool calls' : 'Changes'} are never decided in this console.
                </span>
              ) : null}
            </p>
            {block.last ? (
              <ChangeOutcome
                label={block.last.label}
                result={block.last.result}
                success={(data) => <TightenedNote label={block.last?.label ?? ''} data={data} />}
              />
            ) : null}
            <p class="meta">
              Opening the details shows the call's arguments, with credential values hidden, and records that you read
              them in the audit log, as the approval page does.
            </p>
          </>
        );
      }}
    </Resource>
  );
}

/**
 * A request to start a run, decided here exactly as on the Sessions page: the same terms, the same
 * answers and the same route. The outcome stays in sight after the request has left the queue.
 */
export function RequestDetail({ id }: { id: string }) {
  const { client } = useConsole();
  const { swarm, swarmApprovals, runs } = useShellData();
  const now = useNow();
  const change = useChange<string>();
  const request = swarmApprovals.last?.data.approvals.find(({ approvalId }) => approvalId === id);
  const act = async (label: string, send: Parameters<typeof change.run>[1]) => {
    if (await change.run(label, send)) {
      swarmApprovals.reload();
      runs.reload();
    }
  };
  const decide = (decision: 'approved' | 'denied') =>
    act(decision === 'approved' ? 'Approve' : 'Decline', async () => {
      const answer = await client.post('POST /swarm/approvals/{approvalId}/decision', { approvalId: id }, { decision });
      const said =
        decision === 'approved'
          ? 'Approved. Tell your agent to go ahead; the run appears under Sessions once it starts.'
          : 'Declined. This request starts nothing. Your agent is told when it asks again.';
      return answer.ok ? { ...answer, data: said } : answer;
    });
  const stopApp = (clientId: string) =>
    act(STOP_APP, async () => {
      const answer = await client.post('POST /swarm/clients/{clientId}/revoke', { clientId });
      return answer.ok ? { ...answer, data: APP_STOPPED } : answer;
    });
  return (
    <>
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={(said) => said} />
      ) : null}
      {swarm && request?.state === 'pending' ? (
        <>
          <span class="row-icon warn" aria-hidden="true">
            <Icon name="swarm" />
          </span>
          <h2>{request.clientId} asks to start a run</h2>
          <p class="inbox-lead">A yes counts for this one run, and your limits stay as they are.</p>
          <ul class="swarm-list swarm-rows">
            <StartRequest
              expanded
              approval={request}
              now={now}
              busy={change.busy !== null}
              onDecide={decide}
              onStopApp={() => stopApp(request.clientId)}
            />
          </ul>
        </>
      ) : change.last ? null : !swarm ? (
        <p class="meta">Swarm is off on this gateway, or this session may not manage it.</p>
      ) : swarmApprovals.result === undefined ? (
        <p class="meta" role="status">
          Loading the request…
        </p>
      ) : !swarmApprovals.result.ok ? (
        <FailureNotice failure={swarmApprovals.result} onRetry={swarmApprovals.reload} />
      ) : (
        <p class="meta">This request is no longer waiting.</p>
      )}
    </>
  );
}

export function About() {
  const { session } = useConsole();
  return (
    <>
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
              <a href={href('/observability/audit')}>Review clients and decisions in Activity</a>
            ) : (
              'Sign in with observability:read to see client activity.'
            )}{' '}
            To withdraw a client grant, revoke it with the authorization provider.
          </li>
        </ul>
      </details>
    </>
  );
}
