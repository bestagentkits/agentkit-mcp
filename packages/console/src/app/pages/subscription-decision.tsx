import type {
  DeviceGrantView,
  OwnerAccountList,
  OwnerIntentDecision,
  OwnerIntentReview,
  SubscriptionAccountView,
} from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient, Failure } from '../api.js';
import { ChangeOutcome, type InputEvent, KeyValues, Resource, Status, Time, useNow } from '../components.js';
import { href, segment } from '../router.js';
import { type ResourceState, useChange, useConsole, useResource } from '../state.js';
import {
  ACCESS_TEXT,
  accountTitle,
  continueTarget,
  deciderBlock,
  initialChoice,
  intentEffect,
  intentStatus,
  intentTone,
} from '../subscriptions.js';
import { ConfirmDestructive, DeciderNotice } from './subscription-parts.js';

/** A link that no longer leads anywhere: unknown, someone else's, or already gone. */
function ExpiredLink({ what }: { what: string }) {
  return (
    <div class="notice notice-warn" role="status">
      <strong>This {what} link is not valid.</strong> It has expired, was already removed, or belongs to another
      account. Ask the client or device to start again, then open its new link.{' '}
      <a href={href('/subscriptions')}>Go to accounts</a>
    </div>
  );
}

/** A record that failed to load: a 404 is an expired or invalid link, anything else keeps its remedy. */
function LoadFailure({ state, what }: { state: ResourceState<unknown>; what: string }) {
  const failure = state.result && !state.result.ok ? state.result : undefined;
  if (!failure || state.last) return null;
  return failure.kind === 'missing' ? <ExpiredLink what={what} /> : null;
}

const isMissing = (state: ResourceState<unknown>) =>
  !state.last && state.result !== undefined && !state.result.ok && state.result.kind === 'missing';

/**
 * The consent page a client sends the owner to (`/console/subscriptions/intents/{id}`): what the
 * client asks for, in words, then Approve or Deny. A disconnect sits behind a typed confirmation.
 */
export function SubscriptionIntentPage({ id }: { id: string }) {
  const { client, session } = useConsole();
  const now = useNow();
  const allowed = deciderBlock(session.scopes) === null;
  const review = useResource(
    allowed ? () => client.get('GET /subscriptions/owner/intents/{intentId}', { intentId: id }) : null,
    [allowed, id],
  );
  return (
    <>
      <div class="panel-head">
        <p class="crumbs">
          <a href={href('/subscriptions')}>Accounts</a> /
        </p>
        <h1>Subscription access request</h1>
      </div>
      <div class="settings-column flat">
        <DeciderNotice scopes={session.scopes} />
        {allowed && isMissing(review) ? <LoadFailure state={review} what="request" /> : null}
        {allowed && !isMissing(review) ? (
          <Resource state={review} now={now} label="the request">
            {(data) => <IntentDecision review={data} now={now} onDecided={review.reload} />}
          </Resource>
        ) : null}
      </div>
    </>
  );
}

