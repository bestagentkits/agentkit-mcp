import type { Capabilities } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createClient, type Failure, type SessionView } from './api.js';
import { FailureNotice, type InputEvent } from './components.js';
import { holds } from './format.js';
import { ApprovalsPage } from './pages/approvals.js';
import { AuditPage } from './pages/audit.js';
import { ConnectionPage } from './pages/connection-detail.js';
import { ConnectionNewPage } from './pages/connection-new.js';
import { ConnectionsPage } from './pages/connections.js';
import { DiagnosticsPage } from './pages/diagnostics.js';
import { HealthPage } from './pages/health.js';
import { OverviewPage } from './pages/overview.js';
import { TelemetryPage } from './pages/telemetry.js';
import { TracePage, TracesPage } from './pages/traces.js';
import { href, onLinkClick, type Route, useLocation } from './router.js';
import { SignIn } from './sign-in.js';
import { ConsoleContext, type ConsoleContextValue } from './state.js';
import { applyTheme, readTheme, THEME_CHOICES, type ThemeChoice } from './theme.js';

const MANAGE = 'mcp:manage';
const READ = 'observability:read';

/** One navigation entry and the authority it needs. */
export interface NavItem {
  label: string;
  path: string;
  pages: readonly Route['page'][];
  scope?: string;
}

export const NAV: readonly { group?: string; items: readonly NavItem[] }[] = [
  { items: [{ label: 'Overview', path: '', pages: ['overview'] }] },
  {
    group: 'Observability',
    items: [
      { label: 'Audit Explorer', path: '/observability/audit', pages: ['audit'], scope: READ },
      { label: 'Traces', path: '/observability/traces', pages: ['traces', 'trace'], scope: READ },
      { label: 'Telemetry', path: '/observability/telemetry', pages: ['telemetry'], scope: READ },
      { label: 'Health', path: '/observability/health', pages: ['health'], scope: READ },
      { label: 'Export and share', path: '/observability/diagnostics', pages: ['diagnostics'], scope: READ },
    ],
  },
  {
    group: 'Manage',
    items: [
      {
        label: 'Connections',
        path: '/connections',
        pages: ['connections', 'connection', 'connection_new'],
        scope: MANAGE,
      },
      { label: 'Approvals', path: '/approvals', pages: ['approvals'], scope: MANAGE },
    ],
  },
];

/**
 * Why a navigation entry cannot be opened, or null when it can. A scope the instance does not
 * advertise means the feature is off here; a scope the session lacks means the person may not.
 */
export function navLock(item: NavItem, scopes: readonly string[], supported: readonly string[] | undefined) {
  if (!item.scope) return null;
  if (supported && !supported.includes(item.scope)) return 'off on this instance';
  if (!holds(scopes, item.scope)) return `needs ${item.scope}`;
  return null;
}

export const TITLES: Record<Route['page'], string> = {
  overview: 'Overview',
  audit: 'Audit Explorer',
  traces: 'Traces',
  trace: 'Trace',
  telemetry: 'Telemetry',
  health: 'Health',
  diagnostics: 'Export and share',
  connections: 'Connections',
  connection: 'Connection',
  connection_new: 'Add a connection',
  approvals: 'Approvals',
  not_found: 'Not found',
};

type Phase =
  | { kind: 'loading' }
  | { kind: 'signed_out' }
  | { kind: 'failed'; failure: Failure }
  | { kind: 'ready'; session: SessionView };

export function App() {
  const csrf = useRef<string | undefined>(undefined);
  const client = useMemo(() => createClient({ csrf: () => csrf.current }), []);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });

  const signedIn = useCallback((session: SessionView) => {
    csrf.current = session.csrf;
    setPhase({ kind: 'ready', session });
  }, []);
  const signedOut = useCallback(() => {
    csrf.current = undefined;
    setPhase({ kind: 'signed_out' });
  }, []);
  const check = useCallback(() => {
    setPhase({ kind: 'loading' });
    client.session().then((answer) => {
      if (answer.ok) signedIn(answer.data.session);
      else if (answer.kind === 'signed_out') signedOut();
      else setPhase({ kind: 'failed', failure: answer });
    });
  }, [client, signedIn, signedOut]);

  useEffect(check, []);
  useEffect(() => {
    document.addEventListener('click', onLinkClick);
    return () => document.removeEventListener('click', onLinkClick);
  }, []);

  if (phase.kind === 'loading') {
    return (
      <main id="main" class="sign-in" aria-busy="true">
        <p class="meta">Checking your session…</p>
      </main>
    );
  }
  if (phase.kind === 'failed') {
    return (
      <main id="main" class="sign-in">
        <h1>Console</h1>
        <FailureNotice failure={phase.failure} onRetry={check} />
      </main>
    );
  }
  if (phase.kind === 'signed_out') return <SignIn client={client} onSignedIn={signedIn} />;
  return <Shell client={client} session={phase.session} onSignedOut={signedOut} />;
}

