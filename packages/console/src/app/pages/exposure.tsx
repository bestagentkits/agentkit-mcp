import type { PolicyList, PolicyView, ProfileEnvelope, ProfileList, ProfileView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient } from '../api.js';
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
import {
  connectionInScope,
  EXPOSURE_MODES,
  type ExposureMode,
  MODE_LABELS,
  policiesFor,
  profileChange,
  type RuleOutcome,
  withPin,
} from '../exposure.js';
import type { Tone } from '../format.js';
import { type ResourceState, useChange, useConsole, useResource } from '../state.js';

export interface OwnerPolicies {
  items: PolicyView[];
  /** Whether `items` is all of them. */
  complete: boolean;
  /** Whether the account runs in Automatic mode, chosen or by preset. */
  automatic: boolean;
}

/** The owner's policies, all pages (the gateway keeps at most 200 per owner), and the account's mode. */
export async function loadPolicies(client: ConsoleClient): Promise<ApiResult<OwnerPolicies>> {
  const permissions = await client.get('GET /permissions', {});
  if (!permissions.ok) return permissions;
  const automatic = permissions.data.mode === 'allow_all';
  const items: PolicyView[] = [];
  let offset: number | null = 0;
  for (let page = 0; page < 2 && offset !== null; page++) {
    const answer: ApiResult<PolicyList> = await client.get('GET /policies', {}, { limit: 100, offset });
    if (!answer.ok) return answer;
    items.push(...answer.data.items);
    offset = answer.data.nextOffset;
    if (offset === null) return { ...answer, data: { items, complete: true, automatic } };
  }
  return { ok: true, data: { items, complete: offset === null, automatic }, status: 200, receivedAt: Date.now() };
}

/** The refusal of a change made on a profile that changed since the person saw it. */
export const staleProfile = (): ApiResult<never> => ({
  ok: false,
  kind: 'error',
  status: 409,
  code: 'conflict',
  message: 'The exposure profile changed since this page read it',
  receivedAt: Date.now(),
});

/**
 * Apply a change to the effective profile from a fresh read, so it starts from what is stored now,
 * and send it with the revision of that read so a write landing in between is refused, not
 * overwritten. A form edit passes `seen`, the profile the person edited: when the fresh read shows a
 * different profile or revision, nothing is sent and the change is refused as a conflict. A pin or
 * unpin applies on top of the fresh read instead, so it needs no `seen`.
 */
export async function changeProfile(
  client: ConsoleClient,
  update: (effective: ProfileView) => { mode?: ExposureMode; hybridLimit?: number; pinned?: string[] },
  seen?: Pick<ProfileView, 'id' | 'revision'>,
): Promise<ApiResult<ProfileEnvelope>> {
  const fresh = await client.get('GET /profiles', {}, { limit: 1 });
  if (!fresh.ok) return fresh;
  const effective = fresh.data.effective;
  if (seen && (seen.id !== effective.id || seen.revision !== effective.revision)) return staleProfile();
  const change = profileChange(effective, update(effective));
  if (change.kind === 'refused') {
    return {
      ok: false,
      kind: 'error',
      status: null,
      code: 'pin_limit',
      message: change.reason,
      receivedAt: Date.now(),
    };
  }
  return change.kind === 'create'
    ? client.post('POST /profiles', {}, change.body)
    : client.patch('PATCH /profiles/{id}', { id: change.id }, change.body);
}

/** Pin or unpin one tool on the effective profile. */
export const pinTool = (client: ConsoleClient, ref: string, pin: boolean) =>
  changeProfile(client, (effective) => ({ pinned: withPin(effective.pinned, ref, pin) }));

export function useProfiles(enabled: boolean) {
  const { client } = useConsole();
  return useResource(enabled ? () => client.get('GET /profiles', {}, { limit: 1 }) : null, [enabled]);
}

export function usePolicies(enabled: boolean) {
  const { client } = useConsole();
  return useResource(enabled ? () => loadPolicies(client) : null, [enabled]);
}

const effectTone = (effect: RuleOutcome['effect']): Tone =>
  effect === 'allow' ? 'ok' : effect === 'deny' ? 'error' : 'warn';

const EFFECT_LABELS: Record<RuleOutcome['effect'], string> = {
  allow: 'allowed',
  deny: 'denied',
  approval_required: 'needs approval',
};

