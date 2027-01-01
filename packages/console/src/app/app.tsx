import type { Capabilities } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createClient, type Failure, type SessionView } from './api.js';
import { AuthFrame, FailureNotice, RenewSignIn } from './components.js';
import { useDismiss } from './dismiss.js';
import { holds } from './format.js';
import type { IconName } from './icons.js';
import { ApiCollectionPage, ApiVaultPage } from './pages/api-vault.js';
import { ApprovalsPage } from './pages/approvals.js';
import { AuditPage } from './pages/audit.js';
import { ConnectionPage } from './pages/connection-detail.js';
import { ConnectionNewPage } from './pages/connection-new.js';
import { ConnectionsPage } from './pages/connections.js';
import { CredentialRequestPage } from './pages/credential-request.js';
import { DatabaseNewPage, DatabasesPage } from './pages/databases.js';
import { DiagnosticsPage } from './pages/diagnostics.js';
import { DiscoverPage } from './pages/discover.js';
import { HealthPage } from './pages/health.js';
import { MemoryPage } from './pages/memory.js';
import { OverviewPage } from './pages/overview.js';
import { PermissionPage } from './pages/permission.js';
import { SetupPage } from './pages/setup.js';
import { MySkillsPage, SkillStorePage } from './pages/skills.js';
import { SshPage } from './pages/ssh.js';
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
import { href, onLinkClick, type Route, useLocation, viewOf } from './router.js';
import { CommandPalette } from './shell/command.js';
import {
  type AgentsState,
  type CapabilitiesState,
  type DataPage,
  ShellDataContext,
  useLoadShellData,
} from './shell/data.js';
import { SettingsNav } from './shell/settings-nav.js';
import { AreaTabs, currentArea, Sidebar, TabBar, TopBar } from './shell/sidebar.js';
import { loginHref, SignIn } from './sign-in.js';
import { ConsoleContext, type ConsoleContextValue, useConsole } from './state.js';

const MANAGE = 'mcp:manage';
const MANAGE_SUBSCRIPTIONS = 'subscriptions:manage';

const READ = 'observability:read';
const MANAGE_SWARM = 'swarm:manage';

/** Where an entry belongs: its own sidebar link, or a tab inside one of the sidebar's areas. */
export type NavArea = 'main' | 'skills' | 'servers' | 'databases' | 'vault' | 'activity' | 'settings';

/** One navigation entry and the authority it needs. */
export interface NavItem {
  label: string;
  path: string;
  pages: readonly Route['page'][];
  scope?: string;
  icon: IconName;
  /** Leave the entry out, rather than show it locked, unless the instance runs this module. */
  module?: string;
  /** For swarm settings, which share the `/swarm` path: the `?view=` that selects the entry. */
  view?: string;
  /** Listed behind the area's "Advanced" tab. */
  advanced?: boolean;
}

const SWARM = { scope: MANAGE_SWARM, module: 'swarm' } as const;

