import type {
  DeviceGrantView,
  SubscriptionAccountUsage,
  SubscriptionBindingView,
  SubscriptionGrantView,
  SubscriptionIntentView,
} from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import {
  ChangeOutcome,
  DataTable,
  type InputEvent,
  Panel,
  RefreshButton,
  Status,
  Time,
  useNow,
} from '../components.js';
import { outageOf, Section } from '../outage.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import {
  accountTitle,
  deciderBlock,
  groupsOf,
  initialChoice,
  intentTone,
  listedIntentStatus,
  lowestRemaining,
  MANAGE_SUBSCRIPTIONS,
  newestObservation,
} from '../subscriptions.js';
import { allAccounts } from './subscription-decision.js';
import { AlertsPanel, HistorySettingsPanel } from './subscription-history.js';
import { bindingTone, ConfirmDestructive, DeciderNotice, Pager, Remaining } from './subscription-parts.js';

/** Accounts per page of the overview: the gateway's own cap for a usage page. */
export const ACCOUNTS_PAGE = 10;

const offsetOf = (query: URLSearchParams) => {
  const text = query.get('offset') ?? '';
  return /^\d{1,6}$/.test(text) ? Number(text) : 0;
};

/**
 * Whether this gateway serves subscriptions; undefined until that is known. A capability document
 * that cannot be read leaves it to the routes to answer.
 */
function useSubscriptionsServed(): boolean | undefined {
  const { client, capabilities } = useConsole();
  const own = useResource(capabilities ? null : () => client.get('GET /capabilities'), [!capabilities]);
  const document = capabilities ?? (own.result?.ok ? own.result.data : undefined);
  if (document) return document.auth.scopesSupported.includes(MANAGE_SUBSCRIPTIONS);
  return own.result ? true : undefined;
}

