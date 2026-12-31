import { NAV, type NavArea, type NavItem, navListed, navLock, renewLink } from '../app.js';
import { BrandMark, Icon } from '../icons.js';
import { IncidentBadge } from '../pages/activity-header.js';
import { href, type Route, viewOf } from '../router.js';
import { useConsole } from '../state.js';
import { budgetMoney, neededFrom, runStatus, runTitle } from '../swarm.js';
import { AccountMenu, StopButton } from './account-menu.js';
import { useShellData } from './data.js';

export interface ShellProps {
  route: Route;
  query: URLSearchParams;
  identity: string;
  renewable: readonly string[];
  supported: readonly string[] | undefined;
  canStop: boolean;
  askStop: (button: HTMLButtonElement | null) => void;
  signOut: () => void;
}

export const isCurrent = (item: NavItem, route: Route, query: URLSearchParams): boolean =>
  item.pages.includes(route.page) && (route.page !== 'swarm' || viewOf(query) === item.view);

/** The sidebar area the page belongs to. `/swarm?view=...` settings count as Settings, not Sessions. */
export function currentArea(page: Route['page'], query: URLSearchParams): NavArea | null {
  const view = page === 'swarm' ? viewOf(query) : undefined;
  const settingsView = view !== undefined && NAV.some(({ items }) => items.some((item) => item.view === view));
  for (const { area, items } of NAV) {
    if (items.some((item) => item.pages.includes(page) && (page !== 'swarm' || (area === 'settings') === settingsView)))
      return area;
  }
  return null;
}

export function useListed() {
  const { session, capabilities } = useConsole();
  return (area: NavArea, supported: readonly string[] | undefined) =>
    (NAV.find((section) => section.area === area)?.items ?? [])
      .filter((item) => navListed(item, capabilities?.modules))
      .map((item) => ({ item, lock: navLock(item, session.scopes, supported) }));
}

/** A lock as a person reads it; the scope it names stays in the tooltip. */
const lockWords = (lock: string | null) => (lock?.startsWith('needs ') ? 'Needs more permission' : lock);

/** One sidebar or menu link: current, locked with its reason, or a fresh sign-in that would unlock it. */
function NavLink({
  item,
  label = item.label,
  current,
  lock,
  renewable,
  badge,
}: {
  item: NavItem;
  label?: string;
  current: boolean;
  lock: string | null;
  renewable: readonly string[];
  badge?: preact.ComponentChildren;
}) {
  const renew = renewLink(item, lock, renewable);
  if (renew || lock) {
    const content = (
      <>
        <Icon name={item.icon} />
        <span class="nav-label">
          {label}
          <small title={lock ?? undefined}>{renew ? 'Sign in again to enable' : lockWords(lock)}</small>
        </span>
      </>
    );
    return renew ? (
      <a class="nav-link" href={renew} data-native="true">
        {content}
      </a>
    ) : (
      <span class="nav-locked" aria-disabled="true">
        {content}
      </span>
    );
  }
  return (
    <a class="nav-link" href={href(item.path)} aria-current={current ? 'page' : undefined}>
      <Icon name={item.icon} />
      <span class="nav-label">{label}</span>
      {badge}
    </a>
  );
}

/** One link per area: the first entry the session can open stands for the whole area. */
function AreaLinks({ areas, route, query, renewable, supported }: ShellProps & { areas: readonly NavArea[] }) {
  const listed = useListed();
  const data = useShellData();
  const here = currentArea(route.page, query);
  return (
    <ul>
      {areas.map((area) => {
        const section = NAV.find((entry) => entry.area === area);
        const entries = listed(area, supported);
        const first = entries.find(({ lock }) => !lock) ?? entries[0];
        if (!section || !first) return null;
        return (
          <li key={area}>
            <NavLink
              item={first.item}
              label={section.label}
              current={here === area}
              lock={first.lock}
              renewable={renewable}
              badge={
                area === 'servers' && data.troubled.length ? (
                  <span class="nav-dot">
                    <span class="visually-hidden">{data.troubled.length} need attention</span>
                  </span>
                ) : null
              }
            />
          </li>
        );
      })}
    </ul>
  );
}

