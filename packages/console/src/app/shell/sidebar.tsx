import { useEffect, useRef, useState } from 'preact/hooks';
import { NAV, type NavArea, type NavItem, navListed, navLock, renewLink } from '../app.js';
import { versionLabel } from '../format.js';
import { BrandMark, Icon } from '../icons.js';
import { href, type Route } from '../router.js';
import { useConsole } from '../state.js';
import { budgetMoney, runTitle } from '../swarm.js';
import { applyTheme, readTheme, THEME_CHOICES, type ThemeChoice } from '../theme.js';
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

const isCurrent = (item: NavItem, route: Route, query: URLSearchParams): boolean =>
  item.pages.includes(route.page) && (route.page !== 'swarm' || (query.get('view') ?? undefined) === item.view);

/** The sidebar area the page belongs to. `/swarm?view=...` settings count as Settings, not Sessions. */
export function currentArea(page: Route['page'], query: URLSearchParams): NavArea | null {
  const view = page === 'swarm' ? (query.get('view') ?? undefined) : undefined;
  const settingsView = view !== undefined && NAV.some(({ items }) => items.some((item) => item.view === view));
  for (const { area, items } of NAV) {
    if (items.some((item) => item.pages.includes(page) && (page !== 'swarm' || (area === 'settings') === settingsView)))
      return area;
  }
  return null;
}

function useListed() {
  const { session, capabilities } = useConsole();
  return (area: NavArea, supported: readonly string[] | undefined) =>
    (NAV.find((section) => section.area === area)?.items ?? [])
      .filter((item) => navListed(item, capabilities?.modules))
      .map((item) => ({ item, lock: navLock(item, session.scopes, supported) }));
}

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
          <small>{renew ? 'Sign in again to enable' : lock}</small>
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
        {runs.map((run) => (
          <li key={run.runId}>
            <a class="nav-link" href={href(`/swarm/${encodeURIComponent(run.runId)}`)}>
              <span class={`run-dot ${run.finished ? 'done' : 'live'}`} aria-hidden="true" />
              <span class="nav-label one-line" dir="auto">
                {runTitle(run, Date.now())}
              </span>
            </a>
          </li>
        ))}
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

const THEME_LABELS: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' };

function useTheme() {
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  return {
    theme,
    choose(next: ThemeChoice) {
      setTheme(next);
      applyTheme(next);
    },
  };
}

function AccountMenu(props: ShellProps) {
  const { identity, signOut } = props;
  const { capabilities } = useConsole();
  const listed = useListed();
  const { theme, choose } = useTheme();
  const menu = useRef<HTMLDetailsElement>(null);
  const settings = listed('settings', props.supported).find(({ lock }) => !lock);

  // A click elsewhere, Escape or a navigation closes the menu.
  useEffect(() => {
    const close = (event: Event) => {
      const node = menu.current;
      if (!node?.open) return;
      if (event instanceof KeyboardEvent ? event.key === 'Escape' : !node.contains(event.target as Node)) {
        node.open = false;
        if (event instanceof KeyboardEvent) node.querySelector('summary')?.focus();
      }
    };
    document.addEventListener('click', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('click', close);
      document.removeEventListener('keydown', close);
    };
  }, []);
  useEffect(() => {
    if (menu.current) menu.current.open = false;
  }, [props.route, props.query.toString()]);

  return (
    <div class="account-row">
      <details class="account" ref={menu}>
        <summary title={identity}>
          <span class="who-avatar" aria-hidden="true">
            {identity.trim().charAt(0).toUpperCase() || '?'}
          </span>
          <span class="visually-hidden">Account: </span>
          <span class="who-id" dir="auto">
            {identity}
          </span>
        </summary>
        <div class="account-menu">
          <p class="account-name" dir="auto">
            {identity}
          </p>
          <fieldset class="segmented">
            <legend>Theme</legend>
            {THEME_CHOICES.map((choice) => (
              <label key={choice}>
                <input type="radio" name="theme" checked={theme === choice} onChange={() => choose(choice)} />
                <span>{THEME_LABELS[choice]}</span>
              </label>
            ))}
          </fieldset>
          {settings ? (
            <a class="menu-item" href={href(settings.item.path)}>
              <Icon name="settings" />
              Settings
            </a>
          ) : null}
          <button type="button" class="menu-item ghost sign-out" onClick={signOut}>
            <Icon name="sign-out" />
            Sign out
          </button>
          {capabilities ? (
            <p class="account-env">
              <span>{capabilities.server.environment} gateway</span>
              <span class="mono">{versionLabel(capabilities.server.version)}</span>
            </p>
          ) : null}
        </div>
      </details>
      <button
        type="button"
        class="ghost icon-button theme-toggle"
        title={theme === 'dark' ? 'Use the light theme' : 'Use the dark theme'}
        onClick={() => choose(theme === 'dark' ? 'light' : 'dark')}
      >
        <Icon name={theme === 'dark' ? 'sun' : 'moon'} />
        <span class="visually-hidden">Toggle theme</span>
      </button>
      <StopButton {...props} />
    </div>
  );
}

function StopButton({ canStop, askStop, iconOnly }: ShellProps & { iconOnly?: boolean }) {
  if (!canStop) return null;
  return (
    <button
      type="button"
      class={iconOnly ? 'ghost icon-button stop-button' : 'ghost stop-button'}
      data-stop-agents
      onClick={(event) => askStop(event.currentTarget)}
    >
      <Icon name="stop" />
      {iconOnly ? <span class="visually-hidden">Stop all agents</span> : <span>Stop all</span>}
    </button>
  );
}

export function Sidebar(props: ShellProps & { onSearch: () => void }) {
  return (
    <nav id="sidenav" class="sidenav" aria-label="Console">
      <a class="brand" href={href('')}>
        <BrandMark />
        <span class="brand-name">AgentKit</span>
      </a>
      <button type="button" class="search-button" onClick={props.onSearch} aria-keyshortcuts="Control+K Meta+K">
        <Icon name="search" />
        <span>Search</span>
        <kbd>⌘K</kbd>
      </button>
      <WorkLinks {...props} />
      <AreaLinks {...props} areas={['skills', 'servers', 'vault', 'activity', 'settings']} />
      <RecentSessions />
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
    <header class="topbar">
      <a class="brand" href={href('')}>
        <BrandMark />
        <span class="brand-name">AgentKit</span>
      </a>
      <div class="topbar-end">
        <button type="button" class="ghost icon-button" onClick={props.onSearch}>
          <Icon name="search" />
          <span class="visually-hidden">Search</span>
        </button>
        <StopButton {...props} iconOnly />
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

/** The sections of an area as tabs above the page. */
export function AreaTabs({ area, route, query, renewable, supported }: ShellProps & { area: NavArea | null }) {
  const listed = useListed();
  if (!area || area === 'main' || area === 'vault') return null;
  const entries = listed(area, supported);
  if (entries.length < 2) return null;
  const label = NAV.find((section) => section.area === area)?.label;
  return (
    <nav class="area-tabs" aria-label={`${label} sections`}>
      <ul>
        {entries.map(({ item, lock }) => (
          <li key={item.path}>
            <NavLink item={item} current={isCurrent(item, route, query)} lock={lock} renewable={renewable} />
          </li>
        ))}
      </ul>
    </nav>
  );
}
