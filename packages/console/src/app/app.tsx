import type { Capabilities } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createClient, type Failure, type SessionView } from './api.js';
import { AuthFrame, FailureNotice, type InputEvent } from './components.js';
import { holds, versionLabel } from './format.js';
import { BrandMark, Icon, type IconName } from './icons.js';
import { ApiCollectionPage, ApiVaultPage } from './pages/api-vault.js';
import { ApprovalsPage } from './pages/approvals.js';
import { AuditPage } from './pages/audit.js';
import { ConnectionPage } from './pages/connection-detail.js';
import { ConnectionNewPage } from './pages/connection-new.js';
import { ConnectionsPage } from './pages/connections.js';
import { CredentialRequestPage } from './pages/credential-request.js';
import { DiagnosticsPage } from './pages/diagnostics.js';
import { DiscoverPage } from './pages/discover.js';
import { HealthPage } from './pages/health.js';
import { OverviewPage } from './pages/overview.js';
import { SetupPage } from './pages/setup.js';
import { MySkillsPage, SkillStorePage } from './pages/skills.js';
import { StopAgents } from './pages/stop-agents.js';
import { SubscriptionAccountPage } from './pages/subscription-account.js';
import { SubscriptionIntentPage, SubscriptionPairingPage } from './pages/subscription-decision.js';
import { SubscriptionsPage } from './pages/subscriptions.js';
import { SwarmPage } from './pages/swarm.js';
import { PreviewEntryPage } from './pages/swarm-preview.js';
import { SwarmRunPage } from './pages/swarm-run.js';
import { SwarmTriggersPage } from './pages/swarm-triggers.js';
import { TelemetryPage } from './pages/telemetry.js';
import { ToolExplorerPage } from './pages/tools.js';
import { TracePage, TracesPage } from './pages/traces.js';
import { href, onLinkClick, type Route, useLocation } from './router.js';
import { loginHref, SignIn } from './sign-in.js';
import { ConsoleContext, type ConsoleContextValue } from './state.js';
import { applyTheme, readTheme, THEME_CHOICES, type ThemeChoice } from './theme.js';

const MANAGE = 'mcp:manage';
const MANAGE_SUBSCRIPTIONS = 'subscriptions:manage';

const THEME_LABELS: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark' };
const READ = 'observability:read';
const MANAGE_SWARM = 'swarm:manage';

/** One navigation entry and the authority it needs. */
export interface NavItem {
  label: string;
  path: string;
  pages: readonly Route['page'][];
  scope?: string;
  icon: IconName;
  /** Leave the entry out, rather than show it locked, unless the instance runs this module. */
  module?: string;
}

