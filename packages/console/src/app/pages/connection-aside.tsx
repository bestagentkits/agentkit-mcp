import type { ConnectionHealth, ConnectionView } from '@agentkit-mcp/core/console-api';
import { useRef, useState } from 'preact/hooks';
import { KeyValues, Resource, Status, Time } from '../components.js';
import { databaseLink, isManaged } from '../databases.js';
import { useDismiss } from '../dismiss.js';
import { codeLabel, connectionTone, plainSentence, serverStatus } from '../format.js';
import type { ResourceState } from '../state.js';

export const AUTH_LABELS: Record<ConnectionView['authType'], string> = {
  none: 'None',
  api_key: 'API key',
  headers: 'Headers',
  oauth: 'OAuth',
  protocol: 'Protocol',
};

/** What the person does next about a server that is not working, in the console's own words. */
export function nextStep(connection: ConnectionView, errorCode: string | null | undefined): string | null {
  if (!connection.enabled) return 'Press Enable to turn it on.';
  if (connection.status === 'auth_required') {
    return connection.authType === 'oauth' || connection.authType === 'none'
      ? 'Sign in to it with the button on this page.'
      : 'The server refused the key. Replace it under Manage access.';
  }
  if (connection.status === 'connected') return null;
  if (errorCode === 'blocked_destination') {
    return 'This address is not allowed. Disconnect this server and add its public https address.';
  }
  if (connection.status === 'pending') return 'Press Test connection.';
  return 'Check that the server is running, then press Test connection.';
}

export function ConnectionAside({
  connection,
  health,
  now,
  busy,
  quarantining,
  onEnable,
  onQuarantine,
}: {
  connection: ConnectionView;
  health: ResourceState<{ health: ConnectionHealth }>;
  now: number;
  busy: boolean;
  quarantining: boolean;
  onEnable: (enabled: boolean) => void;
  onQuarantine: () => void;
}) {
  const [quarantineOpen, setQuarantineOpen] = useState(false);
  const quarantineSummary = useRef<HTMLElement>(null);
  const quarantine = useDismiss<HTMLDetailsElement>(
    quarantineOpen,
    () => {
      if (quarantine.current) quarantine.current.open = false;
    },
    { busy: quarantining, returnTo: () => quarantineSummary.current },
  );
  return (
    <aside class="aside server-aside" aria-label="About this server">
      <section aria-labelledby="connection-title">
        <h2 id="connection-title">Server</h2>
        <KeyValues
          items={[
            [
              'Status',
              <Status tone={connectionTone(connection.status, connection.enabled)}>{serverStatus(connection)}</Status>,
            ],
            [
              isManaged(connection) ? 'Database' : 'URL',
              isManaged(connection) ? (
                <a href={databaseLink(connection.id)}>Manage connection</a>
              ) : (
                <code>{connection.url}</code>
              ),
            ],
            ['Sign-in', AUTH_LABELS[connection.authType]],
            ['Last error', connection.lastError ? plainSentence(connection.lastError) : 'None'],
            ['Refreshed', <Time value={connection.lastRefreshedAt} now={now} />],
          ]}
        />
      </section>
      <section aria-labelledby="health-title">
        <h2 id="health-title">Health</h2>
        <Resource state={health} now={now} label="server health">
          {(data) => {
            const step = nextStep(connection, data.health.lastErrorCode);
            return (
              <>
                <KeyValues
                  items={[
                    ['Last success', <Time value={data.health.lastSuccessAt} now={now} />],
                    [
                      'Last error',
                      data.health.lastErrorAt ? <Time value={data.health.lastErrorAt} now={now} /> : 'None',
                    ],
                    [
                      'Error',
                      data.health.lastErrorCode ? (
                        <span title={data.health.lastErrorCode}>{codeLabel(data.health.lastErrorCode)}</span>
                      ) : (
                        'None'
                      ),
                    ],
                    ['Next step', step ?? 'none needed'],
                  ]}
                />
                {data.health.lastErrorCode || data.health.auth.oauth || data.health.hint ? (
                  <details>
                    <summary>Details</summary>
                    {data.health.lastErrorCode ? (
                      <p class="meta">
                        Error code: <code>{data.health.lastErrorCode}</code>
                      </p>
                    ) : null}
                    {data.health.auth.oauth ? (
                      <p class="meta">
                        OAuth grant: {data.health.auth.oauth.refreshable ? 'renews itself' : 'cannot renew itself'},
                        expires <Time value={data.health.auth.oauth.expiresAt} now={now} exact />
                      </p>
                    ) : null}
                    {data.health.hint ? <p class="meta">For developers: {data.health.hint}</p> : null}
                  </details>
                ) : null}
              </>
            );
          }}
        </Resource>
      </section>
      <section aria-label="Disable or quarantine">
        <button type="button" onClick={() => onEnable(!connection.enabled)} disabled={busy}>
          {connection.enabled ? 'Disable' : 'Enable'}
        </button>
        <details
          class="quarantine"
          ref={quarantine}
          onToggle={(event) => setQuarantineOpen((event.currentTarget as HTMLDetailsElement).open)}
        >
          <summary ref={quarantineSummary}>Quarantine this server</summary>
          <p class="meta">
            Quarantining holds every tool, resource and prompt of this server back from agents and turns off
            auto-approval of new content. While any of its tools stays held, tools the server lists for the first time
            are held too; once you released every held tool, or when the server had no tools yet, new tools follow the
            instance's approval rule again. Nothing is deleted and the server stays on. Approve each reviewed definition
            to release it; the gateway never releases a definition nobody reviewed. To stop a single tool, quarantine it
            from its detail.
          </p>
          <button type="button" class="danger" onClick={onQuarantine} disabled={busy} aria-busy={quarantining}>
            {quarantining ? 'Quarantining…' : 'Quarantine server'}
          </button>
        </details>
      </section>
    </aside>
  );
}
