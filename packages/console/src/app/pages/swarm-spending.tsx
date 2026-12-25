import type { SwarmLimitsLoweredView, SwarmLimitsView } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, KeyValues, Panel, Resource } from '../components.js';
import { safeExternalUrl } from '../links.js';
import { type ResourceState, useChange, useConsole } from '../state.js';
import {
  dayEndLabel,
  formatCap,
  formatMoney,
  LIMIT_RANGE,
  limitAmount,
  limitCovers,
  monthEndLabel,
  parseLimit,
  suggestedLimit,
  titleOf,
  usedTodayLabel,
} from '../swarm.js';
import { ConfirmButton } from './swarm-parts.js';

const FORMS = [
  { kind: 'perRun', field: 'perRunMicros', name: 'Limit for each run', unit: 'a run' },
  { kind: 'perDay', field: 'perDayMicros', name: 'Limit for each day', unit: 'a day' },
  { kind: 'perMonth', field: 'perMonthMicros', name: 'Limit for each month', unit: 'a month' },
] as const;
type Form = (typeof FORMS)[number];
type AppLimits = SwarmLimitsView['apps'][number];

/** The limits of one app, or without one the person's own, as rows of names and amounts. */
const limitRows = (limits: Pick<SwarmLimitsView, Form['field']>): [string, string][] =>
  FORMS.map(({ field, name }) => [name, limitAmount(limits[field])]);

/** Sets a limit where there is none, or a smaller one. The amount already filled in works as it is. */
function LowerLimit({
  form,
  app,
  currentMicros,
  busy,
  onLower,
}: {
  form: Form;
  /** Set for the limit of one app. */
  app?: string;
  currentMicros: number | null;
  busy: boolean;
  onLower: (micros: number) => void;
}) {
  const [text, setText] = useState((suggestedLimit(form.kind, currentMicros) / 1_000_000).toFixed(2));
  const name = app === undefined ? form.name : `${form.name} of app ${app}`;
  if (currentMicros !== null && currentMicros <= LIMIT_RANGE.smallest) {
    return (
      <p class="meta">
        {app === undefined ? 'Your ' : 'The '}
        {form.name.toLowerCase()}
        {app === undefined ? '' : ` of app ${app}`} is already the smallest there is.
      </p>
    );
  }
  const next = parseLimit(text, currentMicros);
  const verb = currentMicros === null ? 'Set' : 'Lower';
  const hint = `swarm-limit-${form.kind}${app === undefined ? '' : `-${app}`}`;
  return (
    <form
      class="swarm-raise"
      onSubmit={(event: Event) => {
        event.preventDefault();
        if (next !== null) onLower(next);
      }}
    >
      <label class="field">
        <span class="field-label">{name}, in dollars</span>
        <input
          type="text"
          inputMode="decimal"
          autocomplete="off"
          value={text}
          aria-invalid={next === null}
          aria-describedby={hint}
          onInput={(event: InputEvent) => setText(event.currentTarget.value)}
        />
      </label>
      <button type="submit" disabled={busy || next === null}>
        {next === null ? `${verb} the limit` : `${verb} to ${formatMoney(next)} ${form.unit}`}
        {app === undefined ? null : <span class="visually-hidden"> for app {app}</span>}
      </button>
      <p class="meta" id={hint}>
        At least {formatMoney(LIMIT_RANGE.smallest)}
        {currentMicros === null ? '' : `, less than ${formatCap(currentMicros)}`}.
        {form.kind === 'perRun' ? ' It applies to each run. Set a limit for each day to bound the total.' : ''}
      </p>
    </form>
  );
}

function Meter({ used, limit, label }: { used: number; limit: number; label: string }) {
  return (
    <meter class="swarm-meter" min={0} max={limit} value={Math.min(used, limit)} aria-label={label}>
      {formatMoney(used)} of {formatCap(limit)}
    </meter>
  );
}

function Today({ data }: { data: SwarmLimitsView }) {
  const { usedTodayMicros: used, leftTodayMicros: left, perDayMicros, gatewayPerDayMicros } = data;
  const { usedThisMonthMicros: monthUsed, leftThisMonthMicros: monthLeft, perMonthMicros } = data;
  return (
    <>
      {perDayMicros !== null && typeof used === 'number' ? (
        <Meter used={used} limit={perDayMicros} label="Today’s limit in use" />
      ) : null}
      {perMonthMicros !== null && typeof monthUsed === 'number' ? (
        <Meter used={monthUsed} limit={perMonthMicros} label="This month’s limit in use" />
      ) : null}
      <KeyValues
        items={[
          ['Today', usedTodayLabel(data)],
          ...(left === null ? [] : [['Left today', formatMoney(left)] as [string, string]]),
          ['This month', usedTodayLabel({ usedTodayMicros: monthUsed })],
          ...(monthLeft === null ? [] : [['Left this month', formatMoney(monthLeft)] as [string, string]]),
          ...limitRows(data),
          ...(gatewayPerDayMicros === null
            ? []
            : [
                ['This gateway allows', `${formatCap(gatewayPerDayMicros)} for each person and day`] as [
                  string,
                  string,
                ],
              ]),
          [
            'A new day starts',
            <time dateTime={new Date(data.dayEndsAt).toISOString()}>{dayEndLabel(data.dayEndsAt)}</time>,
          ],
          [
            'A new month starts',
            <time dateTime={new Date(data.monthEndsAt).toISOString()}>{monthEndLabel(data.monthEndsAt)}</time>,
          ],
        ]}
      />
      <p class="meta">
        A run counts toward the day and month it started, with what is still reserved for it.
        {data.simulated ? ` ${limitCovers(true)} These are test prices. AgentKit charges nothing.` : ''}
      </p>
    </>
  );
}

