import type { OwnerRefreshResult, SubscriptionBindingView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import {
  ChangeOutcome,
  DataTable,
  KeyValues,
  Panel,
  RefreshButton,
  Resource,
  Status,
  Time,
  useNow,
} from '../components.js';
import { href } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { accountTitle, deciderBlock, groupsOf, newestObservation } from '../subscriptions.js';
import { GATEWAY_SOURCE_PROVIDER, GatewaySourcePanel } from './subscription-gateway-source.js';
import { AccountHistoryPanel } from './subscription-history.js';
import { bindingTone, ConfirmDestructive, DeciderNotice, QuotaTables } from './subscription-parts.js';
import { GrantTable } from './subscriptions.js';

/** What a refresh answer means for the person. */
export function refreshMessage(result: OwnerRefreshResult): string {
  const wait = result.retryAfterSeconds ? ` Try again in ${result.retryAfterSeconds} seconds.` : '';
  switch (result.status) {
    case 'requested':
      return 'Your devices were asked for a new reading; reload in a minute to see it.';
    case 'coalesced':
      return `A reading was already asked for or arrived recently; reload in a minute.${wait}`;
    case 'offline':
      return `No device of this account is online, so the figures stay as they are and age to stale.${wait}`;
    case 'rate_limited':
      return `Asked too often while no device answered.${wait}`;
    default:
      return 'No device of this account can be asked for a reading on request.';
  }
}

/** One account: its quota, its devices (unlink, link again) and the clients granted on it. */
export function SubscriptionAccountPage({ id }: { id: string }) {
  const { client, session } = useConsole();
  const now = useNow();
  const allowed = deciderBlock(session.scopes) === null;
  const account = useResource(
    allowed ? () => client.get('GET /subscriptions/owner/accounts/{accountId}', { accountId: id }) : null,
    [allowed, id],
    60_000,
  );
  const actions = useChange<unknown>();
  const [deleted, setDeleted] = useState(false);

  const refresh = () =>
    actions.run('Ask for a new reading', () =>
      client.post('POST /subscriptions/owner/accounts/{accountId}/refresh', { accountId: id }, {}),
    );
  const remove = async () => {
    const result = await actions.run('Delete account', () =>
      client.post('POST /subscriptions/owner/accounts/{accountId}/delete', { accountId: id }, {}),
    );
    if (result?.ok) setDeleted(true);
  };

  if (deleted) {
    return (
      <>
        <div class="panel-head">
          <h1>Account deleted</h1>
        </div>
        <div class="notice" role="status">
          The account, its stored figures and every grant on it are gone; its devices are unlinked. The sign-in on your
          devices is untouched. <a href={href('/subscriptions')}>Back to accounts</a>
        </div>
      </>
    );
  }

  return (
    <>
      <DeciderNotice scopes={session.scopes} />
      {allowed ? (
        <Resource state={account} now={now} label="the account">
          {(data) => {
            const usage = data.usage;
            return (
              <>
                <div class="panel-head">
                  <p class="crumbs">
                    <a href={href('/subscriptions')}>Accounts</a> /
                  </p>
                  <h1>{accountTitle(usage.account)}</h1>
                  <RefreshButton busy={account.loading} onClick={account.reload} />
                </div>
                <div class="settings-column flat">
                  <KeyValues
                    items={[
                      ['Provider', usage.account.provider],
                      ['Plan', usage.account.plan],
                      ['Alias', usage.account.alias],
                      [
                        'Identity',
                        usage.account.identity === 'provider' ? 'matched by provider identity' : 'linked by hand',
                      ],
                      ['Groups', groupsOf(usage).join(', ') || 'none reported'],
                      ['Last reading', <Time key="last" value={newestObservation(usage)} now={now} />],
                    ]}
                  />
                  <div class="actions">
                    <button
                      type="button"
                      onClick={refresh}
                      disabled={actions.busy !== null}
                      aria-busy={actions.busy === 'Ask for a new reading'}
                    >
                      {actions.busy === 'Ask for a new reading' ? 'Asking…' : 'Ask devices for a new reading'}
                    </button>
                    <ConfirmDestructive
                      label="Delete account"
                      busy={actions.busy !== null}
                      consequences={
                        <ul>
                          <li>
                            {data.bindings.length} linked {data.bindings.length === 1 ? 'device is' : 'devices are'}{' '}
                            unlinked; a late reading from them is refused.
                          </li>
                          <li>Every stored figure of the account is deleted, with its history, alerts and cost.</li>
                          <li>
                            {data.grants.length} {data.grants.length === 1 ? 'grant is' : 'grants are'} revoked, and
                            requests naming the account are denied.
                          </li>
                          <li>The provider sign-in on your devices is not touched. This cannot be undone.</li>
                        </ul>
                      }
                      onConfirm={remove}
                    />
                  </div>
                  {actions.last ? (
                    <ChangeOutcome
                      label={actions.last.label}
                      result={actions.last.result}
                      success={(value) => refreshMessage(value as OwnerRefreshResult)}
                    />
                  ) : null}
                  <Panel title="Quota" id="quota">
                    <QuotaTables usage={usage} now={now} />
                  </Panel>
                  {usage.account.provider === GATEWAY_SOURCE_PROVIDER ? (
                    <GatewaySourcePanel accountId={usage.account.id} now={now} onChanged={account.reload} />
                  ) : null}
                  <AccountHistoryPanel accountId={id} now={now} />
                  <Panel title="Devices" id="devices">
                    <BindingTable bindings={data.bindings} now={now} onChanged={account.reload} />
                  </Panel>
                  <Panel title="Clients with access" id="grants">
                    <GrantTable grants={data.grants} accounts={[usage]} now={now} onChanged={account.reload} />
                  </Panel>
                  {data.truncated ? <p class="meta">Only the first 100 devices and grants are shown.</p> : null}
                </div>
              </>
            );
          }}
        </Resource>
      ) : null}
    </>
  );
}

/** The account's devices, each with an unlink behind a confirmation. */
function BindingTable({
  bindings,
  now,
  onChanged,
}: {
  bindings: readonly SubscriptionBindingView[];
  now: number;
  onChanged: () => void;
}) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  const unlink = async (binding: SubscriptionBindingView) => {
    const result = await change.run(`Unlink ${binding.deviceId}`, () =>
      client.post(
        'POST /subscriptions/owner/bindings/{bindingId}/unlink',
        { bindingId: binding.id },
        { expectedGeneration: binding.generation },
      ),
    );
    if (result?.ok) onChanged();
  };
  return (
    <>
      <DataTable
        caption="Devices reporting this account"
        columns={[
          { header: 'Device', render: (binding) => <code>{binding.deviceId}</code> },
          { header: 'Integration', render: (binding) => `${binding.integration} (${binding.sourceKind})` },
          {
            header: 'Status',
            render: (binding) => <Status tone={bindingTone(binding.status)}>{binding.status}</Status>,
          },
          { header: 'Last reading', render: (binding) => <Time value={binding.lastObservedAt} now={now} /> },
          {
            header: 'Unlink',
            render: (binding) => (
              <ConfirmDestructive
                label={`Unlink ${binding.deviceId}`}
                busy={change.busy !== null}
                consequences={
                  <p>
                    The device stops counting for this account and its stored readings are deleted. It can be linked
                    again from the Subscriptions page.
                  </p>
                }
                onConfirm={() => unlink(binding)}
              />
            ),
          },
        ]}
        rows={bindings}
        rowKey={(binding) => binding.id}
        empty="No device is linked to this account. Link one from the Subscriptions page, or pair a device."
      />
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={() => 'Device unlinked. Link it again from the Subscriptions page.'}
        />
      ) : null}
    </>
  );
}