function WorkLinks({ route, query, renewable, supported }: ShellProps) {
  const listed = useListed();
  const data = useShellData();
  const active = data.runs.last?.data.runs.filter((run) => !run.finished).length ?? 0;
  return (
    <ul>
      {listed('main', supported).map(({ item, lock }) => (
        <li key={item.path}>
          <NavLink
            item={item}
            current={isCurrent(item, route, query)}
            lock={lock}
            renewable={renewable}
            badge={
              item.path === '/approvals' && data.waiting?.count ? (
                <span class="nav-badge">
                  {data.waiting.count}
                  {data.waiting.more ? '+' : ''}
                </span>
              ) : item.path === '/swarm' && active ? (
                <span class="nav-count">{active}</span>
              ) : null
            }
          />
        </li>
      ))}
    </ul>
  );
}

/** What a recent session's mark says: it waits for the person, works, is done, failed or ended short. */
export function sessionMark(run: Parameters<typeof runStatus>[0]): 'needs' | 'live' | 'done' | 'failed' | 'ended' {
  if (neededFrom(run)) return 'needs';
  if (!run.finished) return 'live';
  if (run.state === 'completed') return 'done';
  return runStatus(run).tone === 'error' ? 'failed' : 'ended';
}

/** The keys that open search, as this computer names them. */
export const searchKeys = (platform: string): string => (/Mac|iPhone|iPad|iPod/.test(platform) ? '⌘K' : 'Ctrl K');