/** The owner's subscriptions: decisions waiting, accounts with quota, devices and client grants. */
export function SubscriptionsPage({ query, devicesOnly = false }: { query: URLSearchParams; devicesOnly?: boolean }) {
  const { client, session } = useConsole();
  const now = useNow();
  const served = useSubscriptionsServed();
  // An instance with subscriptions off answers none of these routes, so none is asked.
  const allowed = served === true && deciderBlock(session.scopes) === null;
  const offset = offsetOf(query);
  const usage = useResource(
    allowed ? () => client.get('GET /subscriptions/owner/usage', {}, { limit: ACCOUNTS_PAGE, offset }) : null,
    [allowed, offset],
    60_000,
  );
  const intents = useResource(
    allowed ? () => client.get('GET /subscriptions/owner/intents', {}, { limit: 50 }) : null,
    [allowed],
    60_000,
  );
  const pairings = useResource(
    allowed ? () => client.get('GET /subscriptions/devices/pairings', {}, { status: 'pending', limit: 50 }) : null,
    [allowed],
    60_000,
  );
  const [pairedOffset, setPairedOffset] = useState(0);
  const paired = useResource(
    allowed
      ? () =>
          client.get(
            'GET /subscriptions/devices/pairings',
            {},
            { status: 'active', limit: PAIRED_PAGE, offset: pairedOffset },
          )
      : null,
    [allowed, pairedOffset],
  );
  const bindings = useResource(
    allowed ? () => client.get('GET /subscriptions/owner/bindings', {}, { limit: 100 }) : null,
    [allowed],
  );
  const grants = useResource(allowed ? () => client.get('GET /subscriptions/owner/grants', {}, { limit: 100 }) : null, [
    allowed,
  ]);
  const [alertsKey, setAlertsKey] = useState(0);
  const reloadAll = () => {
    for (const resource of [usage, intents, pairings, paired, bindings, grants]) resource.reload();
    setAlertsKey((key) => key + 1);
  };

  const reads = [usage, intents, pairings, paired, bindings, grants];
  const outage = outageOf(reads, () => setAlertsKey((key) => key + 1));
  const off =
    served === false || reads.some(({ result }) => result && !result.ok && result.code === 'subscriptions_disabled');
  const title = <h1>{devicesOnly ? 'Devices' : 'Accounts'}</h1>;
  if (off) {
    return (
      <>
        <div class="panel-head">{title}</div>
        <div class="notice notice-warn" role="status">
          <strong>Subscriptions are not turned on for this gateway.</strong>
          <span>Accounts, devices and client access appear here once they are.</span>
          <details class="meta">
            <summary>Details</summary>
            Setting: <code>SUBSCRIPTIONS_ENABLED=true</code>
          </details>
        </div>
      </>
    );
  }
  return (
    <>
      <div class="panel-head">
        {title}
        {allowed ? <RefreshButton busy={usage.loading} onClick={reloadAll} /> : null}
      </div>
      <div class="settings-column flat titled-by-page">
        <p class="meta">
          Your connected subscriptions and their quota, the devices that report them and the clients you shared them
          with. Figures are the last readings your devices sent; the console never asks a provider directly. Each
          section loads on its own, so one that fails leaves the others readable.
        </p>
        <DeciderNotice scopes={session.scopes} />
        {outage.notices}
        {allowed ? (
          <>
            <Panel title="Waiting for your decision" id="decisions">
              <Section outage={outage} state={intents} now={now} label="access requests">
                {(data) => <IntentTable intents={data.intents} now={now} />}
              </Section>
              <Section outage={outage} state={pairings} now={now} label="device pairings">
                {(data) => <PairingTable pairings={data.items} now={now} />}
              </Section>
            </Panel>
            {outage.active ? null : <AlertsPanel now={now} reloadKey={alertsKey} />}
            {!devicesOnly && (
              <Panel title="Accounts" id="accounts">
                <Section outage={outage} state={usage} now={now} label="accounts">
                  {(data) => (
                    <>
                      <AccountTable accounts={data.accounts} now={now} />
                      <p class="meta">
                        A window reads stale after {data.maxAgeSeconds} seconds without a new reading. Unknown is never
                        zero or unlimited.
                      </p>
                      <Pager
                        offset={offset}
                        nextOffset={data.nextOffset}
                        pageSize={ACCOUNTS_PAGE}
                        link={(next) => href('/subscriptions', { offset: next ? String(next) : undefined })}
                      />
                    </>
                  )}
                </Section>
              </Panel>
            )}
            <Panel title="Devices" id="devices">
              <Section outage={outage} state={bindings} now={now} label="devices">
                {(data) => (
                  <DeviceTable
                    bindings={data.bindings}
                    accounts={usage.last?.data.accounts ?? []}
                    now={now}
                    onChanged={() => {
                      bindings.reload();
                      usage.reload();
                    }}
                  />
                )}
              </Section>
              <Section outage={outage} state={paired} now={now} label="paired devices">
                {(data) => (
                  <>
                    <ActivePairingTable pairings={data.items} now={now} onChanged={paired.reload} />
                    {pairedOffset > 0 || data.nextOffset !== null ? (
                      <nav class="actions" aria-label="Paired device pages">
                        {pairedOffset > 0 ? (
                          <button
                            type="button"
                            onClick={() => setPairedOffset(Math.max(0, pairedOffset - PAIRED_PAGE))}
                          >
                            Previous devices
                          </button>
                        ) : null}
                        {data.nextOffset !== null ? (
                          <button type="button" onClick={() => setPairedOffset(data.nextOffset ?? 0)}>
                            More devices
                          </button>
                        ) : null}
                      </nav>
                    ) : null}
                  </>
                )}
              </Section>
            </Panel>
            {!devicesOnly && (
              <>
                <Panel title="Clients with access" id="grants">
                  <Section outage={outage} state={grants} now={now} label="grants">
                    {(data) => (
                      <GrantTable
                        grants={data.grants}
                        accounts={usage.last?.data.accounts ?? []}
                        now={now}
                        onChanged={grants.reload}
                      />
                    )}
                  </Section>
                </Panel>
                {outage.active ? null : <HistorySettingsPanel onChanged={() => setAlertsKey((key) => key + 1)} />}
              </>
            )}
          </>
        ) : null}
      </div>
    </>
  );
}