function IntentDecision({ review, now, onDecided }: { review: OwnerIntentReview; now: number; onDecided: () => void }) {
  const { client } = useConsole();
  const { intent, account, candidates, unfinishedDisconnect: unfinished } = review;
  const status = intentStatus(intent, now);
  const change = useChange<OwnerIntentDecision>();
  // With more than one account the person must choose; nothing is granted by a single click.
  const [chosen, setChosen] = useState(initialChoice(candidates.map((candidate) => candidate.id)));
  const [decision, setDecision] = useState<OwnerIntentDecision | null>(null);
  const disconnect = intent.kind === 'disconnect';
  const needsAccount = !disconnect && intent.accountId === null;
  const target = disconnect && intent.accountId ? intent.accountId : null;
  const counts = useResource(
    target && (status === 'pending' || unfinished)
      ? () => client.get('GET /subscriptions/owner/accounts/{accountId}', { accountId: target })
      : null,
    [target, status, unfinished],
  );

  const decide = async (approve: boolean) => {
    const body = approve && needsAccount ? { approve, accountId: chosen } : { approve };
    const result = await change.run(approve ? 'Approve' : 'Deny', () =>
      client.post('POST /subscriptions/owner/intents/{intentId}/decision', { intentId: intent.id }, body),
    );
    if (!result?.ok) return;
    setDecision(result.data);
    const next = continueTarget(result.data.continueUrl, window.location.origin);
    if (next) window.location.assign(next);
    else onDecided();
  };

  const details: [string, ComponentChildren][] = [
    ['Client', <code key="client">{intent.clientId}</code>],
    [
      'Request',
      intent.kind === 'disconnect'
        ? 'Disconnect an account'
        : intent.kind === 'connect'
          ? 'Connect a new subscription'
          : 'Use an account',
    ],
    ['Provider', intent.provider],
    ['Account', account ? accountTitle(account) : intent.accountId ? 'no longer exists' : 'you choose below'],
    ['Device', intent.deviceId ? <code key="device">{intent.deviceId}</code> : 'any of your devices'],
    [
      'Status',
      <Status key="status" tone={intentTone(status)}>
        {status}
      </Status>,
    ],
    ['Expires', <Time key="expires" value={intent.expiresAt} now={now} exact />],
  ];

  return (
    <>
      <KeyValues items={details} />
      {intent.access.length > 0 ? (
        <section aria-labelledby="access-title">
          <h2 id="access-title">The client could</h2>
          <ul>
            {intent.access.map((access) => (
              <li key={access}>{ACCESS_TEXT[access] ?? access}</li>
            ))}
          </ul>
        </section>
      ) : null}
      {decision ? <DecisionDone decision={decision} /> : null}
      {!decision && status === 'expired' ? (
        <div class="notice notice-warn" role="status">
          <strong>This request expired before a decision.</strong> Nothing was granted. Ask the client to request access
          again.
        </div>
      ) : null}
      {!decision && unfinished ? (
        <section class="decision" aria-labelledby="finish-title">
          <h2 id="finish-title">Disconnect not finished</h2>
          <div class="notice notice-warn" role="status">
            <strong>This disconnect was approved, but the account still exists.</strong> The deletion stopped partway.
            Finish it now; nothing is done twice.
          </div>
          <div class="actions">
            <ConfirmDestructive
              label="Finish disconnect"
              busy={change.busy !== null}
              consequences={<DisconnectConsequences counts={counts} />}
              onConfirm={() => decide(true)}
            />
          </div>
        </section>
      ) : null}
      {!decision && !unfinished && (status === 'approved' || status === 'denied') ? (
        <div class="notice" role="status">
          This request was already {status}
          {intent.decidedAt ? (
            <>
              {' '}
              <Time value={intent.decidedAt} now={now} />
            </>
          ) : null}
          . Review or revoke access on the <a href={href('/subscriptions')}>Subscriptions</a> page.
        </div>
      ) : null}
      {!decision && status === 'pending' ? (
        <section class="decision" aria-labelledby="decide-title">
          <h2 id="decide-title">Your decision</h2>
          <p>{intentEffect(intent)}</p>
          {needsAccount ? (
            <AccountChoice candidates={candidates} chosen={chosen} onChoose={setChosen} provider={intent.provider} />
          ) : null}
          <div class="actions">
            {disconnect ? (
              <ConfirmDestructive
                label="Approve disconnect"
                busy={change.busy !== null}
                consequences={<DisconnectConsequences counts={counts} />}
                onConfirm={() => decide(true)}
              />
            ) : (
              <button
                type="button"
                disabled={change.busy !== null || (needsAccount && !chosen)}
                aria-busy={change.busy === 'Approve'}
                onClick={() => decide(true)}
              >
                {change.busy === 'Approve' ? 'Approving…' : 'Approve'}
              </button>
            )}
            <button
              type="button"
              class="ghost"
              disabled={change.busy !== null}
              aria-busy={change.busy === 'Deny'}
              onClick={() => decide(false)}
            >
              {change.busy === 'Deny' ? 'Denying…' : 'Deny'}
            </button>
          </div>
        </section>
      ) : null}
      {change.last && !change.last.result.ok ? (
        <DecisionFailure failure={change.last.result} label={change.last.label} />
      ) : null}
    </>
  );
}

