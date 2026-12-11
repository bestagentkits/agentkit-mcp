import type { OwnerAccountHistory, OwnerHistorySettings, QuotaAlertView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { ChangeOutcome, DataTable, type InputEvent, KeyValues, Panel, Resource, Status, Time } from '../components.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import {
  ALERT_RULE_LABELS,
  alertText,
  alertTone,
  costLabel,
  localTime,
  percentLabel,
  sparklinePoints,
  windowLabel,
} from '../subscriptions.js';
import { ConfirmDestructive } from './subscription-parts.js';

/** Retention choices the settings form offers, in days. */
export const RETENTION_CHOICES = [1, 7, 14, 30, 60, 90] as const;

/**
 * The owner's quota history and alert settings: both off until turned on here, with the retention
 * and the low-quota threshold. Turning one off deletes what it kept; deleting the history keeps the
 * setting.
 */
export function HistorySettingsPanel({ onChanged }: { onChanged: () => void }) {
  const { client } = useConsole();
  const settings = useResource(() => client.get('GET /subscriptions/owner/history/settings'), []);
  const change = useChange<unknown>();
  const [draft, setDraft] = useState<OwnerHistorySettings | null>(null);
  const current = draft ?? settings.last?.data ?? null;

  const save = async () => {
    if (!current) return;
    const result = await change.run('Save history settings', () =>
      client.post(
        'POST /subscriptions/owner/history/settings',
        {},
        {
          historyEnabled: current.historyEnabled,
          alertsEnabled: current.alertsEnabled,
          retentionDays: current.retentionDays,
          lowQuotaPercent: current.lowQuotaPercent,
        },
      ),
    );
    if (result?.ok) {
      setDraft(null);
      settings.reload();
      onChanged();
    }
  };
  const removeAll = async () => {
    const result = await change.run('Delete all history', () =>
      client.post('POST /subscriptions/owner/history/delete', {}, {}),
    );
    if (result?.ok) onChanged();
  };

  return (
    <Panel title="History and alerts" id="history-settings">
      <p class="meta">
        Off unless you turn them on. History keeps, per window, the remaining and used share in 15-minute steps and the
        reset time; never which device reported it, its sign-in or the exact time. Alerts are checked when you open this
        page, never in the background.
      </p>
      <Resource state={settings} now={Date.now()} label="history settings">
        {() =>
          current ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <div class="filters">
                <label class="field field-check">
                  <input
                    type="checkbox"
                    checked={current.historyEnabled}
                    onChange={(e: InputEvent) =>
                      setDraft({ ...current, historyEnabled: (e.currentTarget as HTMLInputElement).checked })
                    }
                  />{' '}
                  Keep quota history
                </label>
                <label class="field field-check">
                  <input
                    type="checkbox"
                    checked={current.alertsEnabled}
                    onChange={(e: InputEvent) =>
                      setDraft({ ...current, alertsEnabled: (e.currentTarget as HTMLInputElement).checked })
                    }
                  />{' '}
                  Show quota alerts
                </label>
                <label class="field">
                  <span>Keep history for</span>
                  <select
                    value={String(current.retentionDays)}
                    onChange={(e: InputEvent) => setDraft({ ...current, retentionDays: Number(e.currentTarget.value) })}
                  >
                    {RETENTION_CHOICES.map((days) => (
                      <option key={days} value={String(days)}>
                        {days === 1 ? '1 day' : `${days} days`}
                      </option>
                    ))}
                  </select>
                </label>
                <label class="field">
                  <span>Low quota at (% left)</span>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    step={1}
                    value={String(current.lowQuotaPercent)}
                    onInput={(e: InputEvent) => {
                      const value = Number(e.currentTarget.value);
                      if (Number.isInteger(value) && value >= 1 && value <= 50) {
                        setDraft({ ...current, lowQuotaPercent: value });
                      }
                    }}
                  />
                </label>
              </div>
              {settings.last?.data.historyEnabled && !current.historyEnabled ? (
                <p class="notice notice-warn">Saving with history off deletes every stored history sample.</p>
              ) : null}
              {settings.last?.data.alertsEnabled && !current.alertsEnabled ? (
                <p class="notice notice-warn">Saving with alerts off deletes every alert.</p>
              ) : null}
              <div class="actions">
                <button type="submit" disabled={change.busy !== null || draft === null}>
                  {change.busy === 'Save history settings' ? 'Saving…' : 'Save'}
                </button>
                <ConfirmDestructive
                  label="Delete all history"
                  busy={change.busy !== null}
                  consequences={
                    <p>
                      Every stored history sample of every account is deleted. The setting stays as it is, so new
                      readings are kept again while history is on.
                    </p>
                  }
                  onConfirm={removeAll}
                />
              </div>
            </form>
          ) : null
        }
      </Resource>
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={(value) =>
            typeof (value as { deleted?: number }).deleted === 'number'
              ? `${(value as { deleted: number }).deleted} history samples deleted.`
              : 'Settings saved.'
          }
        />
      ) : null}
    </Panel>
  );
}

