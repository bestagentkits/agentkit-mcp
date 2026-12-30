import type { SwarmLimitsLoweredView, SwarmLimitsView } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, KeyValues, Resource } from '../components.js';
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

/** Why what was typed is no lower limit, in words that say what to type; null when it is one. */
export function limitProblem(text: string, currentMicros: number | null): string | null {
  if (parseLimit(text, currentMicros) !== null) return null;
  if (!text.trim()) return 'Enter an amount in dollars.';
  const amount = /^\s*\$?(\d+(?:\.\d{1,2})?)\s*$/.exec(text)?.[1];
  if (amount === undefined) return 'Use digits, with at most two decimals, such as 5 or 7.50.';
  const micros = Math.round(Number(amount) * 1_000_000);
  if (micros < LIMIT_RANGE.smallest) return `The smallest limit is ${formatMoney(LIMIT_RANGE.smallest)}.`;
  if (currentMicros !== null && micros >= currentMicros) {
    return `Enter less than ${formatCap(currentMicros)}: here a limit can only be lowered.`;
  }
  return `The largest limit is ${formatCap(LIMIT_RANGE.largest)}.`;
}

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
  const problem = limitProblem(text, currentMicros);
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
        <span class={app === undefined ? 'visually-hidden' : 'field-label'}>{name}, in dollars</span>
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
      <p class={problem ? 'swarm-raise-problem' : 'meta'} id={hint} aria-live="polite">
        {problem ?? (
          <>
            At least {formatMoney(LIMIT_RANGE.smallest)}
            {currentMicros === null ? '' : `, less than ${formatCap(currentMicros)}`}.
            {form.kind === 'perRun' ? ' It applies to each run. Set a limit for each day to bound the total.' : ''}
          </>
        )}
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

const ROWS = [
  { form: FORMS[1] as Form, title: 'Each day' },
  { form: FORMS[2] as Form, title: 'Each month' },
  { form: FORMS[0] as Form, title: 'Each run' },
];

/** What the period of a limit has used and has left, where the gateway says. */
function usage(form: Form, data: SwarmLimitsView): [string, string][] {
  const { usedTodayMicros, leftTodayMicros, usedThisMonthMicros, leftThisMonthMicros } = data;
  if (form.kind === 'perRun') return [];
  const day = form.kind === 'perDay';
  const used = day ? usedTodayMicros : usedThisMonthMicros;
  const left = day ? leftTodayMicros : leftThisMonthMicros;
  return [
    [day ? 'Today' : 'This month', usedTodayLabel({ usedTodayMicros: used })],
    ...(left === null ? [] : [[day ? 'Left today' : 'Left this month', formatMoney(left)] as [string, string]]),
  ];
}

/** One limit: what it is, how much of it is used, and the field that lowers it. */
function LimitRow({
  form,
  title,
  data,
  busy,
  onLower,
}: {
  form: Form;
  title: string;
  data: SwarmLimitsView;
  busy: boolean;
  onLower: (micros: number) => void;
}) {
  const current = data[form.field];
  const used =
    form.kind === 'perDay' ? data.usedTodayMicros : form.kind === 'perMonth' ? data.usedThisMonthMicros : null;
  return (
    <li class="swarm-limit">
      <div class="swarm-limit-main">
        <h3 class="swarm-limit-title">{title}</h3>
        <KeyValues items={[[form.name, limitAmount(current)], ...usage(form, data)]} />
        {current !== null && typeof used === 'number' ? (
          <Meter
            used={used}
            limit={current}
            label={form.kind === 'perDay' ? 'Today’s limit in use' : 'This month’s limit in use'}
          />
        ) : null}
      </div>
      <LowerLimit key={`${form.kind} ${current}`} form={form} currentMicros={current} busy={busy} onLower={onLower} />
    </li>
  );
}

function ResetTimes({ data }: { data: SwarmLimitsView }) {
  return (
    <p class="meta">
      A new day starts <time dateTime={new Date(data.dayEndsAt).toISOString()}>{dayEndLabel(data.dayEndsAt)}</time>, a
      new month <time dateTime={new Date(data.monthEndsAt).toISOString()}>{monthEndLabel(data.monthEndsAt)}</time>. A
      run counts toward the day and month it started, with what is still reserved for it.
      {data.gatewayPerDayMicros === null
        ? ''
        : ` This gateway allows ${formatCap(data.gatewayPerDayMicros)} for each person and day.`}
      {data.simulated ? ` ${limitCovers(true)}` : ''}
    </p>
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
      <h2>Limits for single apps</h2>
      {apps.map((app) => (
        <section key={app.clientId} class="swarm-app-limits" aria-label={`Limits of app ${app.clientId}`}>
          <h3>{app.clientId}</h3>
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
    <section class="swarm-block" aria-label="Spending">
      <p class="swarm-lead">When a run would pass a limit, Swarm asks you before it goes on.</p>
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
              <div class="swarm-block-head">
                <h2>Limits</h2>
                {data.simulated ? <span class="meta">Test prices. AgentKit charges nothing.</span> : null}
              </div>
              <ul class="swarm-limits">
                {ROWS.map(({ form, title }) => (
                  <LimitRow
                    key={form.kind}
                    form={form}
                    title={title}
                    data={data}
                    busy={busy}
                    onLower={(micros) => lower(form, micros)}
                  />
                ))}
              </ul>
              <ResetTimes data={data} />
              <AppLimitList apps={data.apps} busy={busy} onLower={lower} />
              <div class="swarm-note">
                {limited ? (
                  settings ? (
                    <>
                      <p class="swarm-note-text">
                        Here you can only lower a limit, so a script in this page can never raise one.
                      </p>
                      <a class="button" href={settings} target="_blank" rel="noopener noreferrer">
                        Raise or remove on your account page
                      </a>
                    </>
                  ) : (
                    <p class="swarm-note-text">
                      This gateway has no page to raise or remove a limit. Ask whoever runs it.
                    </p>
                  )
                ) : (
                  <p class="swarm-note-text">
                    A limit you set here applies at once. Only you can raise or remove it later.
                  </p>
                )}
              </div>
            </>
          );
        }}
      </Resource>
    </section>
  );
}
