import type { PermissionsView } from '@agentkit-mcp/core/console-api';
import { DataTable, KeyValues, Panel, Resource, Status, useNow } from '../components.js';
import type { Tone } from '../format.js';
import { href, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';

type Override = PermissionsView['overrides'][number];

/** The account mode as a person reads it. */
export function permissionModeLabel(mode: PermissionsView['mode']): { text: string; tone: Tone; detail: string } {
  switch (mode) {
    case 'allow_all':
      return {
        text: 'Automatic',
        tone: 'ok',
        detail:
          'Every tool of your connections runs without an approval prompt, unless an override below asks or denies. Disabled, quarantined and changed tools stay blocked, and every call is still audited.',
      };
    case 'default':
      return {
        text: 'Review risky actions',
        tone: 'ok',
        detail: 'Read-only tools run directly; every other tool waits for a person to approve the exact call.',
      };
    default:
      return {
        text: 'Custom',
        tone: 'unknown',
        detail: 'Account-wide rules of your own apply. See the policies below each connection.',
      };
  }
}

const OVERRIDE_TONES: Record<Override['mode'], Tone> = { auto: 'warn', ask: 'ok', deny: 'error', inherit: 'unknown' };

/**
 * The owner's permission mode with its connection and tool overrides, read only. Choosing Automatic
 * waives approvals, so like an approval decision it is never made from the console: the console
 * proxy does not replay `PUT /permissions`, and a script in the page cannot lift a control.
 */
export function PermissionModePanel({ connectionName }: { connectionName: (id: string) => string }) {
  const { client } = useConsole();
  const now = useNow();
  const permissions = useResource(() => client.get('GET /permissions', {}), []);
  return (
    <Panel title="Permission mode" id="permission-mode">
      <Resource state={permissions} now={now} label="your permission mode">
        {(data) => {
          const label = permissionModeLabel(data.mode);
          return (
            <>
              <KeyValues items={[['Mode', <Status tone={label.tone}>{label.text}</Status>]]} />
              <p class="meta">{label.detail}</p>
              {data.source === 'preset' && <p class="meta">You have not chosen a mode; this is the preset.</p>}
              {data.upcoming && (
                <p>
                  {data.upcoming.at === null
                    ? 'This account will switch to Automatic. You are told once, with your next held call, a day before. '
                    : `This account switches to Automatic on ${new Date(data.upcoming.at).toLocaleString()}. `}
                  Choose a mode to decide now.
                </p>
              )}
              <DataTable
                caption="Overrides: the most restrictive rule wins (deny, then ask, then auto)"
                rows={data.overrides}
                rowKey={(item: Override) => `${item.level}:${item.connectionId}/${item.tool ?? ''}`}
                empty="No override: the mode applies to every connection."
                columns={[
                  {
                    header: 'Target',
                    render: (item) => (
                      <>
                        {item.tool ? <code>{item.tool}</code> : 'Every tool'}
                        <div class="meta">
                          on{' '}
                          <a href={href(`/connections/${segment(item.connectionId)}`)}>
                            {connectionName(item.connectionId)}
                          </a>
                        </div>
                      </>
                    ),
                  },
                  {
                    header: 'Override',
                    render: (item) => <Status tone={OVERRIDE_TONES[item.mode]}>{item.mode}</Status>,
                  },
                ]}
              />
              <p class="meta">
                Change the mode with <code>PUT /api/v1/permissions</code> (<code>allow_all</code> for Automatic,{' '}
                <code>default</code> for Review risky actions) and overrides with{' '}
                <code>PUT /api/v1/permissions/overrides</code> (<code>inherit</code>, <code>auto</code>,{' '}
                <code>ask</code> or <code>deny</code>), using a management token that cannot invoke tools. Only a person
                signed in directly can choose Automatic.
              </p>
            </>
          );
        }}
      </Resource>
    </Panel>
  );
}