export const NAV: readonly { area: NavArea; label: string; icon: IconName; items: readonly NavItem[] }[] = [
  {
    area: 'main',
    label: 'Work',
    icon: 'home',
    items: [
      { label: 'Home', path: '', pages: ['overview'], icon: 'home' },
      { label: 'Needs you', path: '/approvals', pages: ['approvals'], scope: MANAGE, icon: 'inbox' },
      {
        label: 'Sessions',
        path: '/swarm',
        pages: ['swarm', 'swarm_run', 'swarm_preview', 'swarm_triggers'],
        icon: 'swarm',
        ...SWARM,
      },
    ],
  },
  {
    area: 'skills',
    label: 'Skills',
    icon: 'library',
    items: [
      { label: 'Your skills', path: '/skills/library', pages: ['library'], scope: MANAGE, icon: 'library' },
      { label: 'Skill Store', path: '/skills/store', pages: ['store'], scope: MANAGE, icon: 'store' },
      { label: 'Memory', path: '/memory', pages: ['memory'], scope: MANAGE, icon: 'library' },
    ],
  },
  {
    area: 'servers',
    label: 'Servers',
    icon: 'server',
    items: [
      {
        label: 'Your servers',
        path: '/connections',
        pages: ['connections', 'connection', 'connection_new', 'setup'],
        scope: MANAGE,
        icon: 'server',
      },
      { label: 'SSH', path: '/ssh', pages: ['ssh'], scope: 'ssh:manage', icon: 'server', module: 'ssh' },
      { label: 'All tools', path: '/tools', pages: ['tools'], scope: MANAGE, icon: 'tools' },
      { label: 'Discover', path: '/discover', pages: ['discover'], scope: MANAGE, icon: 'discover' },
    ],
  },
  {
    area: 'databases',
    label: 'Databases',
    icon: 'database',
    items: [
      {
        label: 'Databases',
        path: '/databases',
        pages: ['databases', 'database_new'],
        scope: MANAGE,
        icon: 'database',
      },
    ],
  },
  {
    area: 'vault',
    label: 'API Vault',
    icon: 'key',
    items: [
      {
        label: 'API Vault',
        path: '/api-vault',
        pages: ['api_vault', 'api_collection', 'api_credential_request'],
        scope: MANAGE,
        icon: 'key',
      },
    ],
  },
  {
    area: 'activity',
    label: 'Activity',
    icon: 'activity',
    items: [
      { label: 'All activity', path: '/observability/audit', pages: ['audit'], scope: READ, icon: 'audit' },
      { label: 'Health', path: '/observability/health', pages: ['health'], scope: READ, icon: 'health' },
      {
        label: 'Traces',
        path: '/observability/traces',
        pages: ['traces', 'trace'],
        scope: READ,
        icon: 'traces',
        advanced: true,
      },
      {
        label: 'Telemetry',
        path: '/observability/telemetry',
        pages: ['telemetry'],
        scope: READ,
        icon: 'telemetry',
        advanced: true,
      },
      {
        label: 'Export and share',
        path: '/observability/diagnostics',
        pages: ['diagnostics'],
        scope: READ,
        icon: 'export',
        advanced: true,
      },
    ],
  },
  {
    area: 'settings',
    label: 'Settings',
    icon: 'settings',
    items: [
      {
        label: 'Permission mode',
        path: '/settings/permission',
        pages: ['permission'],
        scope: MANAGE,
        icon: 'approvals',
      },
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
      {
        label: 'Model providers',
        path: '/swarm?view=providers',
        pages: ['swarm'],
        view: 'providers',
        icon: 'swarm',
        ...SWARM,
      },
      { label: 'GitHub App', path: '/swarm/github', pages: ['swarm_github'], icon: 'swarm', ...SWARM },
      { label: 'Cloudflare', path: '/swarm/cloudflare', pages: ['swarm_cloudflare'], icon: 'swarm', ...SWARM },
      { label: 'Spending', path: '/swarm?view=spending', pages: ['swarm'], view: 'spending', icon: 'swarm', ...SWARM },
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
  ssh: 'SSH servers',
  tools: 'All tools',
  discover: 'Discover',
  store: 'Skill Store',
  library: 'Skills',
  memory: 'Memory',
  overview: 'Home',
  audit: 'Activity',
  traces: 'Traces',
  trace: 'Trace',
  telemetry: 'Telemetry',
  health: 'Health',
  diagnostics: 'Export and share',
  connections: 'Servers',
  databases: 'Databases',
  database_new: 'Connect a database',
  connection: 'Server',
  connection_new: 'Add a server',
  setup: 'Finish setup',
  swarm_cloudflare: 'Cloudflare',
  api_vault: 'API Vault',
  api_collection: 'REST collection',
  api_credential_request: 'Credential request',
  approvals: 'Needs you',
  devices: 'Devices',
  subscriptions: 'Accounts',
  subscription_account: 'Subscription account',
  subscription_intent: 'Subscription access request',
  subscription_pairing: 'Device pairing',
  swarm: 'Sessions',
  swarm_run: 'Session',
  swarm_preview: 'Preview',
  swarm_github: 'GitHub App',
  swarm_triggers: 'Work from GitHub',
  permission: 'Permission mode',
  not_found: 'Not found',
};

type Phase =
  | { kind: 'loading' }
  /** `ended`: the session was lost while the console was open, not left or missing from the start. */
  | { kind: 'signed_out'; ended: boolean }
  | { kind: 'failed'; failure: Failure }
  | { kind: 'ready'; session: SessionView };

export function App() {
  const csrf = useRef<string | undefined>(undefined);
  const client = useMemo(() => createClient({ csrf: () => csrf.current }), []);
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  /** Set while the person signs out, so that what is refused meanwhile is not called a lost session. */
  const leaving = useRef(false);

  const signedIn = useCallback((session: SessionView) => {
    csrf.current = session.csrf;
    leaving.current = false;
    setPhase({ kind: 'ready', session });
  }, []);
  const signedOut = useCallback(() => {
    csrf.current = undefined;
    // The first answer that finds the session gone says why; later ones change nothing.
    setPhase((now) =>
      now.kind === 'signed_out' ? now : { kind: 'signed_out', ended: now.kind === 'ready' && !leaving.current },
    );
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
  if (phase.kind === 'signed_out') return <SignIn client={client} ended={phase.ended} onSignedIn={signedIn} />;
  return <Shell client={client} session={phase.session} onSignedOut={signedOut} leaving={leaving} />;
}

function Shell({
  client,
  session,
  onSignedOut,
  leaving,
}: {
  client: ConsoleContextValue['client'];
  session: SessionView;
  onSignedOut: () => void;
  leaving: { current: boolean };
}) {
  const [capabilities, setCapabilities] = useState<Capabilities | undefined>(undefined);
  const [capabilitiesState, setCapabilitiesState] = useState<CapabilitiesState>('loading');
  const readCapabilities = useCallback(() => {
    client.get('GET /capabilities').then((answer) => {
      if (answer.ok) setCapabilities(answer.data);
      else if (answer.kind === 'signed_out') onSignedOut();
      setCapabilitiesState(answer.ok ? 'read' : 'failed');
    });
  }, [client, onSignedOut]);
  useEffect(readCapabilities, [readCapabilities]);
  // A document that could not be read is asked for again, on the same rhythm as the rest of the shell.
  useEffect(() => {
    if (capabilitiesState !== 'failed') return;
    const again = () => {
      if (document.visibilityState === 'visible') readCapabilities();
    };
    const timer = window.setInterval(again, 60_000);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', again);
    };
  }, [capabilitiesState, readCapabilities]);
  const context = useMemo<ConsoleContextValue>(
    () => ({ client, session, capabilities, onSignedOut }),
    [client, session, capabilities, onSignedOut],
  );
  return (
    <ConsoleContext.Provider value={context}>
      <Frame capabilitiesState={capabilitiesState} leaving={leaving} />
    </ConsoleContext.Provider>
  );
}

/** The page whose arrival re-reads shell data. */
function dataPage(route: Route, query: URLSearchParams): DataPage {
  if (route.page === 'overview') return 'home';
  if (route.page === 'approvals') return 'needs';
  return route.page === 'swarm' && viewOf(query) === 'spending' ? 'spending' : null;
}

function Frame({
  capabilitiesState,
  leaving,
}: {
  capabilitiesState: CapabilitiesState;
  leaving: { current: boolean };
}) {
  const { client, session, capabilities, onSignedOut } = useConsole();
  const { route, query, key } = useLocation();
  const identity =
    session.accountLabel ?? (/^[a-f0-9-]{32,36}$/i.test(session.subject) ? 'AgentKit account' : session.subject);
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [signOutFailure, setSignOutFailure] = useState<Failure | null>(null);
  const [agents, setAgents] = useState<AgentsState>('unknown');
  const [askingToStop, setAskingToStop] = useState(false);
  const stopButton = useRef<HTMLButtonElement | null>(null);
  const main = useRef<HTMLElement>(null);
  const firstRender = useRef(true);
  const data = useLoadShellData(capabilitiesState, dataPage(route, query));
  /** Give the content back to the keyboard before focusing into it; the next render agrees. */
  const release = () => {
    if (main.current) main.current.inert = false;
  };
  const closeMenu = () => {
    if (!menuOpen) return;
    release();
    setMenuOpen(false);
    main.current?.focus();
  };

  // The phone menu covers the page. A press on anything that is not it or its button puts it away.
  useDismiss(
    menuOpen,
    () => {
      release();
      setMenuOpen(false);
    },
    { inside: '#sidenav, .tabbar > button', returnTo: () => document.querySelector<HTMLElement>('.tabbar > button') },
  );
  // Focus goes into the menu, and a wider window drops it.
  useEffect(() => {
    if (!menuOpen) return;
    document.querySelector<HTMLElement>('#sidenav a, #sidenav button')?.focus();
    const narrow = window.matchMedia('(max-width: 48rem)');
    const widened = () => {
      if (!narrow.matches) setMenuOpen(false);
    };
    narrow.addEventListener('change', widened);
    return () => narrow.removeEventListener('change', widened);
  }, [menuOpen]);

  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearching((open) => !open);
      }
    };
    document.addEventListener('keydown', keys);
    return () => document.removeEventListener('keydown', keys);
  }, []);

  // On each navigation: name the page, close the mobile menu and move focus to the content.
  useEffect(() => {
    const named = namedByView(route, query);
    document.title = `${named?.label ?? TITLES[route.page]} · AgentKit MCP console`;
    if (firstRender.current) {
      // Nothing to close yet, and a menu opened this early must stay open.
      firstRender.current = false;
      return;
    }
    release();
    setMenuOpen(false);
    setSearching(false);
    main.current?.focus();
  }, [key]);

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
    leaving.current = true;
    const answer = await client.signOut();
    if (answer.ok || answer.kind === 'signed_out') return onSignedOut();
    leaving.current = false;
    setSignOutFailure(answer);
  };
  const askStop = (button: HTMLButtonElement | null) => {
    stopButton.current = button;
    release();
    setMenuOpen(false);
    setAskingToStop(true);
  };
  const canStop = holds(session.scopes, 'mcp:manage') && agents !== 'stopped';
  const where = currentArea(route.page, query);
  const shell = { route, query, identity, renewable, supported, canStop, askStop, signOut };

  /** The same offer the navigation makes for a locked page, for a page opened by its address. */
  const renewSignIn = (scope: string) =>
    // A view may name alternatives ("a or b"); one the sign-in can grant is enough.
    scope.split(/ or | and /).some((name) => renewable.includes(name)) ? loginHref() : null;

  return (
    <ShellDataContext.Provider value={{ ...data, agents }}>
      <a class="skip-link" href="#main">
        Skip to content
      </a>
      <div class={menuOpen ? 'shell menu-open' : 'shell'}>
        <TopBar
          {...shell}
          menuOpen={menuOpen}
          onMenu={() => setMenuOpen(!menuOpen)}
          onSearch={() => setSearching(true)}
        />
        <Sidebar {...shell} onSearch={() => setSearching(true)} onNavigate={closeMenu} />
        <div class="workspace">
          <main id="main" ref={main} tabIndex={-1} inert={menuOpen}>
            <StopAgents
              asking={askingToStop}
              onClose={() => setAskingToStop(false)}
              opener={() => stopButton.current}
              onKnown={setAgents}
            />
            {signOutFailure ? <FailureNotice failure={signOutFailure} onRetry={signOut} /> : null}
            <RenewSignIn.Provider value={renewSignIn}>
              {where === 'settings' && !swarmOff ? (
                <div class="settings-layout">
                  <p class="settings-path">
                    Settings <span aria-hidden="true">›</span>{' '}
                    <strong>{namedByView(route, query)?.label ?? TITLES[route.page]}</strong>
                  </p>
                  <SettingsNav {...shell} />
                  <div class="settings-content">
                    <Page route={route} query={query} />
                  </div>
                </div>
              ) : (
                <>
                  <AreaTabs {...shell} area={where} />
                  <Page route={swarmOff ? { page: 'not_found' } : route} query={query} />
                </>
              )}
            </RenewSignIn.Provider>
          </main>
        </div>
        <TabBar {...shell} menuOpen={menuOpen} onMenu={() => setMenuOpen(!menuOpen)} />
      </div>
      {searching ? (
        <CommandPalette
          {...shell}
          onClose={() => setSearching(false)}
          onChoose={() => {
            release();
            setMenuOpen(false);
          }}
        />
      ) : null}
    </ShellDataContext.Provider>
  );
}