/** The owner's open quota alerts; each names its account and what to do. */
export function AlertsPanel({ now, reloadKey }: { now: number; reloadKey: number }) {
  const { client } = useConsole();
  const alerts = useResource(
    () => client.get('GET /subscriptions/owner/alerts', {}, { status: 'open', limit: 50 }),
    [reloadKey],
    60_000,
  );
  return (
    <Panel title="Alerts" id="alerts">
      <Resource state={alerts} now={now} label="alerts">
        {(data) =>
          data.enabled ? (
            <DataTable<QuotaAlertView>
              caption="Open quota alerts, most recently seen first"
              columns={[
                {
                  header: 'Alert',
                  render: (alert) => (
                    <Status tone={alertTone(alert)}>{ALERT_RULE_LABELS[alert.rule] ?? alert.rule}</Status>
                  ),
                },
                { header: 'What happened', render: (alert) => alertText(alert) },
                {
                  header: 'Account',
                  render: (alert) =>
                    alert.accountId ? (
                      <a href={href(`/subscriptions/accounts/${segment(alert.accountId)}`)}>Open account</a>
                    ) : (
                      'none'
                    ),
                },
                { header: 'Since', render: (alert) => <Time value={alert.firstSeenAt} now={now} /> },
                {
                  header: 'Returned',
                  render: (alert) => (alert.reopenCount > 0 ? `${alert.reopenCount} times` : 'no'),
                },
              ]}
              rows={data.alerts}
              rowKey={(alert) => alert.id}
              empty="No open alert. An alert closes by itself once its condition ends."
            />
          ) : (
            <p class="empty-state">Alerts are off. Turn them on under History and alerts.</p>
          )
        }
      </Resource>
    </Panel>
  );
}

type Series = OwnerAccountHistory['providerReported']['series'][number];

/** One window's history: a small line of the remaining share and its latest point in words. */
function SeriesRow({ series, now }: { series: Series; now: number }) {
  const points = sparklinePoints(series.points, now);
  const last = series.points[series.points.length - 1];
  const label = `${windowLabel(series.kind, series.durationSeconds)}, group ${series.group}${series.workspace ? `, workspace ${series.workspace}` : ''}`;
  return (
    <li>
      <strong>{label}</strong>{' '}
      {points ? (
        <svg
          class="sparkline"
          width="160"
          height="32"
          viewBox="0 0 160 32"
          role="img"
          aria-label={`Remaining share of ${label}`}
        >
          <polyline points={points} fill="none" stroke="currentColor" stroke-width="1.5" />
        </svg>
      ) : null}
      <div class="meta">
        {series.points.length} readings; latest {percentLabel(last?.remainingPercent)} left at {localTime(last?.at)}
        {last?.periodResetAt ? `, period resets ${localTime(last.periodResetAt)}` : ''}
      </div>
    </li>
  );
}

/**
 * One account's history beside the two other sources it is never mixed with: what the owner pays
 * (entered here) and a local estimate (none is reported).
 */
