import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { InputEvent } from '../components.js';
import { Dismissable } from '../dismiss.js';
import { formatTime, relativeTime } from '../format.js';
import { Icon, type IconName } from '../icons.js';
import {
  boundText,
  budgetMoney,
  countAmounts,
  diffLineKind,
  formatMoney,
  limitCovers,
  parseCap,
  spendAmounts,
  spendSplit,
  suggestedCap,
} from '../swarm.js';

/** Granted to a person's own sign-in; an agent that may start runs never holds it. */
export const MANAGE_SWARM = 'swarm:manage';

/** How long ago, with the exact UTC time one hover away: short enough for a line on a phone. */
export function Ago({ value, now }: { value: number; now: number }) {
  return (
    <time dateTime={new Date(value).toISOString()} title={formatTime(value) ?? undefined}>
      {relativeTime(value, Math.max(now, value))}
    </time>
  );
}

/** A button that asks once, in place. Focus lands on the way out, so a second Enter changes nothing. */
export function ConfirmButton({
  label,
  keepLabel,
  busy,
  consequences,
  onConfirm,
  icon,
}: {
  /** Where the header has no room for words, the icon stands for the label, which stays its name. */
  icon?: IconName;
  label: string;
  keepLabel: string;
  busy: boolean;
  consequences: ComponentChildren;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const title = useId();
  useEffect(() => {
    if (open) keep.current?.focus();
  }, [open]);
  if (!open) {
    return (
      <button type="button" class="danger" ref={opener} disabled={busy} onClick={() => setOpen(true)}>
        {icon ? <Icon name={icon} /> : null}
        <span class={icon ? 'swarm-btn-text' : undefined}>{label}…</span>
      </button>
    );
  }
  return (
    <Dismissable
      tag="fieldset"
      class="confirm-panel"
      aria-labelledby={title}
      onDismiss={() => setOpen(false)}
      returnTo={() => opener.current}
    >
      <h3 class="confirm-title" id={title}>
        {label}?
      </h3>
      <div>{consequences}</div>
      <div class="actions">
        <button
          type="button"
          class="danger"
          disabled={busy}
          onClick={() => {
            setOpen(false);
            onConfirm();
          }}
        >
          {label}
        </button>
        <button type="button" ref={keep} onClick={() => setOpen(false)}>
          {keepLabel}
        </button>
      </div>
    </Dismissable>
  );
}

export const STOP_APP = 'Stop this app';
export const APP_STOPPED =
  'This app is stopped. Its runs are told to stop, and it cannot start new ones until you allow it again.';

/** Stops everything one app started, and keeps it from starting more. */
export function StopApp({ busy, onConfirm }: { busy: boolean; onConfirm: () => void }) {
  return (
    <ConfirmButton
      label={STOP_APP}
      keepLabel="Keep the app"
      busy={busy}
      consequences="Every run this app started stops and cannot continue, its requests are taken back, and it cannot start runs until you allow it again on the Swarm page. It also loses sight of its earlier results for good; you keep them. Your other apps go on."
      onConfirm={onConfirm}
    />
  );
}

/** What a run with several issues or tasks does, in order. Titles in it are plain text of other people. */
export function Plan({ lines }: { lines: readonly string[] }) {
  return (
    <ul>
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

/** A reservation limits new work until it settles. It is separate from the simulated charge. */
export function Budget({ spend, profile, counts }: Pick<SwarmRunView, 'spend' | 'profile' | 'counts'>) {
  const { capMicros, heldMicros, unknownMicros, remainingMicros, workspaceMicros } = spend;
  const split = spendSplit(spend);
  return (
    <>
      {capMicros === null || remainingMicros === null ? null : (
        <meter
          class="swarm-meter"
          min={0}
          max={capMicros}
          value={capMicros - remainingMicros}
          aria-label="Limit in use"
        >
          {budgetMoney(capMicros - remainingMicros)} of {budgetMoney(capMicros)}
        </meter>
      )}
      <dl class="swarm-amounts">
        {[...spendAmounts(spend), ...(counts ? countAmounts(counts) : [])].map(([name, amount]) => (
          <div key={name}>
            <dt class="swarm-amount-name">{name}</dt>
            <dd class="swarm-amount">{amount}</dd>
          </div>
        ))}
      </dl>
      {split ? <p class="meta">{split}</p> : null}
      {heldMicros > 0 || unknownMicros > 0 ? (
        <p class="meta">
          Reserved and unconfirmed amounts are pending estimates. They stay separate from the simulated charge.
        </p>
      ) : null}
      <p class="meta">
        {capMicros !== null && workspaceMicros !== undefined && profile === 'coding' ? `${limitCovers(true)} ` : ''}
        These are test prices. AgentKit charges nothing.
      </p>
    </>
  );
}

/** Raise the limit of a run to a typed amount; the suggested one works as it is. */
export function RaiseCap({
  capMicros,
  maxMicros,
  busy,
  onRaise,
}: {
  capMicros: number;
  /** The most the gateway takes for this run. */
  maxMicros: number;
  busy: boolean;
  onRaise: (capMicros: number) => void;
}) {
  const [text, setText] = useState((suggestedCap(capMicros, maxMicros) / 1_000_000).toFixed(2));
  if (capMicros >= maxMicros) {
    return <p class="meta">This run already has the largest limit this gateway allows, {formatMoney(capMicros)}.</p>;
  }
  const next = parseCap(text, capMicros, maxMicros);
  return (
    <form
      class="swarm-raise"
      onSubmit={(event: Event) => {
        event.preventDefault();
        if (next !== null) onRaise(next);
      }}
    >
      <label class="field">
        <span class="field-label">New limit in dollars</span>
        <input
          type="text"
          inputMode="decimal"
          autocomplete="off"
          value={text}
          aria-invalid={next === null}
          aria-describedby="swarm-cap-hint"
          onInput={(event: InputEvent) => setText(event.currentTarget.value)}
        />
      </label>
      <button type="submit" class="primary" disabled={busy || next === null}>
        {next === null ? 'Raise the limit' : `Raise the limit to ${formatMoney(next)}`}
      </button>
      <p class="meta" id="swarm-cap-hint">
        More than {formatMoney(capMicros)}, at most {formatMoney(maxMicros)}.
      </p>
    </form>
  );
}

function CutNote({ cut }: { cut: boolean }) {
  return cut ? <p class="meta">This is long, so only the beginning is shown.</p> : null;
}

/** What an agent wrote, as plain text. Nothing in it is ever markup or a link. */
export function OutputView({ label, text }: { label: string; text: string }) {
  const { lines, cut } = boundText(text);
  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user scrolls it with the arrow keys. */}
      <section class="swarm-output" aria-label={label} tabIndex={0}>
        <pre>{lines.join('\n')}</pre>
      </section>
      <CutNote cut={cut} />
    </>
  );
}

/** A unified diff as plain text, one element per line. Long lines scroll sideways inside it. */
export function DiffView({ label, diff }: { label: string; diff: string }) {
  const { lines, cut } = boundText(diff);
  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user scrolls it with the arrow keys. */}
      <section class="swarm-output swarm-diff" aria-label={label} tabIndex={0}>
        <pre>
          {lines.map((line, index) => (
            <span key={index} class={`diff-${diffLineKind(line)}`}>
              {`${line}\n`}
            </span>
          ))}
        </pre>
      </section>
      <CutNote cut={cut} />
    </>
  );
}
