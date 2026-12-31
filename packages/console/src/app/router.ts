import { useEffect, useState } from 'preact/hooks';

/** The console's pages; each has one path under `/console`, so every view is a deep link. */
export type Route =
  | { page: 'ssh' }
  | { page: 'tools' }
  | { page: 'discover' }
  | { page: 'store' }
  | { page: 'library' }
  | { page: 'memory' }
  | { page: 'overview' }
  | { page: 'audit' }
  | { page: 'traces' }
  | { page: 'trace'; traceId: string }
  | { page: 'telemetry' }
  | { page: 'health' }
  | { page: 'diagnostics' }
  | { page: 'databases' }
  | { page: 'database_new' }
  | { page: 'connections' }
  | { page: 'connection_new' }
  | { page: 'setup'; servers: readonly string[] }
  | { page: 'connection'; id: string }
  | { page: 'swarm_cloudflare' }
  | { page: 'api_vault' }
  | { page: 'api_collection'; id: string; enable?: string }
  | { page: 'api_credential_request'; id: string }
  | { page: 'approvals' }
  | { page: 'devices' }
  | { page: 'subscriptions' }
  | { page: 'subscription_account'; id: string }
  | { page: 'subscription_intent'; id: string }
  | { page: 'subscription_pairing'; id: string }
  | { page: 'swarm' }
  | { page: 'swarm_github' }
  | { page: 'swarm_triggers' }
  | { page: 'swarm_run'; id: string; files?: true }
  | { page: 'swarm_preview'; id: string; assignmentId: string }
  | { page: 'permission' }
  | { page: 'not_found' };

export const BASE = '/console';
/** Where a person connects GitHub, and where GitHub sends them back to. */
export const GITHUB_PATH = `${BASE}/swarm/github`;
/** The same page after a console sign-in came between: a path, because a sign-in returns to no query. */
export const GITHUB_INTERRUPTED_PATH = `${GITHUB_PATH}/interrupted`;

/** The first page of an area whose own address has no page. */
const AREA_HOMES: Readonly<Record<string, string>> = {
  [`${BASE}/settings`]: `${BASE}/settings/permission`,
  [`${BASE}/observability`]: `${BASE}/observability/audit`,
  [`${BASE}/skills`]: `${BASE}/skills/library`,
};

/** Where an area's address leads, or undefined for any other path. */
export const areaHome = (pathname: string): string | undefined => AREA_HOMES[pathname.replace(/\/+$/, '')];

