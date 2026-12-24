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
  parseLimit,
  suggestedLimit,
  titleOf,
  usedTodayLabel,
} from '../swarm.js';
import { ConfirmButton } from './swarm-parts.js';

const FORMS = [
  { kind: 'perRun', field: 'perRunMicros', name: 'Limit for each run' },
  { kind: 'perDay', field: 'perDayMicros', name: 'Limit for each day' },
] as const;
type Form = (typeof FORMS)[number];

/** Sets a limit where there is none, or a smaller one. The amount already filled in works as it is. */
function LowerLimit({
  form,
  currentMicros,
  busy,
  onLower,
}: {
  form: Form;
  currentMicros: number | null;
  busy: boolean;
  onLower: (micros: number) => void;
}) {
  const [text, setText] = useState((suggestedLimit(form.kind, currentMicros) / 1_000_000).toFixed(2));
  if (currentMicros !== null && currentMicros <= LIMIT_RANGE.smallest) {
    return <p class="meta">Your {form.name.toLowerCase()} is already the smallest there is.</p>;
  }
  const next = parseLimit(text, currentMicros);
  const verb = currentMicros === null ? 'Set' : 'Lower';
  const hint = `swarm-limit-${form.kind}`;
  return (
    <form
      class="swarm-raise"
      onSubmit={(event: Event) => {
        event.preventDefault();
        if (next !== null) onLower(next);
      }}
    >
      <label class="field">
        <span class="field-label">{form.name}, in dollars</span>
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
        {next === null
          ? `${verb} the limit`
          : `${verb} to ${formatMoney(next)} ${form.kind === 'perRun' ? 'a run' : 'a day'}`}
      </button>
      <p class="meta" id={hint}>
        At least {formatMoney(LIMIT_RANGE.smallest)}
        {currentMicros === null ? '' : `, less than ${formatCap(currentMicros)}`}.
        {form.kind === 'perRun' ? ' It applies to each run. Set a limit for each day to bound the total.' : ''}
      </p>
    </form>
  );
}

function Today({ data }: { data: SwarmLimitsView }) {
  const { usedTodayMicros: used, leftTodayMicros: left, perDayMicros, gatewayPerDayMicros } = data;
  return (
    <>
      {perDayMicros !== null && typeof used === 'number' ? (
        <meter
          class="swarm-meter"
          min={0}
          max={perDayMicros}
          value={Math.min(used, perDayMicros)}
          aria-label="Today’s limit in use"
        >
          {formatMoney(used)} of {formatCap(perDayMicros)}
        </meter>
      ) : null}
      <KeyValues
        items={[
          ['Today', usedTodayLabel(data)],
          ...(left === null ? [] : [['Left today', formatMoney(left)] as [string, string]]),
          ...FORMS.map(({ field, name }): [string, string] => [name, limitAmount(data[field])]),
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
        ]}
      />
      <p class="meta">
        A run counts toward the day it started, with what is still reserved for it.
        {data.simulated ? ` ${limitCovers(true)} These are test prices. AgentKit charges nothing.` : ''}
      </p>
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
  const lower = async ({ field, name }: Form, micros: number) => {
    stopping.clear();
    await lowering.run(name, () => client.post('POST /swarm/limits/lower', {}, { [field]: micros }));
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
          const limited = data.perRunMicros !== null || data.perDayMicros !== null;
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