/** Pick the account an access request is granted on, when the request names none. */
function AccountChoice({
  candidates,
  chosen,
  onChoose,
  provider,
}: {
  candidates: readonly SubscriptionAccountView[];
  chosen: string;
  onChoose: (id: string) => void;
  provider: string;
}) {
  if (candidates.length === 0) {
    return (
      <div class="notice notice-warn" role="status">
        You have no {provider} account yet, so there is nothing to grant. Pair a device that reports {provider} with the
        AgentKit CLI first, then approve; or deny the request.
      </div>
    );
  }
  return (
    <fieldset>
      <legend>Account to share</legend>
      {candidates.map((candidate) => (
        <label key={candidate.id} class="choice">
          <input
            type="radio"
            name="intent-account"
            value={candidate.id}
            checked={chosen === candidate.id}
            onChange={(event: InputEvent) => onChoose(event.currentTarget.value)}
          />{' '}
          {accountTitle(candidate)}
          {candidate.plan ? <span class="meta"> ({candidate.plan})</span> : null}
        </label>
      ))}
    </fieldset>
  );
}

function DisconnectConsequences({
  counts,
}: {
  counts: ResourceState<{ bindings: readonly unknown[]; grants: readonly unknown[] }>;
}) {
  const data = counts.last?.data;
  return (
    <ul>
      <li>
        {data
          ? `${data.bindings.length} linked ${data.bindings.length === 1 ? 'device is' : 'devices are'} unlinked.`
          : 'Every linked device is unlinked.'}
      </li>
      <li>Every stored figure of the account is deleted.</li>
      <li>
        {data
          ? `${data.grants.length} ${data.grants.length === 1 ? 'grant is' : 'grants are'} revoked.`
          : 'Every grant on the account is revoked.'}
      </li>
      <li>The provider sign-in on your devices is not touched. This cannot be undone.</li>
    </ul>
  );
}

function DecisionDone({ decision }: { decision: OwnerIntentDecision }) {
  const next = continueTarget(decision.continueUrl, window.location.origin);
  const approved = decision.intent.status === 'approved';
  return (
    <div class="notice" role="status">
      <strong>{approved ? 'Approved.' : 'Denied.'}</strong>{' '}
      {approved && decision.intent.kind === 'disconnect'
        ? decision.deleted
          ? 'The account was disconnected.'
          : 'The account was already gone.'
        : approved
          ? `${decision.grants.length} ${decision.grants.length === 1 ? 'grant was' : 'grants were'} written.`
          : 'Nothing was granted.'}{' '}
      {next ? (
        <>
          Returning you to the client. If nothing happens, <a href={next}>continue to the client</a>.
        </>
      ) : (
        'You can close this page and return to the client.'
      )}
    </div>
  );
}

/** A failed decision; an interrupted disconnect says that approving again finishes it. */
function DecisionFailure({ failure, label }: { failure: Failure; label: string }) {
  if (failure.code === 'disconnect_incomplete') {
    return (
      <div class="notice notice-warn" role="alert">
        <strong>The disconnect stopped partway.</strong> Part of it was applied, but the gateway could not finish
        recording it. Approve again to finish it; nothing is done twice.
      </div>
    );
  }
  if (failure.code === 'self_approval') {
    return (
      <div class="notice notice-warn" role="alert">
        <strong>A client cannot approve its own request.</strong> Decide from the console's own sign-in.
      </div>
    );
  }
  return <ChangeOutcome label={label} result={failure} success={() => null} />;
}

