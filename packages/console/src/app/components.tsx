import { type ComponentChildren, Fragment } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { type ApiResult, type Failure, outcomeUnknown } from './api.js';
import { formatTime, freshness, relativeTime, type Tone } from './format.js';
import { BrandMark } from './icons.js';
import type { ResourceState } from './state.js';

/** A labelled status pill. The text always names the state; color is never the only signal. */
export function Status({ tone, children }: { tone: Tone; children: ComponentChildren }) {
  return <span class={`status status-${tone}`}>{children}</span>;
}

/** The current time, ticking every 30 seconds so relative times and freshness stay honest. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** A timestamp in UTC with its relative age; `unknown` when the value is missing. */
export function Time({ value, now }: { value: string | number | null | undefined; now: number }) {
  const formatted = formatTime(value);
  if (!formatted) return <span class="meta">unknown</span>;
  const iso = new Date(value as string | number).toISOString();
  return (
    <time dateTime={iso} title={formatted}>
      {relativeTime(value, now)} <span class="meta">({formatted})</span>
    </time>
  );
}

const FAILURE_TITLES: Record<Failure['kind'], string> = {
  signed_out: 'Signed out',
  denied: 'Access denied',
  unavailable: 'Unavailable on this gateway',
  missing: 'Not found',
  rate_limited: 'Rate limited',
  offline: 'Offline',
  error: 'Request failed',
};

const FAILURE_TONES: Record<Failure['kind'], 'notice-error' | 'notice-warn' | ''> = {
  signed_out: 'notice-warn',
  denied: 'notice-warn',
  unavailable: '',
  missing: '',
  rate_limited: 'notice-warn',
  offline: 'notice-error',
  error: 'notice-error',
};

/** What a person can do about a failure, or null when the gateway's own message says it all. */
export function failureRemedy(failure: Failure): string | null {
  if (failure.code === 'audit_unavailable') {
    return 'Nothing was changed: the gateway could not record the change in its audit log. Try again later.';
  }
  if (failure.code === 'conflict') {
    return 'Nothing was changed: someone else changed this since the page read it. Check the current values and make the change again.';
  }
  if (failure.code === 'authorization_required') {
    return 'The grant cannot be renewed. Reconnect with OAuth to authorize the connection again.';
  }
  if (failure.code === 'field_not_allowed' || failure.code === 'method_not_allowed') {
    return 'The console does not make this change; use the management API or the ak CLI.';
  }
  if (failure.kind === 'denied') return 'Sign in with a token that holds the scope this view needs.';
  if (failure.kind === 'rate_limited') return `Wait ${failure.retryAfter ?? 60} seconds before retrying.`;
  if (failure.kind === 'unavailable') {
    return failure.status === 503
      ? 'The gateway or the feature is temporarily unavailable, or the operator has not enabled it.'
      : 'The operator has not enabled this feature, or this gateway version does not serve it.';
  }
  return null;
}