function IntentTable({ intents, now }: { intents: readonly SubscriptionIntentView[]; now: number }) {
  return (
    <DataTable
      caption="Access requests from clients"
      columns={[
        {
          header: 'Request',
          render: (intent) => (
            <a href={href(`/subscriptions/intents/${segment(intent.id)}`)}>
              {intent.kind === 'disconnect' ? 'Disconnect' : intent.kind === 'connect' ? 'Connect' : 'Access'}{' '}
              {intent.provider}
            </a>
          ),
        },
        { header: 'Client', render: (intent) => <code>{intent.clientId}</code> },
        { header: 'Access', render: (intent) => (intent.access.length > 0 ? intent.access.join(', ') : 'none') },
        {
          header: 'Status',
          render: (intent) => {
            const status = listedIntentStatus(intent, now);
            return <Status tone={intentTone(status)}>{status}</Status>;
          },
        },
        {
          header: 'Expires',
          render: (intent) =>
            listedIntentStatus(intent, now) === 'unfinished' ? (
              <a href={href(`/subscriptions/intents/${segment(intent.id)}`)}>Finish disconnect</a>
            ) : (
              <Time value={intent.expiresAt} now={now} exact />
            ),
        },
      ]}
      rows={intents}
      rowKey={(intent) => intent.id}
      empty="No client is waiting for an access decision."
    />
  );
}

function PairingTable({ pairings, now }: { pairings: readonly DeviceGrantView[]; now: number }) {
  return (
    <DataTable
      caption="Devices waiting for you"
      columns={[
        {
          header: 'Device',
          render: (grant) => (
            <a href={href(`/subscriptions/pairings/${segment(grant.id)}`)}>
              <code>{grant.deviceId}</code>
            </a>
          ),
        },
        { header: 'Provider', render: (grant) => `${grant.provider} via ${grant.integration}` },
        { header: 'Signed in with', render: (grant) => <code>{grant.clientId}</code> },
        { header: 'Expires', render: (grant) => <Time value={grant.expiresAt} now={now} exact /> },
      ]}
      rows={pairings}
      rowKey={(grant) => grant.id}
      empty="No device is waiting for you. A device you connect with the AgentKit CLI starts reporting on its own; it waits here only when it cannot tell which of your subscriptions it reports for, when you unlinked it, or when another app already reports for it."
    />
  );
}

/** Active device pairings, each revocable behind a confirmation, so none needs a direct link. */
function ActivePairingTable({
  pairings,
  now,
  onChanged,
}: {
  pairings: readonly DeviceGrantView[];
  now: number;
  onChanged: () => void;
}) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  const revoke = async (grant: DeviceGrantView) => {
    const result = await change.run(`Revoke pairing of ${grant.deviceId}`, () =>
      client.del('DELETE /subscriptions/devices/pairings/{id}', { id: grant.id }),
    );
    if (result?.ok) onChanged();
  };
  return (
    <>
      <DataTable
        caption="Paired devices"
        columns={[
          {
            header: 'Device',
            render: (grant) => (
              <a href={href(`/subscriptions/pairings/${segment(grant.id)}`)}>
                <code>{grant.deviceId}</code>
              </a>
            ),
          },
          { header: 'Provider', render: (grant) => `${grant.provider} via ${grant.integration}` },
          { header: 'Last seen', render: (grant) => <Time value={grant.lastSeenAt} now={now} /> },
          {
            header: 'Revoke',
            render: (grant) => (
              <ConfirmDestructive
                label={`Revoke pairing of ${grant.deviceId}`}
                busy={change.busy !== null}
                consequences={
                  <p>
                    The device can no longer send readings. Figures it sent stay until they age out; pair it again to
                    resume.
                  </p>
                }
                onConfirm={() => revoke(grant)}
              />
            ),
          },
        ]}
        rows={pairings}
        rowKey={(grant) => grant.id}
        empty="No device is paired."
      />
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={() => 'Pairing revoked.'} />
      ) : null}
    </>
  );
}