/** The navigation entry a `?view=` selects, such as a settings page that shares `/swarm`. */
function namedByView(route: Route, query: URLSearchParams): NavItem | undefined {
  const view = route.page === 'swarm' ? viewOf(query) : undefined;
  return view === undefined ? undefined : NAV.flatMap((section) => section.items).find((item) => item.view === view);
}

export function renewLink(item: NavItem, lock: string | null, renewable: readonly string[]) {
  if (
    (item.scope !== MANAGE_SWARM && item.scope !== MANAGE_SUBSCRIPTIONS && item.scope !== 'ssh:manage') ||
    lock !== `needs ${item.scope}` ||
    !renewable.includes(item.scope)
  )
    return null;
  return loginHref(href(item.path), '');
}

function Page({ route, query }: { route: Route; query: URLSearchParams }): ComponentChildren {
  switch (route.page) {
    case 'ssh':
      return <SshPage />;
    case 'tools':
      return <ToolExplorerPage query={query} />;
    case 'discover':
      return <DiscoverPage query={query} />;
    case 'store':
      return <SkillStorePage query={query} />;
    case 'library':
      return <MySkillsPage query={query} />;
    case 'memory':
      return <MemoryPage query={query} />;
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
    case 'databases':
      return <DatabasesPage query={query} />;
    case 'database_new':
      return <DatabaseNewPage query={query} />;
    case 'connections':
      return <ConnectionsPage query={query} />;
    case 'setup':
      return <SetupPage servers={route.servers} />;
    case 'connection_new':
      return <ConnectionNewPage query={query} />;
    case 'connection':
      return <ConnectionPage id={route.id} query={query} />;
    case 'swarm_cloudflare':
      return <SwarmPage section="cloudflare" />;
    case 'api_vault':
      return <ApiVaultPage query={query} />;
    case 'api_collection':
      return <ApiCollectionPage key={route.id} id={route.id} enable={route.enable} query={query} />;
    case 'api_credential_request':
      return <CredentialRequestPage id={route.id} />;
    case 'approvals':
      return <ApprovalsPage query={query} />;
    case 'permission':
      return <PermissionPage />;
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
            The console has no page at this address. <a href={href('')}>Go home</a>.
          </p>
        </>
      );
  }
}