/** Explains a failed request: what happened, the gateway's own message, and what to do next. */
export function FailureNotice({ failure, onRetry }: { failure: Failure; onRetry?: () => void }) {
  const remedy = failureRemedy(failure);
  return (
    <div class={`notice ${FAILURE_TONES[failure.kind]}`} role={failure.kind === 'error' ? 'alert' : 'status'}>
      <strong>{FAILURE_TITLES[failure.kind]}</strong>
      {failure.status !== null ? (
        <span class="meta">
          {' '}
          (HTTP {failure.status}, {failure.code})
        </span>
      ) : null}
      <div>{failure.message}</div>
      {remedy ? <div class="meta">{remedy}</div> : null}
      {onRetry && failure.kind !== 'denied' && failure.kind !== 'unavailable' ? (
        <button type="button" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

/**
 * Renders a resource: loading, a failure (with Retry), or the data. When a refresh fails after an
 * earlier success, the old data stays visible under a stale banner instead of disappearing.
 */
export function Resource<T>({
  state,
  now,
  maxAgeMs = 5 * 60_000,
  children,
  label,
}: {
  state: ResourceState<T>;
  now: number;
  maxAgeMs?: number;
  label: string;
  children: (data: T, checkedAt: number) => ComponentChildren;
}) {
  const { result, last, loading, reload } = state;
  if (!result && loading) {
    return (
      <p class="meta" role="status">
        Loading {label}…
      </p>
    );
  }
  if (!result) return null;
  if (result.ok) {
    const fresh = freshness(result.receivedAt, false, now, maxAgeMs);
    return (
      <>
        {fresh === 'stale' ? (
          <div class="notice notice-warn" role="status">
            Last checked <Time value={result.receivedAt} now={now} />; refresh for current data.
          </div>
        ) : null}
        {children(result.data, result.receivedAt)}
      </>
    );
  }
  return (
    <>
      <FailureNotice failure={result} onRetry={reload} />
      {last ? (
        <div>
          <p class="meta">
            <Status tone="warn">stale</Status> Showing {label} from <Time value={last.receivedAt} now={now} />.
          </p>
          {children(last.data, last.receivedAt)}
        </div>
      ) : null}
    </>
  );
}

export interface Column<Row> {
  header: string;
  render: (row: Row) => ComponentChildren;
  numeric?: boolean;
}

/** An accessible data table: caption, column headers with scope, horizontal scroll on small screens. */
export function DataTable<Row>({
  caption,
  columns,
  rows,
  rowKey,
  empty,
}: {
  caption: string;
  columns: readonly Column<Row>[];
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  empty: string;
}) {
  if (rows.length === 0) return <p class="empty-state">{empty}</p>;
  return (
    // A scrolling region must take keyboard focus so it can be scrolled without a pointer.
    // biome-ignore lint/a11y/noNoninteractiveTabindex: the wrapper scrolls; focus is how keyboards scroll it.
    <section class="table-wrap" aria-label={caption} tabIndex={0}>
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.header} scope="col" class={column.numeric ? 'num' : undefined}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)}>
              {columns.map((column) => (
                <td key={column.header} class={column.numeric ? 'num' : undefined}>
                  {column.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function Panel({
  title,
  actions,
  children,
  id,
}: {
  title: string;
  actions?: ComponentChildren;
  children: ComponentChildren;
  id?: string;
}) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section class="panel" aria-labelledby={headingId}>
      <div class="panel-head">
        <h2 id={headingId}>{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** A key/value list; missing values read as `unknown`, never blank. */
export function KeyValues({ items }: { items: readonly [string, ComponentChildren][] }) {
  return (
    <dl class="kv">
      {items.map(([key, value]) => (
        <Fragment key={key}>
          <dt>{key}</dt>
          <dd>{value === null || value === undefined || value === '' ? <span class="meta">unknown</span> : value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/** Explains a view the session may not open, before any request is made. */
export function Locked({ scope, what }: { scope: string; what: string }) {
  return (
    <div class="notice notice-warn" role="status">
      <strong>Access denied.</strong> {what} needs a session with <code>{scope}</code>. Sign out and sign in with a
      token that holds it.
    </div>
  );
}

export function RefreshButton({ onClick, busy }: { onClick: () => void; busy: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={busy} aria-busy={busy}>
      {busy ? 'Refreshing…' : 'Refresh'}
    </button>
  );
}

/** The event of a text input or select change handler. */
export type InputEvent = Event & { readonly currentTarget: HTMLInputElement | HTMLSelectElement };

/**
 * The answer to a change: the caller's success message, or the failure without a Retry button. When
 * no answer arrived, the change may have been applied, so it says the outcome is unknown and asks
 * for a reload instead of offering to send it again.
 */
export function ChangeOutcome<T>({
  label,
  result,
  success,
}: {
  label: string;
  result: ApiResult<T>;
  success: (data: T) => ComponentChildren;
}) {
  if (result.ok) {
    return (
      <div class="notice" role="status">
        {success(result.data)}
      </div>
    );
  }
  return (
    <>
      <FailureNotice failure={result} />
      {outcomeUnknown(result) ? (
        <div class="notice notice-warn" role="alert">
          <strong>Outcome unknown.</strong> The gateway may have applied “{label}”. Reload this page to see the current
          state before trying again; the console never resends a change on its own.
        </div>
      ) : null}
    </>
  );
}

/**
 * The page frame for signed-out states (checking the session, sign-in, a failed session check): the
 * product name above one centered card that is the page's main landmark.
 */
export function AuthFrame({ busy, children }: { busy?: boolean; children: ComponentChildren }) {
  return (
    <div class="auth">
      <p class="auth-brand">
        <BrandMark />
        <span>
          AgentKit MCP <span class="brand-product">Console</span>
        </span>
      </p>
      <main id="main" class="sign-in" tabIndex={-1} aria-busy={busy ? 'true' : undefined}>
        {children}
      </main>
    </div>
  );
}
