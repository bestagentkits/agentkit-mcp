import type { SubscriptionAccountUsage, SubscriptionBindingView } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useContext, useEffect, useId, useRef, useState } from 'preact/hooks';
import { type Column, DataTable, type InputEvent, RenewSignIn, Status, Time } from '../components.js';
import { Dismissable } from '../dismiss.js';
import {
  confirmationMatches,
  DELETE_CONFIRMATION,
  deciderBlock,
  freshnessTone,
  localTime,
  MANAGE_SUBSCRIPTIONS,
  meterValue,
  percentLabel,
  remainingTone,
  windowLabel,
} from '../subscriptions.js';

/** Explains why the subscription pages cannot be used with this session, before any request. */
export function DeciderNotice({ scopes }: { scopes: readonly string[] }) {
  const renew = useContext(RenewSignIn)(MANAGE_SUBSCRIPTIONS);
  const reason = deciderBlock(scopes);
  if (!reason) return null;
  return (
    <div class="notice notice-warn" role="status">
      <strong>Subscriptions are not available in this session.</strong>{' '}
      {renew && !scopes.includes(MANAGE_SUBSCRIPTIONS) ? (
        <>
          This session does not hold {MANAGE_SUBSCRIPTIONS}.{' '}
          <a href={renew} data-native="true">
            Sign in again to enable
          </a>
        </>
      ) : (
        reason
      )}
    </div>
  );
}

/**
 * A remaining percentage as a native meter with the figure beside it in text, so the value never
 * depends on color or the bar alone; unknown is written out, never drawn as an empty bar.
 */
export function Remaining({ percent, freshness }: { percent: number | null; freshness: string }) {
  const value = meterValue(percent);
  const label = percentLabel(percent);
  return (
    <span class="remaining">
      {value === null ? null : (
        <meter min={0} max={100} low={10} high={25} optimum={100} value={value} aria-hidden="true" />
      )}
      <Status tone={remainingTone(percent, freshness)}>{value === null ? 'unknown' : `${label} left`}</Status>
    </span>
  );
}

type WindowRow = SubscriptionAccountUsage['pools'][number]['windows'][number] & { key: string };

/** The quota of one account: a table per pool, each window with remaining, reset in local time and freshness. */
export function QuotaTables({ usage, now }: { usage: SubscriptionAccountUsage; now: number }) {
  if (usage.pools.length === 0) {
    return (
      <p class="empty-state">
        No device has reported this account yet. Figures appear once a paired device sends its first reading.
      </p>
    );
  }
  const columns: Column<WindowRow>[] = [
    { header: 'Window', render: (w) => windowLabel(w.kind, w.durationSeconds) },
    { header: 'Remaining', render: (w) => <Remaining percent={w.remainingPercent} freshness={w.freshness} /> },
    { header: 'Used', render: (w) => percentLabel(w.usedPercent), numeric: true },
    {
      header: 'Resets (your time)',
      render: (w) => (w.resetAt ? <time dateTime={w.resetAt}>{localTime(w.resetAt)}</time> : 'unknown'),
    },
    { header: 'Freshness', render: (w) => <Status tone={freshnessTone(w.freshness)}>{w.freshness}</Status> },
    {
      header: 'Observed',
      render: (w) => (
        <>
          <Time value={w.provenance.observedAt} now={now} />
          <div class="meta">
            {w.provenance.sourceKind} via {w.provenance.integration}
          </div>
        </>
      ),
    },
  ];
  return (
    <>
      {usage.pools.map((pool) => {
        const caption = `Group ${pool.group}${pool.workspace ? `, workspace ${pool.workspace}` : ''}: ${pool.reporters} reporting ${pool.reporters === 1 ? 'device' : 'devices'}, counted once`;
        return (
          <DataTable
            key={`${pool.workspace ?? ''}/${pool.group}`}
            caption={caption}
            columns={columns}
            rows={pool.windows.map((w, index) => ({ ...w, key: `${w.kind}-${index}` }))}
            rowKey={(w) => w.key}
            empty="This group reports no window."
          />
        );
      })}
      {usage.truncated ? <p class="meta">Older observations were left out.</p> : null}
    </>
  );
}

/** Tone of a binding (device) status. */
export const bindingTone = (status: SubscriptionBindingView['status']) =>
  status === 'linked' ? 'ok' : status === 'pending' ? 'warn' : 'unknown';

/**
 * A destructive change behind an explicit confirmation: the first button opens a panel that says
 * what goes, and the change runs only after the person types the confirmation word. Leaving the
 * panel, by any way, changes nothing.
 */
export function ConfirmDestructive({
  label,
  busy,
  disabled,
  consequences,
  onConfirm,
}: {
  label: string;
  busy: boolean;
  disabled?: boolean;
  consequences: ComponentChildren;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const opener = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  // Unique per instance: two labels that differ only in punctuation never share an element id.
  const id = `confirm-${useId()}`;
  // Focus lands in the confirmation, so a keyboard user can type at once.
  useEffect(() => {
    if (open) field.current?.focus();
  }, [open]);
  if (!open) {
    return (
      <button type="button" class="danger" ref={opener} disabled={disabled || busy} onClick={() => setOpen(true)}>
        {label}…
      </button>
    );
  }
  const close = () => {
    setOpen(false);
    setTyped('');
  };
  const ready = !busy && confirmationMatches(typed);
  const confirm = () => {
    onConfirm();
    close();
  };
  return (
    <Dismissable
      tag="fieldset"
      class="confirm-panel"
      aria-labelledby={`${id}-title`}
      onDismiss={close}
      returnTo={() => opener.current}
    >
      <h3 class="confirm-title" id={`${id}-title`}>
        {label}?
      </h3>
      <div>{consequences}</div>
      <label class="field-label" for={`${id}-input`}>
        Type <code>{DELETE_CONFIRMATION}</code> to confirm
      </label>
      <input
        id={`${id}-input`}
        ref={field}
        autocomplete="off"
        spellcheck={false}
        value={typed}
        onInput={(event: InputEvent) => setTyped(event.currentTarget.value)}
        // Not a form of its own: some of these sit inside one, which Enter must not send.
        onKeyDown={(event: KeyboardEvent) => {
          if (event.key !== 'Enter' || event.isComposing) return;
          event.preventDefault();
          if (ready) confirm();
        }}
      />
      <div class="actions">
        <button type="button" class="danger" disabled={!ready} aria-busy={busy} onClick={confirm}>
          {busy ? 'Working…' : label}
        </button>
        <button type="button" class="ghost" onClick={close}>
          Cancel
        </button>
      </div>
    </Dismissable>
  );
}

/** Pagination links for an offset page. */
export function Pager({
  offset,
  nextOffset,
  pageSize,
  link,
}: {
  offset: number;
  nextOffset: number | null;
  pageSize: number;
  link: (offset: number | undefined) => string;
}) {
  if (offset === 0 && nextOffset === null) return null;
  return (
    <nav class="actions" aria-label="Pages">
      {offset > 0 ? <a href={link(Math.max(0, offset - pageSize) || undefined)}>Previous page</a> : null}
      {nextOffset !== null ? <a href={link(nextOffset)}>Next page</a> : null}
    </nav>
  );
}
