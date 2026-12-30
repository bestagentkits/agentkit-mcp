import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { Resource } from '../components.js';
import { Icon, type IconName } from '../icons.js';
import { href, segment } from '../router.js';
import type { ResourceState } from '../state.js';
import { formatMoney, isContentGone, runStatus, runTitle } from '../swarm.js';
import { Ago } from './swarm-parts.js';

/** The sessions Home lists; the rest are on the Sessions page. */
const SHOWN = 4;
const SAY = 'Use Swarm to fix the checkout test.';

const stateIcon = (run: SwarmRunView): IconName => (run.finished ? 'check-circle' : 'swarm');

function SessionRow({ run, now }: { run: SwarmRunView; now: number }) {
  const { label, tone } = runStatus(run);
  const done = run.assignments.filter(({ state }) => state === 'succeeded').length;
  const repository = isContentGone(run, now) ? null : run.repository;
  const spent = run.spend.chargedMicros ?? run.spend.actualMicros;
  return (
    <li>
      <a class="home-session" href={href(`/swarm/${segment(run.runId)}`)}>
        <span class={`home-session-state tone-${tone}`}>
          <Icon name={stateIcon(run)} />
        </span>
        <span class="home-session-title" dir="auto">
          <strong class="one-line">{runTitle(run, now)}</strong>
          <span class="home-session-label">{label}</span>
          <span class="meta one-line">
            {[repository, run.stale ? 'last known state' : ''].filter(Boolean).join(' · ')}
          </span>
        </span>
        <span class="home-session-progress">
          {run.assignments.length > 0 ? `${done} of ${run.assignments.length} done` : ''}
        </span>
        <span class="home-session-spend">{formatMoney(spent)}</span>
        <span class="home-session-when meta">
          <Ago value={run.updatedAt} now={now} />
        </span>
      </a>
    </li>
  );
}

export function HomeSessions({
  runs,
  now,
}: {
  runs: ResourceState<{ runs: SwarmRunView[]; more: boolean }>;
  now: number;
}) {
  return (
    <section class="home-sessions" aria-labelledby="home-sessions-title">
      <div class="panel-head">
        <h2 id="home-sessions-title">Sessions</h2>
        <a href={href('/swarm')}>View all</a>
      </div>
      <Resource state={runs} now={now} label="sessions">
        {(data) =>
          data.runs.length === 0 ? (
            <p class="meta">{data.more ? 'Older sessions are on the Sessions page.' : 'No session yet.'}</p>
          ) : (
            <>
              <ul>
                {data.runs.slice(0, SHOWN).map((run) => (
                  <SessionRow key={run.runId} run={run} now={now} />
                ))}
              </ul>
              <p class="meta home-prices">Amounts are test prices. AgentKit charges nothing.</p>
            </>
          )
        }
      </Resource>
    </section>
  );
}

/** How a session starts: from chat, with a sentence to copy. */
export function StartFromChat() {
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(SAY);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div class="home-start">
      <p>
        Start a session from Claude Code, Codex or ChatGPT. Say <strong>“{SAY}”</strong>
      </p>
      <button type="button" onClick={copy}>
        Copy
      </button>
      <span class="meta" role="status">
        {copied === null ? '' : copied ? 'Copied.' : 'Copying failed. Select the sentence instead.'}
      </span>
    </div>
  );
}
