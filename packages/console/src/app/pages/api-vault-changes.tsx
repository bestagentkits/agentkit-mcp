import { useEffect, useRef } from 'preact/hooks';
import type { ApiResult } from '../api.js';
import { type DiffView, type DryRunView, effectText } from '../api-vault-views.js';

export function DiffSummary({ diff }: { diff: DiffView }) {
  const rows: [string, string[]][] = [
    ['Operations added', diff.added],
    ['Operations removed', diff.removed],
    ['Operations changed', diff.changed],
    ['Environments added', diff.environments.added],
    ['Environments removed', diff.environments.removed],
    ['Environments changed', diff.environments.changed],
  ];
  const shown = rows.filter(([, names]) => names.length > 0);
  return (
    <>
      {shown.length === 0 ? <p class="meta">No definition changes.</p> : null}
      <ul>
        {shown.map(([label, names]) => (
          <li key={label}>
            {label}:{' '}
            {names.map((name) => (
              <code key={name}>{name} </code>
            ))}
          </li>
        ))}
      </ul>
      {diff.breaking.length > 0 ? (
        <div class="notice notice-warn" role="status">
          <strong>Breaking for callers:</strong>
          <ul>
            {diff.breaking.map((entry) => (
              <li key={entry}>
                <code>{entry}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

/** A change previewed with `dryRun=true`, waiting for the person to confirm it. */
export interface Pending {
  label: string;
  plan: DryRunView;
  commit: () => Promise<ApiResult<unknown>>;
}

export function PendingChange({
  pending,
  busy,
  onConfirm,
  onCancel,
}: {
  pending: Pending;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog class="vault-editor" ref={dialog} onCancel={onCancel} aria-label={`Preview: ${pending.label}`}>
      <h3>Preview: {pending.label}</h3>
      <p class="meta">Nothing has changed yet. Confirming would:</p>
      {pending.plan.effects.length === 0 ? (
        <p>change nothing (the collection already matches).</p>
      ) : (
        <ul>
          {pending.plan.effects.map((effect) => (
            <li key={effect}>{effectText(effect)}</li>
          ))}
        </ul>
      )}
      {pending.plan.diff ? <DiffSummary diff={pending.plan.diff} /> : null}
      <div class="vault-foot">
        <button type="button" class="primary" disabled={busy} onClick={onConfirm}>
          {busy ? 'Applying…' : `Confirm: ${pending.label}`}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </dialog>
  );
}
