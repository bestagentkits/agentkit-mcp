import { useEffect, useRef, useState } from 'preact/hooks';
import { FailureNotice, type InputEvent, Locked, RefreshButton, Resource, useNow } from '../components.js';
import { holds } from '../format.js';
import { Icon } from '../icons.js';
import { href, navigate } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useConsole, useResource } from '../state.js';
import { About, CallDetail, DecideLink, RequestDetail } from './inbox-detail.js';
import { PermissionModePanel } from './permission-mode.js';
import { Ago } from './swarm-parts.js';
import {
  callItems,
  historyItems,
  runItems,
  settledToday,
  signInItems,
  startItems,
  type WaitingItem,
} from './waiting-items.js';

export { riskImpact } from './risk.js';

const MANAGE = 'mcp:manage';
const PAGE_SIZE = 50;
export const APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'consumed', 'expired'] as const;

function Items({ items, now, selected }: { items: readonly WaitingItem[]; now: number; selected: string | null }) {
  return (
    <ul class="inbox-items">
      {items.map((item) => (
        <li key={item.key}>
          <a class="inbox-item" href={item.href} aria-current={selected === item.id ? 'true' : undefined}>
            <span class="inbox-icon" aria-hidden="true">
              <Icon name={item.icon} />
            </span>
            <span class="inbox-text">
              <strong>{item.title}</strong>
              <span class="meta">{item.sub}</span>
            </span>
            <span class="inbox-when meta">
              <Ago value={item.at} now={now} />
            </span>
          </a>
          {item.decide ? (
            <span class="inbox-decide">
              <DecideLink id={item.id} label="Decide" />
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** The width from which the list and the chosen item sit side by side. */
const WIDE = '(min-width: 64.01rem)';

function useWide(): boolean {
  const [wide, setWide] = useState(() => window.matchMedia(WIDE).matches);
  useEffect(() => {
    const media = window.matchMedia(WIDE);
    const change = () => setWide(media.matches);
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, []);
  return wide;
}

export function ApprovalsPage({ query }: { query: URLSearchParams }) {
  const { client, session } = useConsole();
  const shell = useShellData();
  const now = useNow();
  const manage = holds(session.scopes, MANAGE);
  const status = APPROVAL_STATUSES.find((value) => value === query.get('status')) ?? 'pending';
  const selected = query.get('approval');
  const request = query.get('request');
  const offsetText = query.get('offset') ?? '';
  const offset = /^\d{1,6}$/.test(offsetText) ? Number(offsetText) : 0;
  // The first page of the waiting calls is the shell's own read; only other views are read here.
  const shared = status === 'pending' && offset === 0;
  const own = useResource(
    manage && !shared ? () => client.get('GET /approvals', {}, { status, limit: PAGE_SIZE, offset }) : null,
    [manage, shared, status, offset],
    60_000,
  );
  const list = shared ? shell.approvals : own;
  const today = status === 'pending' && offset === 0;
  const recent = useResource(
    manage && today ? () => client.get('GET /approvals', {}, { limit: PAGE_SIZE }) : null,
    [manage, today],
    60_000,
  );
  // A call that left the queue is history now.
  const queue = useRef(shell.approvals.last);
  useEffect(() => {
    if (queue.current !== shell.approvals.last && queue.current) recent.reload();
    queue.current = shell.approvals.last;
  }, [shell.approvals.last]);
  const wide = useWide();
  // On a wide screen the first thing that can be answered here is open at once. It stays open after it
  // left the queue, so that what the answer did remains in sight.
  const [pinned, setPinned] = useState<Pick<WaitingItem, 'kind' | 'id'> | null>(null);
  const explicit = Boolean(selected || request);
  const first =
    !explicit && wide && today && !shell.checking
      ? [
          ...startItems(shell.swarmApprovals.last?.data.approvals ?? [], now),
          ...callItems(shell.approvals.last?.data.items ?? [], [], now),
        ][0]
      : undefined;
  useEffect(() => {
    if (explicit || !today) setPinned(null);
    else if (!pinned && first) setPinned({ kind: first.kind, id: first.id });
  }, [explicit, today, first?.id]);

  if (!manage) {
    return (
      <>
        <div class="panel-head">
          <h1>Needs you</h1>
        </div>
        <Locked scope={MANAGE} what="The approval queue" />
      </>
    );
  }
  const connections = shell.connections.last?.data.items ?? [];
  const names = new Map(connections.map(({ id, name }) => [id, name] as const));
  const requests = shell.swarmApprovals.last?.data.approvals ?? [];
  const keep = (extra: Record<string, string | undefined>) =>
    href('/approvals', { status: status === 'pending' ? undefined : status, ...extra });
  const swarmItems =
    offset === 0 ? [...runItems(shell.runs.last?.data.runs ?? [], now), ...startItems(requests, now)] : [];
  const auto = !explicit && wide && today ? (pinned ?? first) : undefined;
  const call = selected ?? (auto?.kind === 'call' ? auto.id : null);
  const start = request ?? (auto?.kind === 'start' ? auto.id : null);
  const chosen = call ?? start;
  const signIns = offset === 0 ? signInItems(connections) : [];
  const settled = today ? settledToday(recent.last?.data.items ?? [], connections, now) : [];
  const reload = () => {
    list.reload();
    shell.approvals.reload();
    shell.connections.reload();
    if (today) recent.reload();
    if (shell.swarm) {
      shell.runs.reload();
      shell.swarmApprovals.reload();
    }
  };
  const pages = (next: number | null) =>
    offset === 0 && next === null ? null : (
      <nav aria-label="Approval pages" class="filters">
        {offset > 0 ? (
          <a class="button" href={keep({ offset: offset > PAGE_SIZE ? String(offset - PAGE_SIZE) : undefined })}>
            Previous page
          </a>
        ) : null}
        {next !== null ? (
          <a class="button" href={keep({ offset: String(next) })}>
            Next page
          </a>
        ) : null}
      </nav>
    );

  return (
    <>
      <div class="panel-head">
        <h1>Needs you</h1>
        <RefreshButton busy={list.loading} onClick={reload} />
      </div>
      <div class={explicit ? 'inbox with-list has-selection' : 'inbox with-list'}>
        <section class="inbox-list" aria-label="Waiting and earlier requests">
          {shell.runs.result && !shell.runs.result.ok ? (
            <FailureNotice failure={shell.runs.result} onRetry={shell.runs.reload} />
          ) : null}
          {shell.swarmApprovals.result && !shell.swarmApprovals.result.ok ? (
            <FailureNotice failure={shell.swarmApprovals.result} onRetry={shell.swarmApprovals.reload} />
          ) : null}
          {status === 'pending' ? (
            <>
              <Items items={[...swarmItems, ...signIns]} now={now} selected={chosen} />
              <Resource state={list} now={now} label="approvals">
                {(data) => (
                  <>
                    <Items
                      items={callItems(data.items, connections, now).map((item) => ({
                        ...item,
                        href: keep({ approval: item.id, offset: offset ? String(offset) : undefined }),
                      }))}
                      now={now}
                      selected={chosen}
                    />
                    {data.items.length === 0 ? <p class="empty-state">No call is waiting for approval.</p> : null}
                    {pages(data.nextOffset)}
                  </>
                )}
              </Resource>
            </>
          ) : (
            <>
              <Items
                items={[
                  ...swarmItems,
                  ...signIns,
                  ...callItems(shell.approvals.last?.data.items ?? [], connections, now),
                ]}
                now={now}
                selected={chosen}
              />
              <h2 class="inbox-heading">{`${status[0]?.toUpperCase()}${status.slice(1)} calls`}</h2>
              <Resource state={list} now={now} label="approvals">
                {(data) => (
                  <>
                    <Items
                      items={historyItems(data.items, connections, now).map((item) => ({
                        ...item,
                        href: keep({ approval: item.id, offset: offset ? String(offset) : undefined }),
                      }))}
                      now={now}
                      selected={chosen}
                    />
                    {data.items.length === 0 ? <p class="empty-state">{`No ${status} approval.`}</p> : null}
                    {pages(data.nextOffset)}
                  </>
                )}
              </Resource>
            </>
          )}
          {settled.length > 0 ? (
            <>
              <h2 class="inbox-heading">Settled today</h2>
              <Items
                items={settled.map((item) => ({ ...item, href: keep({ approval: item.id }) }))}
                now={now}
                selected={chosen}
              />
            </>
          ) : null}
          <label class="field inbox-filter">
            Status
            <select
              value={status}
              onChange={(event: InputEvent) =>
                navigate(
                  href('/approvals', {
                    status: event.currentTarget.value === 'pending' ? undefined : event.currentTarget.value,
                  }),
                  true,
                )
              }
            >
              {APPROVAL_STATUSES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
        </section>
        <div class="inbox-detail">
          {explicit ? (
            <p class="inbox-close">
              <a href={keep({ offset: offset ? String(offset) : undefined })}>Close</a>
            </p>
          ) : null}
          {call ? (
            <section aria-label="Approval details">
              <CallDetail key={call} id={call} />
            </section>
          ) : start ? (
            <section aria-label="Request to start a run">
              <RequestDetail key={start} id={start} />
            </section>
          ) : (
            <About />
          )}
          <PermissionModePanel connections={names} compact />
        </div>
      </div>
    </>
  );
}
