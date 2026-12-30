import { ChangeOutcome, Locked, useNow } from '../components.js';
import { holds } from '../format.js';
import { useShellData } from '../shell/data.js';
import { useConsole } from '../state.js';
import { CloudflarePanel } from './swarm-cloudflare.js';
import { ControlsUnread, StopEverything, StoppedNotice, useSwarmControls } from './swarm-controls.js';
import { GitHubPanel } from './swarm-github.js';
import { GitHubRules } from './swarm-github-rules.js';
import { MANAGE_SWARM } from './swarm-parts.js';
import { ProvidersPanel } from './swarm-providers.js';
import { SessionsPage } from './swarm-sessions.js';
import { SpendingPanel } from './swarm-spending.js';

const TITLES = {
  sessions: 'Sessions',
  providers: 'Model providers',
  github: 'GitHub App',
  cloudflare: 'Cloudflare',
  spending: 'Spending',
} as const;
type Section = keyof typeof TITLES;

/** `models` is the older address of the model providers, still handed out in bookmarks. */
function sectionOf(section: string, back: URLSearchParams | undefined): Section {
  if (back) return 'github';
  if (section === 'models') return 'providers';
  return section in TITLES ? (section as Section) : 'sessions';
}

/** The Swarm settings, each a page of its own under Settings. */
function SwarmSettings({ section, back }: { section: Exclude<Section, 'sessions'>; back?: URLSearchParams }) {
  const { session } = useConsole();
  const { limits, runs } = useShellData();
  const now = useNow();
  const changed = () => {
    limits.reload();
    runs.reload();
  };
  const swarm = useSwarmControls(changed);
  return (
    <>
      <div class="panel-head">
        <h1>{TITLES[section]}</h1>
        <StopEverything swarm={swarm} />
      </div>
      <div class="swarm-settings">
        {swarm.change.last ? (
          <ChangeOutcome label={swarm.change.last.label} result={swarm.change.last.result} success={(said) => said} />
        ) : null}
        <StoppedNotice swarm={swarm} now={now} />
        <ControlsUnread swarm={swarm} now={now} />
        {section === 'providers' ? <ProvidersPanel now={now} onChanged={changed} /> : null}
        {section === 'cloudflare' ? <CloudflarePanel now={now} /> : null}
        {section === 'spending' ? <SpendingPanel limits={limits} now={now} onChanged={changed} /> : null}
        {section === 'github' ? (
          <>
            <GitHubPanel back={back} now={now} enabled={session.swarmGitHub === true} />
            {session.swarmGitHubTriggers ? <GitHubRules now={now} /> : null}
          </>
        ) : null}
      </div>
    </>
  );
}

/** `back` is set on the page that connects GitHub, with what GitHub added to its address, if anything. */
export function SwarmPage({ back, section = 'sessions' }: { back?: URLSearchParams; section?: string }) {
  const { session } = useConsole();
  const current = sectionOf(section, back);
  if (!holds(session.scopes, MANAGE_SWARM)) {
    return (
      <>
        <div class="panel-head">
          <h1>{TITLES[current]}</h1>
        </div>
        <Locked scope={MANAGE_SWARM} what="Swarm" />
      </>
    );
  }
  if (current === 'sessions') return <SessionsPage />;
  return <SwarmSettings key={current} section={current} back={back} />;
}
