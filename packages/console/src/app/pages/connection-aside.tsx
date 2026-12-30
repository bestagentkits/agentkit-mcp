import type { ConnectionHealth, ConnectionView, PermissionsView } from '@agentkit-mcp/core/console-api';
import { useRef, useState } from 'preact/hooks';
import { KeyValues, Resource, Status, Time } from '../components.js';
import { databaseLink, isManaged } from '../databases.js';
import { useDismiss } from '../dismiss.js';
import { codeLabel, connectionTone, plainSentence, serverStatus } from '../format.js';
import { safeExternalUrl } from '../links.js';
import { href } from '../router.js';
import type { ResourceState } from '../state.js';
import { permissionModeLabel } from './permission-mode.js';

export const AUTH_LABELS: Record<ConnectionView['authType'], string> = {
  none: 'None',
  api_key: 'API key',
  headers: 'Headers',
  oauth: 'OAuth',
  protocol: 'Protocol',
};

export function ConnectionAside({
  connection,
  health,
  permissions,
  now,
  busy,
  quarantining,
  onViews,
  onEnable,
  onQuarantine,
}: {
  connection: ConnectionView;
  health: ResourceState<{ health: ConnectionHealth }>;
  permissions: ResourceState<PermissionsView>;
  now: number;
  busy: boolean;
  quarantining: boolean;
  onViews: (on: boolean) => void;
  onEnable: (enabled: boolean) => void;
  onQuarantine: () => void;
}) {
  // Turning views off cannot be undone here, so the switch asks first.
  const [confirmOff, setConfirmOff] = useState(false);
  const [quarantineOpen, setQuarantineOpen] = useState(false);
  const viewsSwitch = useRef<HTMLInputElement>(null);
  const confirmation = useDismiss<HTMLDivElement>(confirmOff, () => setConfirmOff(false), {
    busy,
    returnTo: () => viewsSwitch.current,
  });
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
            ['Protocol', connection.negotiatedVersion],
            ['Trusts annotations', connection.trustAnnotations ? 'yes' : 'no'],
            ['Auto-approves content', connection.autoApproveContent ? 'yes' : 'no'],
            ['Last error', connection.lastError ? plainSentence(connection.lastError) : 'None'],
            ['Refreshed', <Time value={connection.lastRefreshedAt} now={now} />],
            ['Created', <Time value={connection.createdAt} now={now} />],
          ]}
        />
      </section>
      <section aria-labelledby="health-title">
        <h2 id="health-title">Health</h2>
        <Resource state={health} now={now} label="server health">
          {(data) => (
            <KeyValues
              items={[
                ['Last success', <Time value={data.health.lastSuccessAt} now={now} />],
                ['Last error', data.health.lastErrorAt ? <Time value={data.health.lastErrorAt} now={now} /> : 'None'],
                [
                  'Error',
                  data.health.lastErrorCode ? (
                    <span title={data.health.lastErrorCode}>{codeLabel(data.health.lastErrorCode)}</span>
                  ) : (
                    'None'
                  ),
                ],
                [
                  'OAuth grant',
                  data.health.auth.oauth ? (
                    <>
                      {data.health.auth.oauth.refreshable ? 'refreshable' : 'not refreshable'}, expires{' '}
                      <Time value={data.health.auth.oauth.expiresAt} now={now} exact />
                    </>
                  ) : data.health.auth.type === 'oauth' ? null : (
                    'not used'
                  ),
                ],
                ['Next step', data.health.hint ?? 'none needed'],
              ]}
            />
          )}
        </Resource>
      </section>
      <section aria-labelledby="server-mode-title">
        <h2 id="server-mode-title">Permission mode</h2>
        <Resource state={permissions} now={now} label="your permission mode">
          {(data) => {
            const settings = safeExternalUrl(data.settingsUrl);
            return (
              <p class="meta">
                {permissionModeLabel(data.mode).text}. You can make a tool stricter here. To let one run without asking,{' '}
                {settings ? (
                  <a href={settings} target="_blank" rel="noopener noreferrer">
                    open your account page
                  </a>
                ) : (
                  <a href={href('/settings/permission')}>see Permission mode</a>
                )}
                .
              </p>
            );
          }}
        </Resource>
      </section>
      <section aria-labelledby="views-title">
        <div class="setting">
          <div>
            <h2 id="views-title">MCP Apps views</h2>
            <p class="meta">Show this server’s own views in chat.</p>
          </div>
          <input
            ref={viewsSwitch}
            type="checkbox"
            role="switch"
            class="switch"
            aria-labelledby="views-title"
            aria-describedby="views-warning views-help"
            checked={connection.appsFederation}
            aria-checked={connection.appsFederation}
            disabled={busy || !connection.appsFederation}
            onChange={(event) => {
              event.currentTarget.checked = connection.appsFederation;
              setConfirmOff(true);
            }}
          />
        </div>
        {connection.appsFederation ? (
          <p class="views-warning" id="views-warning">
            Turning this off quarantines the tools that link a view until you approve them again, and the console cannot
            turn it back on.
          </p>
        ) : null}
        {confirmOff && connection.appsFederation ? (
          <div class="actions" ref={confirmation}>
            <button
              type="button"
              class="danger"
              disabled={busy}
              onClick={() => {
                setConfirmOff(false);
                onViews(false);
              }}
            >
              Turn views off
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirmOff(false);
                viewsSwitch.current?.focus();
              }}
            >
              Keep them on
            </button>
          </div>
        ) : null}
        <details>
          <summary>What this changes</summary>
          <p class="meta" id="views-help">
            Lets a qualified host show this server's MCP Apps views, only while the operator turned on federation for
            the instance. The console can turn this off; turning it on vouches for the server, so do that with the
            management API or the ak CLI, signed in directly. Either change alters the fingerprint of each tool that
            links a view or is model-only, so those tools wait for your approval once.
          </p>
        </details>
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
