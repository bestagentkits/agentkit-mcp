import type { PermissionsView, PermissionTightenEnvelope } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import {
  ChangeOutcome,
  DataTable,
  type InputEvent,
  KeyValues,
  Panel,
  Resource,
  Status,
  useNow,
} from '../components.js';
import type { Tone } from '../format.js';
import { safeExternalUrl } from '../links.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';

type Override = PermissionsView['overrides'][number];

/** The account mode as a person reads it. */
export function permissionModeLabel(mode: PermissionsView['mode']): { text: string; tone: Tone; detail: string } {
  switch (mode) {
    case 'allow_all':
      return {
        text: 'Automatic',
        tone: 'ok',
        detail:
          'Every tool of your servers runs without an approval prompt, unless an override below asks or denies. Disabled, quarantined and changed tools stay blocked, and every call is still audited.',
      };
    case 'default':
      return {
        text: 'Review risky actions',
        tone: 'ok',
        detail:
          'Read-only tools run directly; every other call waits for a person to approve it, unless an override or a REST environment below is set to auto.',
      };
    default:
      return {
        text: 'Custom',
        tone: 'unknown',
        detail: 'Account-wide rules of your own apply. See the policies below each connection.',
      };
  }
}

const OVERRIDE_LABELS: Record<Override['mode'], string> = {
  auto: 'Runs',
  ask: 'Asks first',
  deny: 'Blocked',
  inherit: 'Follows the mode',
};

const OVERRIDE_TONES: Record<Override['mode'], Tone> = { auto: 'warn', ask: 'ok', deny: 'error', inherit: 'unknown' };

/** What the console itself may change: only what makes calls ask more or be refused. */
type Tightening = { mode: 'default' } | { connectionId: string; tool?: string; mode: 'ask' | 'deny' };

/** The label of the button that chooses review, or null when the owner already chose it or rules of their own. */
export function reviewAction({
  mode,
  source,
  upcoming,
}: Pick<PermissionsView, 'mode' | 'source' | 'upcoming'>): string | null {
  if (mode === 'allow_all') return 'Review risky actions instead';
  return upcoming !== null || (mode === 'default' && source === 'preset') ? 'Keep reviewing risky actions' : null;
}

/** The stricter modes an override can be changed to here. */
export function stricterModes(mode: Override['mode']): ('ask' | 'deny')[] {
  if (mode === 'deny') return [];
  return mode === 'ask' ? ['deny'] : ['ask', 'deny'];
}

const TIGHTEN_LABELS = { ask: 'Always ask', deny: 'Block' } as const;

/**
 * The owner's permission mode with its connection and tool overrides. Here a person can only make
 * calls ask more or block them, through the one route the console proxy replays for it, which never
 * loosens. Whatever lets calls run without asking is chosen on the account page, so a script in this
 * page cannot lift a control.
 */