export function OutcomeLine({ label, outcome }: { label: string; outcome: RuleOutcome }) {
  return (
    <div>
      {label}: <Status tone={effectTone(outcome.effect)}>{EFFECT_LABELS[outcome.effect]}</Status>{' '}
      <span class="meta">({outcome.reason})</span>
    </div>
  );
}

/** Whom one of the owner's rules covers, without ids. */
export function ruleTarget({ level, target }: Pick<PolicyView, 'level' | 'target'>): string {
  if (level === 'user') return 'All servers';
  if (level === 'connection') return 'Every tool here';
  if (level === 'environment') return 'One environment of this server';
  return target.slice(target.indexOf('/') + 1);
}

const RULE_ACTIONS: Record<PolicyView['action'], string> = { discover: 'Find', invoke: 'Use' };
const RULE_EFFECTS: Record<PolicyView['effect'], string> = {
  allow: 'Runs',
  approve: 'Asks you first',
  deny: 'Blocked',
};

/** The policies that apply, most specific first. */
export function PolicyTable({ rows, caption }: { rows: readonly PolicyView[]; caption: string }) {
  return (
    <DataTable
      caption={caption}
      rows={rows}
      rowKey={(row) => row.id}
      empty="None of your own rules applies; your permission mode does."
      columns={[
        { header: 'Applies to', render: (row) => ruleTarget(row) },
        { header: 'When an agent wants to', render: (row) => RULE_ACTIONS[row.action] },
        { header: 'Then', render: (row) => RULE_EFFECTS[row.effect] },
      ]}
    />
  );
}

/** The exposure settings of the effective profile: mode, hybrid limit and the pinned tools. */
export function ExposureSettings({ profiles }: { profiles: ResourceState<ProfileList> }) {
  const { client } = useConsole();
  const now = useNow();
  const change = useChange<ProfileEnvelope>();
  const effective = profiles.result?.ok ? profiles.result.data.effective : undefined;
  // Edits are drafts over what the gateway reported; null shows the stored value.
  const [draftMode, setMode] = useState<ExposureMode | null>(null);
  const [draftLimit, setLimit] = useState<string | null>(null);
  const mode = draftMode ?? effective?.mode ?? 'hybrid';
  const limit = draftLimit ?? (effective ? String(effective.hybridLimit) : '');

  const limitValue = /^\d{1,3}$/.test(limit) ? Number(limit) : null;
  const dirty = effective !== undefined && (mode !== effective.mode || limitValue !== effective.hybridLimit);
  const save = async () => {
    if (limitValue === null) return;
    const result = await change.run('Save exposure settings', () =>
      changeProfile(client, () => ({ mode, hybridLimit: limitValue }), effective),
    );
    if (result?.ok) {
      setMode(null);
      setLimit(null);
    }
    if (result) profiles.reload();
  };
  const unpin = async (ref: string) => {
    const result = await change.run(`Unpin ${ref}`, () => pinTool(client, ref, false));
    if (result) profiles.reload();
  };

  return (
    <Panel title="Exposure profile" id="exposure">
      <Resource state={profiles} now={now} label="the exposure profile">
        {(data) => (
          <>
            <KeyValues
              items={[
                [
                  'In use',
                  data.effective.builtIn ? (
                    'the built-in default (no stored profile yet)'
                  ) : (
                    <>
                      your profile <code>{data.effective.name}</code>
                    </>
                  ),
                ],
                ['Mode', MODE_LABELS[data.effective.mode]],
                [
                  'Connections',
                  data.effective.connections === null ? 'all' : `${data.effective.connections.length} chosen`,
                ],
                ['Tools', data.effective.tools === null ? 'all in scope' : `${data.effective.tools.length} allowed`],
              ]}
            />
            <form
              aria-label="Exposure settings"
              class="filters"
              onSubmit={(event) => {
                event.preventDefault();
                save();
              }}
            >
              <label class="field">
                Mode
                <select
                  value={mode}
                  onChange={(event: InputEvent) =>
                    setMode(EXPOSURE_MODES.find((value) => value === event.currentTarget.value) ?? 'hybrid')
                  }
                >
                  {EXPOSURE_MODES.map((value) => (
                    <option key={value} value={value}>
                      {value.replace('_', ' ')}
                    </option>
                  ))}
                </select>
              </label>
              <label class="field">
                Hybrid limit
                <input
                  inputMode="numeric"
                  value={limit}
                  maxLength={3}
                  onInput={(event: InputEvent) => setLimit(event.currentTarget.value)}
                />
              </label>
              <button type="submit" class="primary" disabled={!dirty || limitValue === null || change.busy !== null}>
                {change.busy === 'Save exposure settings' ? 'Saving…' : 'Save'}
              </button>
            </form>
            <p class="meta">
              {MODE_LABELS[mode]}. The hybrid limit caps the pinned tools. API endpoints and database queries are never
              listed one by one; your assistant finds and calls them through the core tools.
              {data.effective.builtIn
                ? ' Saving stores a default profile named "default" with these values; MCP requests use it from then on.'
                : ''}{' '}
              To keep a server away from your agents, open it and press Disable.
            </p>
            <h3>Pinned tools</h3>
            <DataTable
              caption="Tools always listed in hybrid mode"
              rows={data.effective.pinned}
              rowKey={(ref) => ref}
              empty="No tool is pinned. Pin tools from a server’s tool list."
              columns={[
                { header: 'Tool', render: (ref) => <code>{ref}</code> },
                {
                  header: 'Action',
                  render: (ref) => (
                    <button type="button" onClick={() => unpin(ref)} disabled={change.busy !== null}>
                      Unpin
                    </button>
                  ),
                },
              ]}
            />
            {data.effective.mode !== 'hybrid' && data.effective.pinned.length > 0 ? (
              <p class="meta">Pins take effect in hybrid mode only.</p>
            ) : null}
          </>
        )}
      </Resource>
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(data) => (
            <>
              <Status tone="ok">saved</Status> {data.profile.name}: {data.profile.mode}, limit{' '}
              {data.profile.hybridLimit}, {data.profile.pinned.length} pinned.
            </>
          )}
        />
      ) : null}
    </Panel>
  );
}

