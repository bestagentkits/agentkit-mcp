import type { ConnectionView } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { KeyValues, Panel, Time } from '../components.js';
import { useDismiss } from '../dismiss.js';

/**
 * Turning a server's own views off; turning them on vouches for the server and is not replayed by
 * the console, so an off switch stays off here.
 */
function ViewsPanel({
  connection,
  busy,
  onViews,
}: {
  connection: ConnectionView;
  busy: boolean;
  onViews: (on: boolean) => void;
}) {
  // Turning views off cannot be undone here, so the switch asks first.
  const [confirmOff, setConfirmOff] = useState(false);
  const viewsSwitch = useRef<HTMLInputElement>(null);
  const confirmation = useDismiss<HTMLDivElement>(confirmOff, () => setConfirmOff(false), {
    busy,
    returnTo: () => viewsSwitch.current,
  });
  return (
    <Panel title="Server views in chat" id="views">
      {connection.appsFederation ? (
        <>
          <div class="setting">
            <p class="meta" id="views-label">
              MCP Apps views: this server may show its own screens in chat (experimental). A screen can ask to use tools
              of this server and of your other servers that show screens; your approval rules still apply.
            </p>
            <input
              ref={viewsSwitch}
              type="checkbox"
              role="switch"
              class="switch"
              aria-labelledby="views-label"
              aria-describedby="views-warning"
              checked
              aria-checked="true"
              disabled={busy}
              onChange={(event) => {
                event.currentTarget.checked = true;
                setConfirmOff(true);
              }}
            />
          </div>
          <p class="views-warning" id="views-warning">
            Turning this off holds the tools that show a view until you approve them again, and it cannot be turned back
            on here.
          </p>
          {confirmOff ? (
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
        </>
      ) : (
        <p class="meta">
          Off. Showing a server’s own screens in chat (MCP Apps views) is experimental and cannot be switched on from
          this console. Your tools work without it.
        </p>
      )}
    </Panel>
  );
}

/** What most people never need on a server's page: exposure, pins, protocol facts and views. */
export function ServerAdvanced({
  connection,
  now,
  busy,
  onViews,
  children,
}: {
  connection: ConnectionView;
  now: number;
  busy: boolean;
  onViews: (on: boolean) => void;
  children: ComponentChildren;
}) {
  return (
    <details class="server-advanced">
      <summary>Advanced</summary>
      {children}
      <Panel title="Technical details" id="technical">
        <KeyValues
          items={[
            ['Protocol version', connection.negotiatedVersion],
            ['Trusts annotations', connection.trustAnnotations ? 'yes' : 'no'],
            ['Approves new content by itself', connection.autoApproveContent ? 'yes' : 'no'],
            ['Added', <Time value={connection.createdAt} now={now} />],
          ]}
        />
      </Panel>
      {connection.kind === 'database' ? null : <ViewsPanel connection={connection} busy={busy} onViews={onViews} />}
    </details>
  );
}