/**
 * A device pairing. A device connects on its own when it asks; one left pending (it reports no
 * stable identity and the owner has several subscriptions of its provider, the owner unlinked its
 * binding, another client's grant writes for it, or a connect cap) waits here for the owner to
 * approve, choosing the account when it has no identity, or deny. An active pairing can be revoked
 * behind a confirmation.
 */
export function SubscriptionPairingPage({ id }: { id: string }) {
  const { client, session } = useConsole();
  const now = useNow();
  const allowed = deciderBlock(session.scopes) === null;
  const pairing = useResource(allowed ? () => client.get('GET /subscriptions/devices/pairings/{id}', { id }) : null, [
    allowed,
    id,
  ]);
  return (
    <>
      <div class="panel-head">
        <p class="crumbs">
          <a href={href('/subscriptions')}>Accounts</a> /
        </p>
        <h1>Device pairing</h1>
      </div>
      <div class="settings-column flat">
        <DeciderNotice scopes={session.scopes} />
        {allowed && isMissing(pairing) ? <LoadFailure state={pairing} what="pairing" /> : null}
        {allowed && !isMissing(pairing) ? (
          <Resource state={pairing} now={now} label="the pairing">
            {(data) => <PairingDecision grant={data} now={now} onChanged={pairing.reload} />}
          </Resource>
        ) : null}
      </div>
    </>
  );
}

function PairingDecision({ grant, now, onChanged }: { grant: DeviceGrantView; now: number; onChanged: () => void }) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  const pending = grant.status === 'pending' && Date.parse(grant.expiresAt) > now;
  const needsAccount = pending && !grant.identity;
  const accounts = useResource(needsAccount ? () => allAccounts(client, grant.provider) : null, [
    needsAccount,
    grant.provider,
  ]);
  const choices = accounts.last?.data.accounts ?? [];
  const [chosen, setChosen] = useState('');
  // The only account is chosen for the person; with more, they choose before Approve is enabled.
  const accountId = chosen || initialChoice(choices.map((choice) => choice.id));
  // With none, approving creates the owner's first account of the provider for this device.
  const createsAccount = needsAccount && accounts.last?.ok === true && choices.length === 0;

  const [batchBusy, setBatchBusy] = useState(false);
  const approval: { approve: true; accountId?: string } =
    needsAccount && accountId ? { approve: true, accountId } : { approve: true };
  const blocked = change.busy !== null || batchBusy;

  const decide = async (approve: boolean) => {
    const body = approve ? approval : { approve };
    const result = await change.run(approve ? 'Approve pairing' : 'Deny pairing', () =>
      client.post('POST /subscriptions/devices/pairings/{id}/decision', { id: grant.id }, body),
    );
    if (result?.ok) onChanged();
  };
  const revoke = async () => {
    const result = await change.run('Revoke pairing', () =>
      client.del('DELETE /subscriptions/devices/pairings/{id}', { id: grant.id }),
    );
    if (result?.ok) onChanged();
  };
  const status = grant.status === 'pending' && !pending ? 'expired' : grant.status;

  return (
    <>
      <KeyValues
        items={[
          ['Device', <code key="device">{grant.deviceId}</code>],
          ['Provider', `${grant.provider} via ${grant.integration}`],
          ['Signed in with', <code key="client">{grant.clientId}</code>],
          [
            'Identity',
            grant.identity
              ? 'reports a stable provider identity'
              : 'reports no identity; it links to your only subscription of this provider, or one you pick',
          ],
          [
            'Status',
            <Status key="status" tone={status === 'active' ? 'ok' : status === 'pending' ? 'warn' : 'unknown'}>
              {status}
            </Status>,
          ],
          ['Expires', <Time key="expires" value={grant.expiresAt} now={now} exact />],
          ['Last seen', <Time key="seen" value={grant.lastSeenAt} now={now} />],
        ]}
      />
      {pending ? (
        <section class="decision" aria-labelledby="pair-title">
          <h2 id="pair-title">Your decision</h2>
          <p>
            {needsAccount
              ? `This device reports no account identity, so it cannot tell which of your ${grant.provider} subscriptions it reports for, or you unlinked it. Choose one and approve. `
              : "This device did not connect on its own: you unlinked it or deleted its subscription, another app already reports for it, or a device may add no more devices or subscriptions. Approving links it again and ends any other app's grant on it. "}
            Approving lets this device send quota readings of its {grant.provider} subscription. It cannot read anything
            back and gets no inference, shell or tool access.
          </p>
          {needsAccount ? (
            <Resource state={accounts} now={now} label="your accounts">
              {(data) =>
                choices.length === 0 ? (
                  <div class="notice" role="status">
                    You have no {grant.provider} subscription here yet. Approving adds it as a new subscription that
                    this device reports for.
                  </div>
                ) : (
                  <label class="field-label">
                    Account this device reports for{' '}
                    <select value={accountId} onChange={(event: InputEvent) => setChosen(event.currentTarget.value)}>
                      {accountId ? null : <option value="">Choose an account</option>}
                      {choices.map((choice) => (
                        <option key={choice.id} value={choice.id}>
                          {accountTitle(choice)}
                        </option>
                      ))}
                    </select>
                    {data.nextOffset !== null ? (
                      <span class="meta">
                        Showing the first {data.accounts.length} accounts. Link a device that reports its identity for
                        the rest.
                      </span>
                    ) : null}
                  </label>
                )
              }
            </Resource>
          ) : null}
          <div class="actions">
            <button
              type="button"
              disabled={blocked || (needsAccount && !accountId && !createsAccount)}
              aria-busy={change.busy === 'Approve pairing'}
              onClick={() => decide(true)}
            >
              Approve
            </button>
            <button type="button" class="ghost" disabled={blocked} onClick={() => decide(false)}>
              Deny
            </button>
          </div>
        </section>
      ) : null}
      <ApproveDeviceBatch
        grant={grant}
        approval={pending && !(needsAccount && !accountId && !createsAccount) ? approval : null}
        now={now}
        blocked={change.busy !== null}
        onBusy={setBatchBusy}
        onChanged={onChanged}
      />
      {status === 'expired' ? (
        <div class="notice notice-warn" role="status">
          This pairing expired before a decision. Run ak subscriptions connect again on the device.
        </div>
      ) : null}
      {grant.status === 'active' ? (
        <div class="actions">
          <ConfirmDestructive
            label="Revoke pairing"
            busy={change.busy !== null}
            consequences={
              <p>
                The device can no longer send readings. Figures it sent stay until they age out; pair it again to
                resume.
              </p>
            }
            onConfirm={revoke}
          />
        </div>
      ) : null}
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={() => `${change.last?.label} done.`}
        />
      ) : null}
    </>
  );
}