function RecentSessions() {
  const data = useShellData();
  const runs = data.runs.last?.data.runs.slice(0, 3) ?? [];
  if (!runs.length) return null;
  return (
    <div class="recent">
      <p class="nav-group" id="recent-title">
        Recent sessions
      </p>
      <ul aria-labelledby="recent-title">
        {runs.map((run) => {
          const mark = sessionMark(run);
          const { label } = runStatus(run);
          const title = runTitle(run, Date.now());
          return (
            <li key={run.runId}>
              <a class="nav-link" href={href(`/swarm/${encodeURIComponent(run.runId)}`)} title={`${title}: ${label}`}>
                <span class={`run-mark ${mark}`} aria-hidden="true">
                  {mark === 'done' ? <Icon name="check-circle" /> : null}
                </span>
                <span class="nav-label one-line" dir="auto">
                  {title}
                </span>
                <span class="visually-hidden">: {label}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Today's spend against the day limit, only when the gateway reports both. Test prices: nothing is charged. */
function SpendToday() {
  const { limits } = useShellData();
  const view = limits.last?.data;
  const used = view?.usedTodayMicros;
  if (used === null || used === undefined) return null;
  const limit = view?.perDayMicros ?? view?.gatewayPerDayMicros ?? null;
  return (
    <a class="spend" href={href('/swarm', { view: 'spending' })} title="Test prices: AgentKit charges nothing yet">
      <span class="spend-label">Spent today</span>
      <span class="spend-amount">
        <strong>{budgetMoney(used)}</strong>
        {limit === null ? '' : ` of ${budgetMoney(limit)}`}
      </span>
      {limit ? <meter min={0} max={limit} value={Math.min(used, limit)} aria-label="Spent of today's limit" /> : null}
    </a>
  );
}

export function Sidebar(props: ShellProps & { onSearch: () => void; onNavigate: () => void }) {
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: only links are listened for; Enter on a link clicks it.
    <nav
      id="sidenav"
      class="sidenav"
      aria-label="Console"
      onClick={(event) => {
        // Also the link of the page already open, which changes no address.
        if ((event.target as Element).closest('a')) props.onNavigate();
      }}
    >
      <a class="brand" href={href('')}>
        <BrandMark />
        <span class="brand-name">AgentKit</span>
      </a>
      <button type="button" class="search-button" onClick={props.onSearch} aria-keyshortcuts="Control+K Meta+K">
        <Icon name="search" />
        <span>Search</span>
        <kbd>{searchKeys(navigator.platform || navigator.userAgent)}</kbd>
      </button>
      <div class="sidenav-scroll">
        <WorkLinks {...props} />
        <AreaLinks {...props} areas={['skills', 'servers', 'databases', 'vault', 'activity', 'settings']} />
        <RecentSessions />
      </div>
      <div class="sidenav-foot">
        <SpendToday />
        <AccountMenu {...props} />
      </div>
    </nav>
  );
}

/** The phone's header: the logo, search and Stop all stay in reach on every page. */
export function TopBar(props: ShellProps & { menuOpen: boolean; onMenu: () => void; onSearch: () => void }) {
  return (
    <header class="topbar" inert={props.menuOpen}>
      <a class="brand" href={href('')}>
        <BrandMark />
        <span class="brand-name">AgentKit</span>
      </a>
      <div class="topbar-end">
        <button type="button" class="ghost icon-button" onClick={props.onSearch}>
          <Icon name="search" />
          <span class="visually-hidden">Search</span>
        </button>
        <StopButton {...props} />
      </div>
    </header>
  );
}

/** The phone's bottom bar; "More" opens the whole sidebar. */
export function TabBar(props: ShellProps & { menuOpen: boolean; onMenu: () => void }) {
  const listed = useListed();
  const data = useShellData();
  const work = listed('main', props.supported).filter(({ lock }) => !lock);
  const servers = listed('servers', props.supported).find(({ lock }) => !lock);
  const items = [...work, ...(servers ? [{ item: { ...servers.item, label: 'Servers' }, lock: null }] : [])];
  return (
    <nav class="tabbar" aria-label="Quick links">
      {items.map(({ item }) => (
        <a
          key={item.path}
          href={href(item.path)}
          aria-current={isCurrent(item, props.route, props.query) ? 'page' : undefined}
        >
          <Icon name={item.icon} />
          <span>{item.label}</span>
          {item.path === '/approvals' && data.waiting?.count ? (
            <span class="nav-badge">{data.waiting.count}</span>
          ) : null}
        </a>
      ))}
      <button type="button" aria-expanded={props.menuOpen} aria-controls="sidenav" onClick={props.onMenu}>
        <Icon name="more" />
        <span>More</span>
      </button>
    </nav>
  );
}

/** The sections of an area as tabs above the page; the technical ones wait behind "Advanced". */
export function AreaTabs({ area, route, query, renewable, supported }: ShellProps & { area: NavArea | null }) {
  const listed = useListed();
  if (!area || area === 'main' || area === 'vault' || area === 'databases') return null;
  const entries = listed(area, supported);
  if (entries.length < 2) return null;
  const label = NAV.find((section) => section.area === area)?.label;
  const advanced = entries.filter(({ item }) => item.advanced);
  const tab = ({ item, lock }: (typeof entries)[number]) => (
    <li key={item.path}>
      <NavLink
        item={item}
        current={isCurrent(item, route, query)}
        lock={lock}
        renewable={renewable}
        badge={item.path === '/observability/health' ? <IncidentBadge /> : undefined}
      />
    </li>
  );
  const open = advanced.some(({ item }) => isCurrent(item, route, query));
  return (
    <nav class="area-tabs" aria-label={`${label} sections`}>
      <ul>
        {entries.filter(({ item }) => !item.advanced).map(tab)}
        {advanced.length ? (
          <li class="area-more">
            {/* Keyed so that arriving on one of these pages opens it, and leaving closes it. */}
            <details key={String(open)} open={open}>
              <summary>Advanced</summary>
              <ul>{advanced.map(tab)}</ul>
            </details>
          </li>
        ) : null}
      </ul>
    </nav>
  );
}