function AccountTable({ accounts, now }: { accounts: readonly SubscriptionAccountUsage[]; now: number }) {
  return (
    <DataTable
      caption="Your subscription accounts"
      columns={[
        {
          header: 'Account',
          render: (usage) => (
            <a href={href(`/subscriptions/accounts/${segment(usage.account.id)}`)}>{accountTitle(usage.account)}</a>
          ),
        },
        { header: 'Plan', render: (usage) => usage.account.plan ?? 'unknown' },
        { header: 'Groups', render: (usage) => groupsOf(usage).join(', ') || 'none reported' },
        {
          header: 'Devices',
          render: (usage) => Math.max(0, ...usage.pools.map((pool) => pool.reporters)),
          numeric: true,
        },
        {
          header: 'Lowest remaining',
          render: (usage) => {
            const lowest = lowestRemaining(usage);
            return <Remaining percent={lowest?.percent ?? null} freshness={lowest?.freshness ?? 'expired'} />;
          },
        },
        { header: 'Last reading', render: (usage) => <Time value={newestObservation(usage)} now={now} /> },
      ]}
      rows={accounts}
      rowKey={(usage) => usage.account.id}
      empty="No subscription is connected yet. Run ak subscriptions connect on a device with the AgentKit CLI; it appears here once it sends its first reading."
    />
  );
}

/**
 * Every device binding, with explicit linking: a binding that is not linked (the owner unlinked it,
 * its account was deleted, or its device disconnected and left it pending) can be linked to one of
 * the owner's accounts of its provider again.
 */
function DeviceTable({
  bindings,
  accounts,
  now,
  onChanged,
}: {
  bindings: readonly SubscriptionBindingView[];
  accounts: readonly SubscriptionAccountUsage[];
  now: number;
  onChanged: () => void;
}) {
  const names = new Map(accounts.map((usage) => [usage.account.id, accountTitle(usage.account)]));
  return (
    <DataTable
      caption="Devices and sources"
      columns={[
        { header: 'Device', render: (binding) => <code>{binding.deviceId}</code> },
        { header: 'Provider', render: (binding) => `${binding.provider} via ${binding.integration}` },
        {
          header: 'Account',
          render: (binding) =>
            binding.accountId ? (
              <a href={href(`/subscriptions/accounts/${segment(binding.accountId)}`)}>
                {names.get(binding.accountId) ?? binding.accountId}
              </a>
            ) : (
              <span class="meta">not linked</span>
            ),
        },
        { header: 'Status', render: (binding) => <Status tone={bindingTone(binding.status)}>{binding.status}</Status> },
        { header: 'Last reading', render: (binding) => <Time value={binding.lastObservedAt} now={now} /> },
        {
          header: 'Link',
          render: (binding) =>
            binding.status === 'linked' ? (
              <span class="meta">linked</span>
            ) : (
              <LinkControl binding={binding} onChanged={onChanged} />
            ),
        },
      ]}
      rows={bindings}
      rowKey={(binding) => binding.id}
      empty="No device reports a subscription yet."
    />
  );
}

/** Paired devices shown per page on the overview. */
const PAIRED_PAGE = 50;