export const NAV: readonly { group?: string; items: readonly NavItem[] }[] = [
  {
    items: [
      { label: 'Overview', path: '', pages: ['overview'], icon: 'overview' },
      {
        label: 'Swarm',
        path: '/swarm',
        pages: ['swarm', 'swarm_cloudflare', 'swarm_run', 'swarm_preview', 'swarm_github', 'swarm_triggers'],
        scope: MANAGE_SWARM,
        icon: 'swarm',
        module: 'swarm',
      },
    ],
  },
  {
    group: 'Skills',
    items: [
      { label: 'Skill Store', path: '/skills/store', pages: ['store'], scope: MANAGE, icon: 'store' },
      { label: 'My Skills', path: '/skills/library', pages: ['library'], scope: MANAGE, icon: 'library' },
    ],
  },
  {
    group: 'MCP Servers',
    items: [
      { label: 'Discover', path: '/discover', pages: ['discover'], scope: MANAGE, icon: 'discover' },
      {
        label: 'My Servers',
        path: '/connections',
        pages: ['connections', 'connection', 'connection_new', 'setup'],
        scope: MANAGE,
        icon: 'connections',
      },
      { label: 'Tool Explorer', path: '/tools', pages: ['tools'], scope: MANAGE, icon: 'tools' },
      {
        label: 'API Vault',
        path: '/api-vault',
        pages: ['api_vault', 'api_collection', 'api_credential_request'],
        scope: MANAGE,
        icon: 'connections',
      },
      { label: 'Access & Approvals', path: '/approvals', pages: ['approvals'], scope: MANAGE, icon: 'approvals' },
    ],
  },
  {
    group: 'Subscriptions',
    items: [
      {
        label: 'Accounts',
        path: '/subscriptions',
        pages: ['subscriptions', 'subscription_account', 'subscription_intent', 'subscription_pairing'],
        scope: MANAGE_SUBSCRIPTIONS,
        icon: 'subscriptions',
      },
      {
        label: 'Devices',
        path: '/subscriptions/devices',
        pages: ['devices'],
        scope: MANAGE_SUBSCRIPTIONS,
        icon: 'devices',
      },
    ],
  },
  {
    group: 'Observability',
    items: [
      { label: 'Audit Explorer', path: '/observability/audit', pages: ['audit'], scope: READ, icon: 'audit' },
      { label: 'Traces', path: '/observability/traces', pages: ['traces', 'trace'], scope: READ, icon: 'traces' },
      { label: 'Telemetry', path: '/observability/telemetry', pages: ['telemetry'], scope: READ, icon: 'telemetry' },
      { label: 'Health', path: '/observability/health', pages: ['health'], scope: READ, icon: 'health' },
      {
        label: 'Export and share',
        path: '/observability/diagnostics',
        pages: ['diagnostics'],
        scope: READ,
        icon: 'export',
      },
    ],
  },
];

/**
 * Why a navigation entry cannot be opened, or null when it can. A scope the instance does not
 * advertise means the feature is off here; a scope the session lacks means the person may not.
 */
export function navLock(item: NavItem, scopes: readonly string[], supported: readonly string[] | undefined) {
  if (!item.scope) return null;
  // A module says itself whether it runs: its owner scope may be left out of the advertised ones.
  if (!item.module && supported && !supported.includes(item.scope)) return 'off on this instance';
  if (!holds(scopes, item.scope)) return `needs ${item.scope}`;
  return null;
}

/** Whether the entry is listed. An optional feature stays out until the instance is known to run it. */
export function navListed(item: NavItem, modules: Capabilities['modules'] | undefined): boolean {
  return !item.module || modules?.some(({ id, enabled }) => id === item.module && enabled) === true;
}

