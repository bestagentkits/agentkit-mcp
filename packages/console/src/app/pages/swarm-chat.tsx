import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { href, segment } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { describeEvent, proseOf, runStatus, runTitle, type SwarmEvent, timelineRows, titleOf } from '../swarm.js';
import { readRuns } from '../swarm-feed.js';
import { canSteer, type Task } from '../swarm-tasks.js';
import { SessionChannels } from './swarm-channels.js';
import { Ago } from './swarm-parts.js';

interface Props {
  run: SwarmRunView;
  events: SwarmEvent[];
  tasks: Task[];
  result: SwarmResultView | undefined;
  now: number;
  busy: boolean;
  expired: boolean;
  steer(text: string, requestId: string, issue?: number): Promise<boolean>;
}

export function SwarmChat({ run, events, tasks, result, now, busy, expired, steer }: Props) {
  const { client } = useConsole();
  const sessions = useResource(() => readRuns(client), [], 30000);
  const [channels, setChannels] = useState(false);
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState('');
  const [shown, setShown] = useState(40);
  const pending = useRef<{ target: string; text: string; id: string } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  const choices = tasks.filter((task) => canSteer(task, tasks, run));
  const target = selected ? choices.find((t) => t.id === selected) : tasks.length === 1 ? choices[0] : undefined;
  const rows = timelineRows(events).filter(
    (e) => !['checkpoint.saved', 'run.state', 'assignment.state', 'attempt.started'].includes(e.type),
  );
  const last = rows.at(-1)?.seq;
  const answers = result?.assignments.filter((a) => a.summary) ?? [];
  useLayoutEffect(() => {
    const log = list.current;
    if (log && follows.current) log.scrollTop = log.scrollHeight;
  }, [last, answers.length, channels]);
  const send = async () => {
    const text = draft.trim();
    if (!target || busy || !text) return;
    if (pending.current?.text !== text || pending.current.target !== target.id)
      pending.current = { text, target: target.id, id: crypto.randomUUID() };
    if (await steer(text, pending.current.id, tasks.length > 1 ? target.number : undefined)) {
      pending.current = null;
      setDraft('');
      follows.current = true;
    }
  };
  return (
    <section class="swarm-workspace" aria-label="Session workspace">
      <nav aria-label="Recent sessions">
        <strong>Recent sessions</strong>
        {sessions.result?.ok &&
          sessions.result.data.runs.map((item) => (
            <a
              key={item.runId}
              aria-current={item.runId === run.runId ? 'page' : undefined}
              href={href(`/swarm/${segment(item.runId)}`)}
            >
              <span>{runTitle(item, now)}</span>
              <small>
                {runStatus(item).label} · <Ago value={item.updatedAt} now={now} />
              </small>
            </a>
          ))}
        <a href={href('/swarm')}>Browse sessions</a>
      </nav>
      <div class="swarm-thread">
        <div class="panel-head">
          <h2>{channels ? 'Session channels' : 'Conversation'}</h2>
          {run.privacy !== 'private' && (
            <button type="button" onClick={() => setChannels(!channels)}>
              {channels ? 'Back to conversation' : 'Session channels'}
            </button>
          )}
          <a data-native href="#swarm-about">
            Run controls
          </a>
        </div>
        {channels && (
          <SessionChannels
            run={run}
            sessions={sessions.result?.ok ? sessions.result.data.runs : []}
            now={now}
            refreshPeers={sessions.reload}
          />
        )}
        <div
          hidden={channels}
          class="swarm-messages"
          role="log"
          aria-label="Session messages"
          ref={list}
          onScroll={(e) => {
            const el = e.currentTarget;
            follows.current = el.scrollHeight - el.scrollTop - el.clientHeight < 52;
          }}
        >
          <article class="swarm-person">
            <strong>Goal</strong>
            <p>{run.goal}</p>
          </article>
          {expired ? <p class="meta">Earlier activity has expired.</p> : null}
          {rows.length > shown && (
            <button type="button" onClick={() => setShown(shown + 40)}>
              Load earlier messages
            </button>
          )}
          {rows.slice(-shown).map((event) => {
            const owner = event.type === 'steer.accepted' || event.type === 'approval.resolved';
            const detail = describeEvent(event);
            const agent = tasks.find((t) => t.id === event.assignmentId);
            return (
              <article class={owner ? 'swarm-person' : ''} key={event.seq}>
                <header>
                  <strong>{owner ? 'You' : agent ? titleOf(agent.title) : 'Swarm'}</strong>
                  <Ago value={event.at} now={now} />
                </header>
                <p>{event.type === 'steer.accepted' && event.text ? event.text : detail.title}</p>
                {detail.detail && <p class="meta">{detail.detail}</p>}
              </article>
            );
          })}
          {answers.map((a) => (
            <article key={a.id}>
              <strong>{titleOf(a.title)} · Result</strong>
              <p>{proseOf(a.summary ?? '')}</p>
            </article>
          ))}
        </div>
        {choices.length > 0 ? (
          <form
            hidden={channels}
            class="swarm-compose"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            {tasks.length > 1 && (
              <label>
                Send to{' '}
                <select disabled={busy} value={selected} onChange={(e) => setSelected(e.currentTarget.value)}>
                  <option value="">Choose an active task</option>
                  {choices.map((t) => (
                    <option key={t.id} value={t.id}>
                      {titleOf(t.title)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <textarea
              rows={2}
              aria-label="Message the agent"
              placeholder="Send new directions…"
              value={draft}
              disabled={busy}
              maxLength={4000}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div class="panel-head">
              <small>Read at the next step · Ctrl / ⌘ + Enter</small>
              <button type="submit" class="primary" disabled={busy || !draft.trim() || !target}>
                Send
              </button>
            </div>
          </form>
        ) : (
          <p class="meta" hidden={channels}>
            {run.finished ? 'Session ended. This conversation is read-only.' : 'No agent is ready for directions.'}
          </p>
        )}
      </div>
    </section>
  );
}