/** Link (or reconnect) one binding to an account of its provider, chosen explicitly. */
export function LinkControl({ binding, onChanged }: { binding: SubscriptionBindingView; onChanged: () => void }) {
  const { client } = useConsole();
  const change = useChange();
  // Every account of the binding's provider, not only the ones on the current usage page.
  const accounts = useResource(() => allAccounts(client, binding.provider), [binding.provider]);
  const choices = accounts.last?.data.accounts ?? [];
  const [picked, setChosen] = useState('');
  // The only account is chosen for the person; with more, they choose before Link is enabled.
  const chosen = picked || initialChoice(choices.map((account) => account.id));
  if (!accounts.last) {
    return accounts.result && !accounts.result.ok ? (
      <span class="meta">Could not load {binding.provider} accounts. Reload the page to try again.</span>
    ) : (
      <span class="meta">Loading accounts…</span>
    );
  }
  if (choices.length === 0) {
    return <span class="meta">No {binding.provider} account to link to.</span>;
  }
  const id = `link-${binding.id}`;
  return (
    <div class="actions">
      <label class="visually-hidden" for={id}>
        Account to link device {binding.deviceId} to
      </label>
      <select id={id} value={chosen} onChange={(event: InputEvent) => setChosen(event.currentTarget.value)}>
        {chosen ? null : <option value="">Choose an account</option>}
        {choices.map((account) => (
          <option key={account.id} value={account.id}>
            {accountTitle(account)}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={change.busy !== null || !chosen}
        aria-busy={change.busy !== null}
        onClick={async () => {
          const result = await change.run('Link device', () =>
            client.post(
              'POST /subscriptions/owner/bindings/{bindingId}/link',
              { bindingId: binding.id },
              { accountId: chosen, expectedGeneration: binding.generation },
            ),
          );
          if (result?.ok) onChanged();
        }}
      >
        {binding.status === 'unlinked' ? 'Reconnect' : 'Link'}
      </button>
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={() => 'Linked.'} />
      ) : null}
    </div>
  );
}

/** Grant review: every active grant, with revocation of one grant or of every grant of a client. */
export function GrantTable({
  grants,
  accounts,
  now,
  onChanged,
}: {
  grants: readonly SubscriptionGrantView[];
  accounts: readonly SubscriptionAccountUsage[];
  now: number;
  onChanged: () => void;
}) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  const names = new Map(accounts.map((usage) => [usage.account.id, accountTitle(usage.account)]));
  const clients = [...new Set(grants.map((grant) => grant.clientId))];
  const revokeGrant = async (grant: SubscriptionGrantView) => {
    const result = await change.run(`Revoke ${grant.access} of ${grant.clientId}`, () =>
      client.post('POST /subscriptions/owner/grants/{grantId}/revoke', { grantId: grant.id }, {}),
    );
    if (result?.ok) onChanged();
  };
  const revokeClient = async (clientId: string) => {
    const result = await change.run(`Revoke every grant of ${clientId}`, () =>
      client.post('POST /subscriptions/owner/clients/revoke', {}, { clientId }),
    );
    if (result?.ok) onChanged();
  };
  return (
    <>
      <DataTable
        caption="Active grants"
        columns={[
          { header: 'Client', render: (grant) => <code>{grant.clientId}</code> },
          {
            header: 'Account',
            render: (grant) => (
              <a href={href(`/subscriptions/accounts/${segment(grant.accountId)}`)}>
                {names.get(grant.accountId) ?? grant.accountId}
              </a>
            ),
          },
          { header: 'Access', render: (grant) => grant.access },
          { header: 'Since', render: (grant) => <Time value={grant.createdAt} now={now} /> },
          {
            header: 'Revoke',
            render: (grant) => (
              <button
                type="button"
                disabled={change.busy !== null}
                onClick={() => revokeGrant(grant)}
                aria-label={`Revoke ${grant.access} access of ${grant.clientId}`}
              >
                Revoke
              </button>
            ),
          },
        ]}
        rows={grants}
        rowKey={(grant) => grant.id}
        empty="No client holds access to your subscriptions."
      />
      {clients.length > 0 ? (
        <div class="actions">
          {clients.map((clientId) => (
            <ConfirmDestructive
              key={clientId}
              label={`Revoke every grant of ${clientId}`}
              busy={change.busy !== null}
              consequences={
                <p>
                  <code>{clientId}</code> loses every subscription grant on every account, in every session, at its next
                  call. Other clients keep theirs. It can ask again later.
                </p>
              }
              onConfirm={() => revokeClient(clientId)}
            />
          ))}
        </div>
      ) : null}
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(data) => {
            const count = (data as { revoked?: unknown }).revoked;
            return typeof count === 'number' ? `${count} grants revoked.` : 'Grant revoked.';
          }}
        />
      ) : null}
    </>
  );
}
