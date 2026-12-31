import { type ComponentChildren, createContext, Fragment, type Ref } from 'preact';
import { useContext, useEffect, useState } from 'preact/hooks';
import { type ApiResult, type Failure, outcomeUnknown } from './api.js';
import { useDismiss } from './dismiss.js';
import { formatTime, freshness, relativeTime, type Tone } from './format.js';
import { BrandMark } from './icons.js';
import { useOutcome } from './reveal.js';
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

/**
 * A timestamp as its relative age, with the UTC time on hover; `exact` also writes it out, for places
 * where the exact moment is the point (an expiry, an export window). `unknown` when the value is missing.
 */
export function Time({
  value,
  now,
  exact,
}: {
  value: string | number | null | undefined;
  now: number;
  exact?: boolean;
}) {
  const formatted = formatTime(value);
  if (!formatted) return <span class="meta">unknown</span>;
  const iso = new Date(value as string | number).toISOString();
  return (
    <time dateTime={iso} title={formatted}>
      {relativeTime(value, now)}
      {exact ? <span class="meta"> ({formatted})</span> : null}
    </time>
  );
}

const FAILURE_TITLES: Record<Failure['kind'], string> = {
  signed_out: 'You are signed out',
  denied: 'You can’t do this with this sign-in',
  unavailable: 'Not available here',
  missing: 'Not found',
  rate_limited: 'Too many requests',
  offline: 'No connection',
  error: 'That did not work',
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

/** Plain words for the refusals whose own message is written for developers. */
const PLAIN_FAILURES: Readonly<Record<string, string>> = {
  blocked_destination: 'That address is not allowed. Use a public https address.',
  name_taken: 'Something already has this name. Choose another name.',
  audit_unavailable: 'The gateway could not record the change, so it did not make it.',
};

/** The sentence a person reads: the gateway's own only when nothing plainer fits. */
export function failureMessage(failure: Failure): string {
  if (Object.hasOwn(PLAIN_FAILURES, failure.code)) return PLAIN_FAILURES[failure.code] as string;
  if (failure.kind === 'denied') return 'This needs more permission than this sign-in has.';
  // A missing route means the feature is off here; a 503 carries its own reason.
  if (failure.kind === 'unavailable' && failure.status !== 503) return 'This is not turned on for this gateway.';
  return failure.message;
}

/** What a person can do about a failure, or null when the message says it all. */
export function failureRemedy(failure: Failure): string | null {
  if (failure.code === 'audit_unavailable') return 'Try again in a few minutes.';
  if (failure.code === 'conflict') {
    return 'Nothing was changed: someone else changed this since the page read it. Check the current values and make the change again.';
  }
  if (failure.code === 'authorization_required') {
    return 'Open the server and press Sign in again.';
  }
  if (failure.code === 'field_not_allowed' || failure.code === 'method_not_allowed') {
    return 'Nothing was changed: the console does not make this change.';
  }
  if (failure.kind === 'rate_limited') return `Wait ${failure.retryAfter ?? 60} seconds, then try again.`;
  if (failure.kind === 'unavailable' && failure.status === 503) return 'Try again in a few minutes.';
  return null;
}

/** The codes and the gateway's own words, for whoever is asked for help: folded away. */
export function FailureCode({ status, code, message }: { status: number; code: string; message?: string }) {
  return (
    <details class="meta failure-code">
      <summary>Details</summary>
      HTTP {status}, {code}
      {message ? <div>{message}</div> : null}
    </details>
  );
}

/** The way back in: a fresh sign-in where there is one, else what to do by hand. */
function SignInToManage() {
  const renew = useContext(RenewSignIn)('mcp:manage');
  return renew ? (
    <a class="button" href={renew} data-native="true">
      Sign in with AgentKit to manage this
    </a>
  ) : (
    <div>Sign out, then sign in with an account or token that is allowed to.</div>
  );
}

/** Explains a failed request: what happened in plain words and what to do next. */
export function FailureNotice({
  failure,
  onRetry,
  elementRef,
}: {
  failure: Failure;
  onRetry?: () => void;
  elementRef?: Ref<HTMLDivElement>;
}) {
  const message = failureMessage(failure);
  const remedy = failureRemedy(failure);
  return (
    <div
      ref={elementRef}
      class={`notice ${FAILURE_TONES[failure.kind]}`}
      role={failure.kind === 'error' ? 'alert' : 'status'}
    >
      <strong>{FAILURE_TITLES[failure.kind]}</strong>
      <div>{message}</div>
      {remedy ? <div class="meta">{remedy}</div> : null}
      {failure.kind === 'denied' ? <SignInToManage /> : null}
      {onRetry && failure.kind !== 'denied' && failure.kind !== 'unavailable' ? (
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      ) : null}
      {failure.status !== null ? (
        <FailureCode
          status={failure.status}
          code={failure.code}
          message={message === failure.message ? undefined : failure.message}
        />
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
  stack,
}: {
  /** On a phone each row becomes a labelled block instead of scrolling sideways. */
  stack?: boolean;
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
      <table class={stack ? 'table-stack' : undefined}>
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
                <td key={column.header} class={column.numeric ? 'num' : undefined} data-label={column.header}>
                  {/* One box per cell: a stacked cell lays its label and this side by side. */}
                  <div>{column.render(row)}</div>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** A menu with no room below opens upwards: none of it may end up under the window or the tab bar. */
function placeMenu(menu: HTMLDetailsElement): void {
  menu.classList.remove('opens-up');
  const items = menu.querySelector('.overflow-items');
  if (!items) return;
  const bar = document.querySelector('.tabbar');
  const floor = bar?.getClientRects().length ? bar.getBoundingClientRect().top : window.innerHeight;
  const { bottom, height } = items.getBoundingClientRect();
  if (bottom > floor && menu.getBoundingClientRect().top > height) menu.classList.add('opens-up');
}

/**
 * The "…" menu for a row's or a header's secondary actions. It closes after a choice and as any layer
 * does; its items are ordinary buttons and links, so the keyboard needs nothing special.
 */
export function OverflowMenu({ label, children }: { label: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false);
  const shut = () => {
    if (menu.current) menu.current.open = false;
    setOpen(false);
  };
  const summary = (): HTMLElement | null => menu.current?.querySelector('summary') ?? null;
  const menu = useDismiss<HTMLDetailsElement>(open, shut, { returnTo: summary });
  return (
    <details
      class="overflow-menu"
      ref={menu}
      onToggle={(event) => {
        const node = event.currentTarget;
        if (node.open) placeMenu(node);
        setOpen(node.open);
      }}
      onFocusOut={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && !menu.current?.contains(next)) shut();
      }}
    >
      <summary aria-label={label} title={label}>
        …
      </summary>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a key press on an item clicks it, which lands here. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: the items are buttons and links with their own keys. */}
      <div
        class="overflow-items"
        onClick={(event) => {
          if (!(event.target as Element).closest('button, a')) return;
          shut();
          summary()?.focus();
        }}
      >
        {children}
      </div>
    </details>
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
    <section class="panel" id={id} aria-labelledby={headingId}>
      <div class="panel-head">
        <h2 id={headingId}>{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** A request to give an AI app, with a button that copies it. */
export function CopyPrompt({ text }: { text: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <div class="try-prompt">
      <pre>{text}</pre>
      <button
        type="button"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setFeedback('Copied');
          } catch {
            setFeedback('Select the text above and copy it.');
          }
        }}
      >
        Copy prompt
      </button>{' '}
      <span role="status" class="meta">
        {feedback}
      </span>
    </div>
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

/** The sign-in that would grant a scope this session lacks, or null when no new sign-in offers it. */
export const RenewSignIn = createContext<(scope: string) => string | null>(() => null);

/** Explains a view the session may not open, before any request is made. */
export function Locked({ scope, what }: { scope: string; what: string }) {
  const renew = useContext(RenewSignIn)(scope);
  return (
    <div class="notice notice-warn" role="status">
      <strong>You can’t open this with this sign-in.</strong>
      <div>{what} needs more permission.</div>
      {renew ? (
        <a class="button" href={renew} data-native="true">
          Sign in with AgentKit to manage this
        </a>
      ) : (
        <div>Sign out, then sign in with an account or token that is allowed to.</div>
      )}
      <details class="meta">
        <summary>Details</summary>
        Needs <code>{scope}</code>
      </details>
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
  // A refusal must be seen, however far the press was from where it is written.
  const notice = useOutcome(result, !result.ok);
  if (result.ok) {
    return (
      <div ref={notice} class="notice" role="status">
        {success(result.data)}
      </div>
    );
  }
  return (
    <>
      <FailureNotice failure={result} elementRef={notice} />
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