/** Parse a console pathname. Unknown paths are `not_found`, never another page. */
export function parseRoute(pathname: string): Route {
  const path = pathname.replace(/\/+$/, '');
  // The second is the approval link an agent is handed for one request.
  if (path === `${BASE}/ssh` || /^\/console\/ssh\/requests\/[^/]+$/.test(path)) return { page: 'ssh' };
  if (path === `${BASE}/tools`) return { page: 'tools' };
  if (path === `${BASE}/settings/permission`) return { page: 'permission' };
  if (path === `${BASE}/discover`) return { page: 'discover' };
  if (path === `${BASE}/skills/store`) return { page: 'store' };
  if (path === `${BASE}/skills/library`) return { page: 'library' };
  if (path === `${BASE}/memory`) return { page: 'memory' };
  if (path === BASE) return { page: 'overview' };
  if (!path.startsWith(`${BASE}/`)) return { page: 'not_found' };
  const parts = path
    .slice(BASE.length + 1)
    .split('/')
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return '';
      }
    });
  // A `.` or `..` parameter would be normalized away by the browser once it is put back in a URL.
  if (parts.some((part) => part === '.' || part === '..')) return { page: 'not_found' };
  const [first, second, third] = parts;
  if (first === 'observability') {
    if (second === 'audit' && parts.length === 2) return { page: 'audit' };
    if (second === 'traces' && parts.length === 2) return { page: 'traces' };
    if (second === 'traces' && third && parts.length === 3) return { page: 'trace', traceId: third };
    if (second === 'telemetry' && parts.length === 2) return { page: 'telemetry' };
    if (second === 'health' && parts.length === 2) return { page: 'health' };
    if (second === 'diagnostics' && parts.length === 2) return { page: 'diagnostics' };
  }
  // `/console/setup/{server}/{server}` is the one link `mcp_diagnose` and a refused run hand to agents.
  if (first === 'setup' && parts.length > 1 && parts.every(Boolean)) {
    return { page: 'setup', servers: [...new Set(parts.slice(1))] };
  }
  if (first === 'databases' && parts.length === 1) return { page: 'databases' };
  if (first === 'databases' && second === 'new' && parts.length === 2) return { page: 'database_new' };
  if (first === 'connections') {
    if (parts.length === 1) return { page: 'connections' };
    // Connection ids are random UUIDs, so `new` never names one.
    if (second === 'new' && parts.length === 2) return { page: 'connection_new' };
    if (second && parts.length === 2) return { page: 'connection', id: second };
  }
  if (first === 'cloudflare' && parts.length === 1) return { page: 'swarm_cloudflare' };
  if (first === 'api-vault') {
    if (parts.length === 1) return { page: 'api_vault' };
    // `/console/api-vault/credential-requests/{id}` is the url `api_credential_request` hands to agents.
    if (second === 'credential-requests' && third && parts.length === 3) {
      return { page: 'api_credential_request', id: third };
    }
    if (second && parts.length === 2) return { page: 'api_collection', id: second };
    // The link an agent gives the owner to switch operations on: `writes`, or names joined by `~`.
    // It is a path, not a query, so it survives signing in first.
    if (second && third === 'enable' && parts[3] && parts.length === 4) {
      return { page: 'api_collection', id: second, enable: parts[3] };
    }
  }
  if (first === 'approvals' && parts.length === 1) return { page: 'approvals' };
  if (first === 'swarm') {
    if (parts.length === 1) return { page: 'swarm' };
    if (second === 'cloudflare' && parts.length === 2) return { page: 'swarm_cloudflare' };
    // The gateway hands this url to agents, and GitHub returns people to it. Run ids are never this word.
    if (second === 'github' && parts.length === 2) return { page: 'swarm_github' };
    if (path === GITHUB_INTERRUPTED_PATH) return { page: 'swarm_github' };
    if (second === 'triggers' && parts.length === 2) return { page: 'swarm_triggers' };
    if (second && parts.length === 2) return { page: 'swarm_run', id: second };
    if (second && third === 'files' && parts.length === 3) return { page: 'swarm_run', id: second, files: true };
    // The new tab that "Open preview" opens.
    if (second && third === 'preview' && parts.length === 4 && parts[3]) {
      return { page: 'swarm_preview', id: second, assignmentId: parts[3] };
    }
  }
  if (first === 'subscriptions') {
    if (second === 'devices' && parts.length === 2) return { page: 'devices' };
    if (parts.length === 1) return { page: 'subscriptions' };
    // `/console/subscriptions/intents/{id}` is the confirmationUrl the gateway hands to clients.
    if (third && parts.length === 3) {
      if (second === 'accounts') return { page: 'subscription_account', id: third };
      if (second === 'intents') return { page: 'subscription_intent', id: third };
      if (second === 'pairings') return { page: 'subscription_pairing', id: third };
    }
  }
  return { page: 'not_found' };
}

/** The `?view=` of a page; `models` is the older address of the model providers, still in bookmarks. */
export function viewOf(query: URLSearchParams): string | undefined {
  const view = query.get('view') ?? undefined;
  return view === 'models' ? 'providers' : view;
}

/** Build a console href; parameters become encoded segments or query values. */
export function href(path: string, query: Readonly<Record<string, string | undefined>> = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value) search.set(key, value);
  const text = search.toString();
  return `${BASE}${path}${text ? `?${text}` : ''}`;
}

export const segment = (value: string) => encodeURIComponent(value);

const listeners = new Set<() => void>();