function Shell({
  client,
  session,
  onSignedOut,
}: {
  client: ConsoleContextValue['client'];
  session: SessionView;
  onSignedOut: () => void;
}) {
  const { route, query, key } = useLocation();
  const [capabilities, setCapabilities] = useState<Capabilities | undefined>(undefined);
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const [signOutFailure, setSignOutFailure] = useState<Failure | null>(null);
  const main = useRef<HTMLElement>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    client.get('GET /capabilities').then((answer) => {
      if (answer.ok) setCapabilities(answer.data);
      else if (answer.kind === 'signed_out') onSignedOut();
    });
  }, [client, onSignedOut]);

  // On each navigation: name the page, close the mobile menu and move focus to the content.
  useEffect(() => {
    document.title = `${TITLES[route.page]} · AgentKit MCP console`;
    setMenuOpen(false);
    if (firstRender.current) firstRender.current = false;
    else main.current?.focus();
  }, [key]);

  const context = useMemo<ConsoleContextValue>(
    () => ({ client, session, capabilities, onSignedOut }),
    [client, session, capabilities, onSignedOut],
  );
  const supported = capabilities?.auth.scopesSupported;

  const signOut = async () => {
    const answer = await client.signOut();
    if (answer.ok || answer.kind === 'signed_out') onSignedOut();
    else setSignOutFailure(answer);
  };

  return (
    <ConsoleContext.Provider value={context}>
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <div class="shell">
        <header class="topbar">
          <button
            type="button"
            class="menu-toggle"
            aria-expanded={menuOpen}
            aria-controls="sidenav"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            Menu
          </button>
          <span class="brand">
            AgentKit MCP console
            {capabilities ? (
              <span class="meta">
                {' '}
                {capabilities.server.environment} · v{capabilities.server.version}
              </span>
            ) : null}
          </span>
          <label class="field field-inline">
            Theme{' '}
            <select
              value={theme}
              onChange={(event: InputEvent) => {
                const choice = THEME_CHOICES.find((value) => value === event.currentTarget.value) ?? 'system';
                setTheme(choice);
                applyTheme(choice);
              }}
            >
              {THEME_CHOICES.map((choice) => (
                <option key={choice} value={choice}>
                  {choice}
                </option>
              ))}
            </select>
          </label>
          <span class="who" title={session.scopes.join(' ')}>
            {session.subject}
          </span>
          <button type="button" onClick={signOut}>
            Sign out
          </button>
        </header>
        <nav id="sidenav" class={menuOpen ? 'sidenav open' : 'sidenav'} aria-label="Console">
          <ul>
            {NAV.map((section) => {
              const links = section.items.map((item) => (
                <li key={item.path}>
                  <NavLink item={item} route={route} lock={navLock(item, session.scopes, supported)} />
                </li>
              ));
              return section.group ? (
                <li key={section.group}>
                  <span class="nav-group">{section.group}</span>
                  <ul>{links}</ul>
                </li>
              ) : (
                links
              );
            })}
          </ul>
        </nav>
        <main id="main" ref={main} tabIndex={-1}>
          {signOutFailure ? <FailureNotice failure={signOutFailure} onRetry={signOut} /> : null}
          <Page route={route} query={query} />
        </main>
      </div>
    </ConsoleContext.Provider>
  );
}

function NavLink({ item, route, lock }: { item: NavItem; route: Route; lock: string | null }) {
  if (lock) {
    return (
      <span class="nav-locked" aria-disabled="true">
        {item.label}
        <small>{lock}</small>
      </span>
    );
  }
  const current = item.pages.includes(route.page);
  return (
    <a href={href(item.path)} aria-current={current ? 'page' : undefined}>
      {item.label}
    </a>
  );
}

function Page({ route, query }: { route: Route; query: URLSearchParams }): ComponentChildren {
  switch (route.page) {
    case 'overview':
      return <OverviewPage />;
    case 'audit':
      return <AuditPage query={query} />;
    case 'traces':
      return <TracesPage query={query} />;
    case 'trace':
      return <TracePage traceId={route.traceId} />;
    case 'telemetry':
      return <TelemetryPage />;
    case 'health':
      return <HealthPage />;
    case 'diagnostics':
      return <DiagnosticsPage query={query} />;
    case 'connections':
      return <ConnectionsPage query={query} />;
    case 'connection_new':
      return <ConnectionNewPage />;
    case 'connection':
      return <ConnectionPage id={route.id} query={query} />;
    case 'approvals':
      return <ApprovalsPage query={query} />;
    default:
      return (
        <>
          <h1>Not found</h1>
          <p>
            The console has no page at this address. <a href={href('')}>Go to the overview</a>.
          </p>
        </>
      );
  }
}