/** The limits set for single apps, which count only what that app started. */
function AppLimitList({
  apps,
  busy,
  onLower,
}: {
  apps: SwarmLimitsView['apps'];
  busy: boolean;
  onLower: (form: Form, micros: number, app: AppLimits) => void;
}) {
  if (apps.length === 0) return null;
  return (
    <>
      <h3>Limits for single apps</h3>
      {apps.map((app) => (
        <section key={app.clientId} class="swarm-app-limits" aria-label={`Limits of app ${app.clientId}`}>
          <h4>{app.clientId}</h4>
          <KeyValues items={limitRows(app)} />
          <details class="swarm-more">
            <summary>Lower the limits of this app</summary>
            {FORMS.map((form) => (
              <LowerLimit
                key={`${form.kind} ${app[form.field]}`}
                form={form}
                app={app.clientId}
                currentMicros={app[form.field]}
                busy={busy}
                onLower={(micros) => onLower(form, micros, app)}
              />
            ))}
          </details>
        </section>
      ))}
    </>
  );
}

/**
 * What the runs of the day cost, and the limits of the person. Here a limit can only be set or lowered.
 * Raising or removing one happens on the account page, so a script in this page cannot do it.
 */
export function SpendingPanel({
  limits,
  now,
  onChanged,
}: {
  limits: ResourceState<SwarmLimitsView>;
  now: number;
  onChanged: () => void;
}) {
  const { client } = useConsole();
  const lowering = useChange<SwarmLimitsLoweredView>();
  const stopping = useChange<unknown>();
  const busy = lowering.busy !== null || stopping.busy !== null;
  // Saving rebuilds the form, so the focus moves on to what the change did.
  const outcome = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (lowering.last) outcome.current?.focus();
  }, [lowering.last]);
  const lower = async ({ field, name }: Form, micros: number, app?: AppLimits) => {
    stopping.clear();
    await lowering.run(app ? `${name} of app ${app.clientId}` : name, () =>
      client.post('POST /swarm/limits/lower', {}, { [field]: micros, ...(app ? { clientId: app.clientId } : {}) }),
    );
    onChanged();
  };
  const stop = async (runId: string) => {
    await stopping.run('Stop this run', () =>
      client.post('POST /swarm/runs/{runId}/commands', { runId }, { action: 'cancel' }),
    );
    onChanged();
  };
  return (
    <Panel title="Spending" id="swarm-spending">
      {lowering.last ? (
        <div ref={outcome} tabIndex={-1}>
          <ChangeOutcome
            label={lowering.last.label}
            result={lowering.last.result}
            success={({ workingRuns }) => (
              <>
                <p>Saved. This applies to runs that start from now on.</p>
                {stopping.last?.result.ok
                  ? null
                  : workingRuns.map((run) => (
                      <div key={run.runId}>
                        <p>“{titleOf(run.goal)}” is still working under the terms it started with.</p>
                        <ConfirmButton
                          label="Stop this run"
                          keepLabel="Keep it running"
                          busy={busy}
                          consequences="Its agents stop and cannot continue. The results of a private run are deleted at once."
                          onConfirm={() => stop(run.runId)}
                        />
                      </div>
                    ))}
              </>
            )}
          />
        </div>
      ) : null}
      {stopping.last ? (
        <ChangeOutcome
          label={stopping.last.label}
          result={stopping.last.result}
          success={() => 'Stopping. Its agents are being told now.'}
        />
      ) : null}
      <Resource state={limits} now={now} label="your spending and limits">
        {(data) => {
          const settings = safeExternalUrl(data.settingsUrl);
          const limited = FORMS.some(({ field }) => data[field] !== null) || data.apps.length > 0;
          return (
            <>
              <Today data={data} />
              {FORMS.map((form) => (
                <LowerLimit
                  key={`${form.kind} ${data[form.field]}`}
                  form={form}
                  currentMicros={data[form.field]}
                  busy={busy}
                  onLower={(micros) => lower(form, micros)}
                />
              ))}
              <AppLimitList apps={data.apps} busy={busy} onLower={lower} />
              {limited ? (
                settings ? (
                  <p class="swarm-controls">
                    <a class="button" href={settings} target="_blank" rel="noopener noreferrer">
                      Raise or remove on your account page
                    </a>
                  </p>
                ) : (
                  <p class="meta">This gateway has no page to raise or remove a limit. Ask whoever runs it.</p>
                )
              ) : (
                <p class="meta">A limit you set here applies at once. Only you can raise or remove it later.</p>
              )}
            </>
          );
        }}
      </Resource>
    </Panel>
  );
}