/** Move to a console URL without reloading; `replace` keeps history clean for filter edits. */
export function navigate(to: string, replace = false): void {
  const url = new URL(to, window.location.origin);
  if (url.origin !== window.location.origin || !url.pathname.startsWith(BASE)) {
    window.location.assign(to);
    return;
  }
  if (replace) window.history.replaceState(null, '', url);
  else {
    const newPage = url.pathname !== window.location.pathname;
    // The entry being left keeps where the person was, for Back.
    window.history.replaceState({ ...window.history.state, scrollY: window.scrollY }, '');
    window.history.pushState(null, '', url);
    if (newPage) window.scrollTo(0, 0);
  }
  for (const listener of listeners) listener();
}

/** Input that means the person has taken over the scroll position. */
const TAKES_OVER = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
/** How long a page may take to load what it showed before. */
const RESTORE_MS = 5_000;
let stopRestoring = () => {};

/** Return to where the person was, once the page has loaded enough to be that tall again. */
function restoreScroll(top: number): void {
  const address = window.location.href;
  const until = Date.now() + RESTORE_MS;
  let frame = 0;
  const stop = () => {
    window.cancelAnimationFrame(frame);
    for (const type of TAKES_OVER) window.removeEventListener(type, stop);
  };
  const step = () => {
    if (window.location.href !== address) return stop();
    const tallEnough = document.documentElement.scrollHeight - window.innerHeight >= top;
    if (!tallEnough && Date.now() < until) {
      frame = window.requestAnimationFrame(step);
      return;
    }
    window.scrollTo(0, top);
    stop();
  };
  for (const type of TAKES_OVER) window.addEventListener(type, stop, { passive: true });
  frame = window.requestAnimationFrame(step);
  stopRestoring = stop;
}

/** Re-runs `update` on navigation and Back/Forward. */
function useNavigation(update: () => void): void {
  useEffect(() => {
    listeners.add(update);
    window.addEventListener('popstate', update);
    return () => {
      listeners.delete(update);
      window.removeEventListener('popstate', update);
    };
  }, []);
}

/**
 * Current pathname and query, re-rendering on navigation and Back/Forward. The key names the page: a
 * change of tab alone is not another page, so the shell keeps the focus where it is.
 */
export function useLocation(): { route: Route; query: URLSearchParams; key: string } {
  const read = () => {
    const home = areaHome(window.location.pathname);
    if (home) window.history.replaceState(window.history.state, '', `${home}${window.location.search}`);
    const query = new URLSearchParams(window.location.search);
    query.delete('tab');
    return `${window.location.pathname}?${query}`;
  };
  const [key, setKey] = useState(read);
  useNavigation(() => setKey(read()));
  useEffect(() => {
    // The browser would restore before the page has its data; the console does it when it has.
    window.history.scrollRestoration = 'manual';
    const back = (event: PopStateEvent) => {
      stopRestoring();
      const top = (event.state as { scrollY?: unknown } | null)?.scrollY;
      if (typeof top === 'number') restoreScroll(top);
    };
    window.addEventListener('popstate', back);
    return () => window.removeEventListener('popstate', back);
  }, []);
  return { route: parseRoute(window.location.pathname), query: new URLSearchParams(window.location.search), key };
}

/**
 * The open tab of a page, kept in `?tab=`: opening one is a step in history, so Back returns to the
 * tab before and a reload stays where it was.
 */
export function useTab(): [string | null, (tab: string) => void] {
  const read = () => new URLSearchParams(window.location.search).get('tab');
  const [tab, setTab] = useState(read);
  useNavigation(() => setTab(read()));
  const open = (next: string) => {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', next);
    navigate(`${url.pathname}${url.search}`);
  };
  return [tab, open];
}

/** Click handler for in-app links: plain left clicks navigate in place; others keep browser behavior. */
export function onLinkClick(event: MouseEvent): void {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  const anchor = (event.target as Element | null)?.closest?.('a');
  // `data-native` marks a link the gateway answers itself (such as /console/login), never a page.
  if (!anchor || anchor.target || anchor.hasAttribute('download') || anchor.hasAttribute('data-native')) return;
  const to = anchor.getAttribute('href');
  if (!to?.startsWith(`${BASE}`)) return;
  event.preventDefault();
  navigate(to);
}