export const TITLES: Record<Route['page'], string> = {
  tools: 'Tool Explorer',
  discover: 'Discover',
  store: 'Skill Store',
  library: 'My Skills',
  overview: 'Overview',
  audit: 'Audit Explorer',
  traces: 'Traces',
  trace: 'Trace',
  telemetry: 'Telemetry',
  health: 'Health',
  diagnostics: 'Export and share',
  connections: 'My Servers',
  connection: 'Connection',
  connection_new: 'Add a connection',
  setup: 'Finish setup',
  swarm_cloudflare: 'Swarm · Cloudflare',
  api_vault: 'API Vault',
  api_collection: 'REST collection',
  api_credential_request: 'Credential request',
  approvals: 'Access & Approvals',
  devices: 'Devices',
  subscriptions: 'Subscriptions',
  subscription_account: 'Subscription account',
  subscription_intent: 'Subscription access request',
  subscription_pairing: 'Device pairing',
  swarm: 'Swarm',
  swarm_run: 'Swarm run',
  swarm_preview: 'Preview',
  swarm_github: 'Swarm',
  swarm_triggers: 'Work from GitHub',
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
      <AuthFrame busy>
        <p class="meta" role="status">
          Checking your session…
        </p>
      </AuthFrame>
    );
  }
  if (phase.kind === 'failed') {
    return (
      <AuthFrame>
        <h1>Console</h1>
        <FailureNotice failure={phase.failure} onRetry={check} />
      </AuthFrame>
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
  const identity =
    session.accountLabel ?? (/^[a-f0-9-]{32,36}$/i.test(session.subject) ? 'AgentKit account' : session.subject);
  const [capabilities, setCapabilities] = useState<Capabilities | undefined>(undefined);
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const [signOutFailure, setSignOutFailure] = useState<Failure | null>(null);
  const [agents, setAgents] = useState<'working' | 'stopped' | 'unknown'>('unknown');
  const [askingToStop, setAskingToStop] = useState(false);
  const stopButton = useRef<HTMLButtonElement>(null);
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
    if (firstRender.current) {
      // Nothing to close yet, and a menu opened this early must stay open.
      firstRender.current = false;
      return;
    }
    setMenuOpen(false);
    main.current?.focus();
  }, [key]);

  const context = useMemo<ConsoleContextValue>(
    () => ({ client, session, capabilities, onSignedOut }),
    [client, session, capabilities, onSignedOut],
  );
  const supported = capabilities?.auth.scopesSupported;
  const [renewable, setRenewable] = useState<readonly string[]>([]);
  useEffect(() => {
    if (holds(session.scopes, MANAGE_SWARM) && holds(session.scopes, MANAGE_SUBSCRIPTIONS)) return;
    let active = true;
    client.signInOptions().then((result) => {
      if (active && result.ok && result.data.authorizationServer) setRenewable(result.data.scopes);
    });
    return () => {
      active = false;
    };
  }, [client, session.scopes]);
  const swarmOff =
    capabilities !== undefined &&
    !capabilities.modules.some(({ id, enabled }) => id === 'swarm' && enabled) &&
    ['swarm', 'swarm_cloudflare', 'swarm_run', 'swarm_preview', 'swarm_github', 'swarm_triggers'].includes(route.page);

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
            class="menu-toggle ghost icon-button"
            aria-expanded={menuOpen}
            aria-controls="sidenav"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            <Icon name="menu" />
            <span class="visually-hidden">Menu</span>
          </button>
          <a class="brand" href={href('')}>
            <BrandMark />
            <span class="brand-name">
              AgentKit MCP <span class="brand-product">Console</span>
            </span>
          </a>
          {capabilities ? (
            <span class="env-chip" title="Environment and gateway version">
              <span class="env-name">{capabilities.server.environment}</span>
              <span class="env-version">{versionLabel(capabilities.server.version)}</span>
            </span>
          ) : null}
          <div class="topbar-end">
            {holds(session.scopes, 'mcp:manage') && agents !== 'stopped' ? (
              <button
                type="button"
                class="danger"
                data-stop-agents
                ref={stopButton}
                onClick={() => setAskingToStop(true)}
              >
                <span>
                  Stop<span class="stop-rest"> all agents</span>
                </span>
              </button>
            ) : null}
            <label class="theme-field">
              <span class="visually-hidden">Theme</span>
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
                    {THEME_LABELS[choice]}
                  </option>
                ))}
              </select>
            </label>
            <span class="who" title={`${identity}\nScopes: ${session.scopes.join(' ')}`}>
              <span class="who-avatar" aria-hidden="true">
                {identity.trim().charAt(0).toUpperCase() || '?'}
              </span>
              <span class="visually-hidden">Signed in as </span>
              <span class="who-id" dir="auto">
                {identity}
              </span>
            </span>
            <button type="button" class="ghost sign-out" title="Sign out" onClick={signOut}>
              <Icon name="sign-out" />
              <span>Sign out</span>
            </button>
          </div>
        </header>
        <nav id="sidenav" class={menuOpen ? 'sidenav open' : 'sidenav'} aria-label="Console">
          <ul>
            {NAV.map((section) => {
              const links = section.items
                .filter((item) => navListed(item, capabilities?.modules))
                .map((item) => (
                  <li key={item.path}>
                    <NavLink
                      item={item}
                      route={route}
                      renewable={renewable}
                      lock={navLock(item, session.scopes, supported)}
                    />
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
          <StopAgents
            asking={askingToStop}
            onClose={() => {
              setAskingToStop(false);
              stopButton.current?.focus();
            }}
            onKnown={setAgents}
          />
          {signOutFailure ? <FailureNotice failure={signOutFailure} onRetry={signOut} /> : null}
          <Page route={swarmOff ? { page: 'not_found' } : route} query={query} />
        </main>
      </div>
    </ConsoleContext.Provider>
  );
}

export function renewLink(item: NavItem, lock: string | null, renewable: readonly string[]) {
  if (
    (item.scope !== MANAGE_SWARM && item.scope !== MANAGE_SUBSCRIPTIONS) ||
    lock !== `needs ${item.scope}` ||
    !renewable.includes(item.scope)
  )
    return null;
  return loginHref(href(item.path), '');
}

function NavLink({
  item,
  route,
  lock,
  renewable,
}: {
  item: NavItem;
  route: Route;
  lock: string | null;
  renewable: readonly string[];
}) {
  const renew = renewLink(item, lock, renewable);
  if (renew)
    return (
      <a class="nav-link" href={renew} data-native="true">
        <Icon name={item.icon} />
        <span class="nav-label">
          {item.label}
          <small>Sign in again to enable</small>
        </span>
      </a>
    );
  if (lock) {
    return (
      <span class="nav-locked" aria-disabled="true">
        <Icon name={item.icon} />
        <span class="nav-label">
          {item.label}
          <small>{lock}</small>
        </span>
      </span>
    );
  }
  const current = item.pages.includes(route.page);
  return (
    <a class="nav-link" href={href(item.path)} aria-current={current ? 'page' : undefined}>
      <Icon name={item.icon} />
      <span class="nav-label">{item.label}</span>
    </a>
  );
}

function Page({ route, query }: { route: Route; query: URLSearchParams }): ComponentChildren {
  switch (route.page) {
    case 'tools':
      return <ToolExplorerPage query={query} />;
    case 'discover':
      return <DiscoverPage query={query} />;
    case 'store':
      return <SkillStorePage query={query} />;
    case 'library':
      return <MySkillsPage query={query} />;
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
    case 'setup':
      return <SetupPage servers={route.servers} />;
    case 'connection_new':
      return <ConnectionNewPage />;
    case 'connection':
      return <ConnectionPage id={route.id} query={query} />;
    case 'swarm_cloudflare':
      return <SwarmPage section="cloudflare" />;
    case 'api_vault':
      return <ApiVaultPage query={query} />;
    case 'api_collection':
      return <ApiCollectionPage key={route.id} id={route.id} query={query} />;
    case 'api_credential_request':
      return <CredentialRequestPage id={route.id} />;
    case 'approvals':
      return <ApprovalsPage query={query} />;
    case 'devices':
      return <SubscriptionsPage query={query} devicesOnly />;
    case 'subscriptions':
      return <SubscriptionsPage query={query} />;
    case 'subscription_account':
      return <SubscriptionAccountPage id={route.id} />;
    case 'subscription_intent':
      return <SubscriptionIntentPage id={route.id} />;
    case 'subscription_pairing':
      return <SubscriptionPairingPage id={route.id} />;
    case 'swarm':
      return <SwarmPage section={query.get('view') ?? 'sessions'} />;
    case 'swarm_github':
      return <SwarmPage back={query} />;
    case 'swarm_triggers':
      return <SwarmTriggersPage />;
    case 'swarm_run':
      return <SwarmRunPage key={route.id} id={route.id} files={route.files === true} />;
    case 'swarm_preview':
      return (
        <PreviewEntryPage
          key={`${route.id} ${route.assignmentId}`}
          runId={route.id}
          assignmentId={route.assignmentId}
        />
      );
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