export function AccountHistoryPanel({ accountId, now }: { accountId: string; now: number }) {
  const { client } = useConsole();
  const history = useResource(
    () => client.get('GET /subscriptions/owner/accounts/{accountId}/history', { accountId }),
    [accountId],
    5 * 60_000,
  );
  const change = useChange<unknown>();
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [period, setPeriod] = useState<'monthly' | 'yearly'>('monthly');

  const saveCost = async (clear: boolean) => {
    const value = Number(amount);
    const result = await change.run(clear ? 'Clear cost' : 'Save cost', () =>
      client.post(
        'POST /subscriptions/owner/accounts/{accountId}/cost',
        { accountId },
        { cost: clear ? null : { amount: value, currency: currency.trim().toUpperCase(), period } },
      ),
    );
    if (result?.ok) history.reload();
  };
  const removeHistory = async () => {
    const result = await change.run("Delete this account's history", () =>
      client.post('POST /subscriptions/owner/history/delete', {}, { accountId }),
    );
    if (result?.ok) history.reload();
  };
  const amountValid = amount.trim() !== '' && Number.isFinite(Number(amount)) && Number(amount) >= 0;

  return (
    <Panel title="Usage history and cost" id="history">
      <Resource state={history} now={now} label="the account's history">
        {(data) => (
          <>
            <KeyValues
              items={[
                ['Subscription cost (you entered)', costLabel(data.subscriptionCost)],
                ['Local estimate', `not available: ${data.localEstimate.reason}`],
                [
                  'Provider-reported usage',
                  data.settings.historyEnabled
                    ? `kept for ${data.settings.retentionDays} days, since ${localTime(data.since)}`
                    : 'history is off',
                ],
              ]}
            />
            <form
              class="filters"
              onSubmit={(event) => {
                event.preventDefault();
                if (amountValid) void saveCost(false);
              }}
            >
              <label class="field">
                <span>Amount</span>
                <input
                  inputMode="decimal"
                  value={amount}
                  onInput={(e: InputEvent) => setAmount(e.currentTarget.value)}
                />
              </label>
              <label class="field">
                <span>Currency</span>
                <input value={currency} maxLength={3} onInput={(e: InputEvent) => setCurrency(e.currentTarget.value)} />
              </label>
              <label class="field">
                <span>Per</span>
                <select
                  value={period}
                  onChange={(e: InputEvent) => setPeriod(e.currentTarget.value === 'yearly' ? 'yearly' : 'monthly')}
                >
                  <option value="monthly">month</option>
                  <option value="yearly">year</option>
                </select>
              </label>
              <div class="actions">
                <button type="submit" disabled={change.busy !== null || !amountValid}>
                  Save cost
                </button>
                {data.subscriptionCost ? (
                  <button type="button" class="ghost" disabled={change.busy !== null} onClick={() => saveCost(true)}>
                    Clear cost
                  </button>
                ) : null}
              </div>
            </form>
            <p class="meta">
              The cost is your own figure. It is never added to or derived from the provider-reported readings below.
            </p>
            {data.settings.historyEnabled ? (
              data.providerReported.series.length > 0 ? (
                <ul class="history-series">
                  {data.providerReported.series.map((series) => (
                    <SeriesRow
                      key={`${series.workspace ?? ''}/${series.group}/${series.kind}/${series.durationSeconds ?? 0}`}
                      series={series}
                      now={now}
                    />
                  ))}
                </ul>
              ) : (
                <p class="empty-state">No reading has been kept for this account yet.</p>
              )
            ) : (
              <p class="empty-state">
                History is off. Turn it on from the <a href={href('/subscriptions')}>Subscriptions</a> page.
              </p>
            )}
            {data.providerReported.truncated ? <p class="meta">Older readings were left out.</p> : null}
            {data.settings.historyEnabled ? (
              <div class="actions">
                <ConfirmDestructive
                  label="Delete this account's history"
                  busy={change.busy !== null}
                  consequences={<p>Every stored history sample of this account is deleted. Current figures stay.</p>}
                  onConfirm={removeHistory}
                />
              </div>
            ) : null}
          </>
        )}
      </Resource>
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={() => 'Done.'} />
      ) : null}
    </Panel>
  );
}