export function PermissionModePanel({
  connections,
  compact = false,
}: {
  connections: ReadonlyMap<string, string>;
  /** One line for a page about something else: the mode, the one tightening, and the way to the rest. */
  compact?: boolean;
}) {
  const { client } = useConsole();
  const now = useNow();
  const permissions = useResource(() => client.get('GET /permissions', {}), []);
  const change = useChange<PermissionTightenEnvelope>();
  const [picked, setPicked] = useState('');
  const connectionName = (id: string) => connections.get(id) ?? id;
  const target = connections.has(picked) ? picked : '';
  const tighten = async (label: string, body: Tightening) => {
    const result = await change.run(label, () => client.post('POST /permissions/tighten', {}, body));
    if (result?.ok) permissions.reload();
  };
  const busy = change.busy !== null;
  return (
    <Panel title="Permission mode" id="permission-mode">
      {change.last && (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(data) =>
            data.changed
              ? 'Saved. It applies from the next call.'
              : 'Nothing to change: that, or a stricter rule, is already in place.'
          }
        />
      )}
      <Resource state={permissions} now={now} label="your permission mode">
        {(data) => {
          const label = permissionModeLabel(data.mode);
          const review = reviewAction(data);
          const settings = safeExternalUrl(data.settingsUrl);
          if (compact) {
            return (
              <div class="permission-line">
                <p>
                  <strong>{label.text}.</strong> {label.detail.split('. ')[0]?.replace(/\.$/, '')}.
                  {data.upcoming ? ' A change to Automatic is coming.' : ''}
                </p>
                {review && (
                  <button type="button" disabled={busy} onClick={() => tighten(review, { mode: 'default' })}>
                    {review}
                  </button>
                )}
                <a href={href('/settings/permission')}>All permission settings</a>
              </div>
            );
          }
          return (
            <>
              <KeyValues items={[['Mode', <Status tone={label.tone}>{label.text}</Status>]]} />
              <p class="meta">{label.detail}</p>
              {data.source === 'preset' && <p class="meta">You have not chosen a mode; this is the preset.</p>}
              {data.upcoming && (
                <p>
                  {data.upcoming.at === null
                    ? 'This account will switch to Automatic. Your next held call announces it a day ahead. '
                    : `This account switches to Automatic on ${new Date(data.upcoming.at).toLocaleString()}. `}
                  Choose a mode to decide now.
                </p>
              )}
              <div class="filters">
                {review && (
                  <button type="button" disabled={busy} onClick={() => tighten(review, { mode: 'default' })}>
                    {review}
                  </button>
                )}
                {settings && (
                  <a class="button" href={settings} target="_blank" rel="noopener noreferrer">
                    {data.mode === 'default' ? 'Switch to Automatic on your account page' : 'Open your account page'}
                  </a>
                )}
              </div>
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
                    render: (item) => <Status tone={OVERRIDE_TONES[item.mode]}>{OVERRIDE_LABELS[item.mode]}</Status>,
                  },
                  {
                    header: 'Actions',
                    render: (item) => {
                      const name = `${item.tool ?? 'every tool'} on ${connectionName(item.connectionId)}`;
                      return (
                        <span class="actions">
                          {stricterModes(item.mode).map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              disabled={busy}
                              aria-label={`${TIGHTEN_LABELS[mode]}: ${name}`}
                              onClick={() =>
                                tighten(`${TIGHTEN_LABELS[mode]}: ${name}`, {
                                  connectionId: item.connectionId,
                                  ...(item.tool === null ? {} : { tool: item.tool }),
                                  mode,
                                })
                              }
                            >
                              {TIGHTEN_LABELS[mode]}
                            </button>
                          ))}
                        </span>
                      );
                    },
                  },
                ]}
              />
              {data.autoEnvironments.length > 0 && (
                <p>
                  Calls in {data.autoEnvironments.length === 1 ? 'an environment' : 'environments'} set to auto run
                  without asking:{' '}
                  {[...new Set(data.autoEnvironments.map((item) => item.connectionId))].map((id, index) => (
                    <span key={id}>
                      {index > 0 ? ', ' : ''}
                      <a href={href(`/connections/${segment(id)}`)}>{connectionName(id)}</a>
                    </span>
                  ))}
                  .
                </p>
              )}
              {connections.size > 0 && (
                <div class="filters">
                  <label class="field">
                    Every tool of
                    <select value={target} onChange={(event: InputEvent) => setPicked(event.currentTarget.value)}>
                      <option value="">Choose a server</option>
                      {[...connections].map(([id, name]) => (
                        <option key={id} value={id}>
                          {name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {(['ask', 'deny'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      disabled={busy || target === ''}
                      aria-label={
                        target === '' ? undefined : `${TIGHTEN_LABELS[mode]}: every tool on ${connectionName(target)}`
                      }
                      onClick={() =>
                        tighten(`${TIGHTEN_LABELS[mode]}: every tool on ${connectionName(target)}`, {
                          connectionId: target,
                          mode,
                        })
                      }
                    >
                      {TIGHTEN_LABELS[mode]}
                    </button>
                  ))}
                </div>
              )}
              <p class="meta">
                {settings ? (
                  <>
                    Letting calls run without asking, or removing an override, is confirmed on{' '}
                    <a href={settings} target="_blank" rel="noopener noreferrer">
                      your account page
                    </a>
                    , signed in directly.
                  </>
                ) : (
                  'This gateway has no account page, so the console only makes things stricter.'
                )}{' '}
                In a chat, ask your agent to “ask me before anything risky”.
              </p>
              {settings ? null : (
                <details class="meta">
                  <summary>Details</summary>
                  Loosening takes a person signed in directly: <code>PUT /api/v1/permissions</code> or{' '}
                  <code>PUT /api/v1/permissions/overrides</code>.
                </details>
              )}
            </>
          );
        }}
      </Resource>
    </Panel>
  );
}