/** Pending pairings read for one device's batch: far above the providers one device can report. */
const BATCH_PAIRINGS = 50;

/**
 * `ak subscriptions connect --all --gateway` asks once per provider, and only the pairings that
 * need the owner (an account choice, an unlinked binding, another client's binding, a cap) stay
 * pending (the rest connect on request). This offers the device's other
 * pending pairings (same device, same signed-in client) in one approval, with this pairing decided
 * as its own Approve would (`approval`). Each is still its own decision: one that needs the owner to
 * choose an account stays pending with a link to its page, never guessed. It stays mounted after the
 * page reloads, so the outcome remains visible.
 */
function ApproveDeviceBatch({
  grant,
  approval,
  now,
  blocked,
  onBusy,
  onChanged,
}: {
  grant: DeviceGrantView;
  approval: { approve: true; accountId?: string } | null;
  now: number;
  blocked: boolean;
  onBusy: (busy: boolean) => void;
  onChanged: () => void;
}) {
  const { client } = useConsole();
  const pending = useResource(
    () => client.get('GET /subscriptions/devices/pairings', {}, { status: 'pending', limit: BATCH_PAIRINGS }),
    [grant.id],
  );
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<BatchOutcome | null>(null);
  const others = (pending.last?.ok ? pending.last.data.items : []).filter(
    (item) =>
      item.id !== grant.id &&
      item.deviceId === grant.deviceId &&
      item.clientId === grant.clientId &&
      Date.parse(item.expiresAt) > now,
  );
  const offer = approval !== null && others.length > 0;
  if (!offer && !outcome) return null;

  const approveAll = async () => {
    if (!approval) return;
    setBusy(true);
    onBusy(true);
    try {
      setOutcome(
        await approveDevicePairings(client, [{ item: grant, body: approval }, ...others.map((item) => ({ item }))]),
      );
    } finally {
      setBusy(false);
      onBusy(false);
    }
    onChanged();
    pending.reload();
  };

  return (
    <div class="batch">
      {offer ? (
        <>
          <p>
            This device also asks to report {others.map((item) => item.provider).join(', ')}. Approve them together with
            this one.
          </p>
          <div class="actions">
            <button type="button" class="ghost" disabled={busy || blocked} aria-busy={busy} onClick={approveAll}>
              Approve all {others.length + 1} from this device
            </button>
          </div>
        </>
      ) : null}
      {outcome ? (
        <div class={outcome.failed.length > 0 ? 'notice notice-warn' : 'notice'} role="status">
          {outcome.approved.length > 0 ? <p>Approved: {outcome.approved.join(', ')}.</p> : null}
          {outcome.left.map((item) => (
            <p key={item.id}>
              {item.provider}: choose which subscription it reports for on{' '}
              <a href={href(`/subscriptions/pairings/${segment(item.id)}`)}>its page</a>.
            </p>
          ))}
          {outcome.failed.map((failure) => (
            <p key={failure.item.id}>
              {failure.item.provider}: not approved ({failure.message}). Open{' '}
              <a href={href(`/subscriptions/pairings/${segment(failure.item.id)}`)}>its page</a> to see it.
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** What one batch approval did: the providers approved, the pairings left to choose an account for, failures. */
export interface BatchOutcome {
  approved: string[];
  left: DeviceGrantView[];
  failed: { item: DeviceGrantView; message: string }[];
}

/**
 * Approves each pairing in turn, with its own body or with no account named. One that needs the
 * owner to choose an account (`account_required`) stays pending and is returned in `left`; a
 * sign-out stops the batch.
 */
export async function approveDevicePairings(
  client: ConsoleClient,
  entries: { item: DeviceGrantView; body?: { approve: true; accountId?: string } }[],
): Promise<BatchOutcome> {
  const outcome: BatchOutcome = { approved: [], left: [], failed: [] };
  for (const { item, body } of entries) {
    const result = await client.post(
      'POST /subscriptions/devices/pairings/{id}/decision',
      { id: item.id },
      body ?? { approve: true },
    );
    if (result.ok) outcome.approved.push(item.provider);
    else if (result.kind === 'signed_out') break;
    else if (result.code === 'account_required') outcome.left.push(item);
    else outcome.failed.push({ item, message: result.message });
  }
  return outcome;
}

/** Pages the gateway reads for one picker: far above any real owner's account count. */
const MAX_ACCOUNT_PAGES = 20;

/**
 * Every one of the owner's accounts of `provider`, page by page (100 per page), so a picker never
 * misses the right one. The first failure is answered as is.
 */
export async function allAccounts(client: ConsoleClient, provider: string): Promise<ApiResult<OwnerAccountList>> {
  const accounts: OwnerAccountList['accounts'] = [];
  let offset = 0;
  for (let page = 0; page < MAX_ACCOUNT_PAGES; page++) {
    const result = await client.get('GET /subscriptions/owner/accounts', {}, { provider, limit: 100, offset });
    if (!result.ok) return result;
    accounts.push(...result.data.accounts);
    if (result.data.nextOffset === null) return { ...result, data: { accounts, nextOffset: null } };
    offset = result.data.nextOffset;
  }
  return { ok: true, data: { accounts, nextOffset: offset }, status: 200, receivedAt: Date.now() };
}