/**
 * How the effective profile and the owner's rules treat one connection, with the two changes the
 * console makes itself: ask first, or block, for every tool. Loosening is confirmed on the account
 * page, signed in directly.
 */
export function ConnectionExposure({
  connectionId,
  profiles,
  policies,
  settingsUrl,
  busy,
  onTighten,
}: {
  connectionId: string;
  profiles: ResourceState<ProfileList>;
  policies: ResourceState<OwnerPolicies>;
  settingsUrl?: string | null;
  busy?: boolean;
  /** Where the page tightens every tool at once; a page with controls of its own leaves it out. */
  onTighten?: (mode: 'ask' | 'deny') => void;
}) {
  const now = useNow();
  return (
    <Panel title="Exposure and rules" id="exposure">
      <Resource state={profiles} now={now} label="the exposure profile">
        {(data) => {
          const profile = data.effective;
          const inScope = connectionInScope(profile, connectionId);
          return (
            <KeyValues
              items={[
                [
                  'Profile in use',
                  <>
                    {profile.builtIn ? 'built-in default' : <code>{profile.name}</code>},{' '}
                    {profile.mode.replace('_', ' ')}
                  </>,
                ],
                [
                  'This server',
                  inScope ? (
                    <Status tone="ok">in scope</Status>
                  ) : (
                    <Status tone="unknown">left out of your profile: agents do not see its tools</Status>
                  ),
                ],
                ['Pinned here', String(profile.pinned.filter((ref) => ref.startsWith(`${connectionId}/`)).length)],
              ]}
            />
          );
        }}
      </Resource>
      <Resource state={policies} now={now} label="your rules">
        {(data) => (
          <>
            <PolicyTable
              rows={policiesFor(data.items, connectionId)}
              caption="Your rules for this server and its tools"
            />
            {!data.complete ? (
              <p class="meta">You have more rules than the console reads; this list may be incomplete.</p>
            ) : null}
          </>
        )}
      </Resource>
      {onTighten ? (
        <div class="filters">
          <button type="button" disabled={busy} onClick={() => onTighten('ask')}>
            Ask me before every tool here
          </button>
          <button type="button" disabled={busy} onClick={() => onTighten('deny')}>
            Block every tool here
          </button>
        </div>
      ) : null}
      <p class="meta">
        A block wins over asking, and asking wins over running.{' '}
        {settingsUrl ? (
          <>
            To let tools run without asking again, or to remove a rule,{' '}
            <a href={settingsUrl} target="_blank" rel="noopener noreferrer">
              open your account page
            </a>
            .
          </>
        ) : null}
      </p>
    </Panel>
  );
}
