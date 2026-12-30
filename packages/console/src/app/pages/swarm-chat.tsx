import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { describeEvent, proseOf, type SwarmEvent, timelineRows, titleOf } from '../swarm.js';
import { canSteer, type Task } from '../swarm-tasks.js';
import { conversationOf, interruptedIn, spokenFor, type Transcript } from '../swarm-transcript.js';
import { SessionChannels } from './swarm-channels.js';
import { Ago } from './swarm-parts.js';
import { AgentName, Prose, Reply, ToolCall } from './swarm-transcript.js';

/** Whether the end of the log is on screen, or just under its edge: where the page scrolls instead. */
const atLogEnd = (log: HTMLElement) => {
  const { bottom } = log.getBoundingClientRect();
  return bottom > 0 && bottom <= window.innerHeight + 52;
};

interface Props {
  run: SwarmRunView;
  events: SwarmEvent[];
  tasks: Task[];
  result: SwarmResultView | undefined;
  now: number;
  busy: boolean;
  expired: boolean;
  /** The replies and tool calls of the agents; empty where the run keeps none. */
  transcript: Transcript;
  steer(text: string, requestId: string, issue?: number): Promise<boolean>;
}

export function SwarmChat({ run, events, tasks, result, now, busy, expired, transcript, steer }: Props) {
  const [channels, setChannels] = useState(false);
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState('');
  const [shown, setShown] = useState(40);
  const pending = useRef<{ target: string; text: string; id: string } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  /** Where the page scrolls instead of the log: whether the reader was at the end of the conversation. */
  const atEnd = useRef(false);
  const choices = tasks.filter((task) => canSteer(task, tasks, run));
  const target = selected ? choices.find((t) => t.id === selected) : tasks.length === 1 ? choices[0] : undefined;
  const rows = timelineRows(events).filter(
    (e) => !['checkpoint.saved', 'run.state', 'assignment.state', 'attempt.started'].includes(e.type),
  );
  const items = conversationOf(rows, transcript.entries);
  const spoken = spokenFor(transcript.entries);
  const over = interruptedIn(run, events, transcript.entries);
  /** Where the transcript already holds what an agent said, its closing words are not repeated. */
  const answers = result?.assignments.filter((a) => a.summary && !spoken.has(a.id)) ?? [];
  const last = `${rows.at(-1)?.seq} ${transcript.entries.reduce((seq, entry) => Math.max(seq, entry.seq), 0)}`;
  const nameOfAgent = (id: string | null | undefined) => {
    const task = tasks.find((t) => t.id === id);
    // One agent is named after the whole run, so its messages do not repeat the goal.
    return task && tasks.length > 1 ? titleOf(task.title) : 'Agent';
  };
  const indexOf = (id: string | null | undefined) => run.assignments.findIndex((agent) => agent.id === id);
  useEffect(() => {
    const track = () => {
      if (list.current?.offsetParent) atEnd.current = atLogEnd(list.current);
    };
    window.addEventListener('scroll', track, { passive: true });
    return () => window.removeEventListener('scroll', track);
  }, []);
  useLayoutEffect(() => {
    const log = list.current;
    if (!log) return;
    if (follows.current) log.scrollTop = log.scrollHeight;
    // A log that does not scroll itself follows with the page; a hidden one moves nothing.
    if (!log.offsetParent || getComputedStyle(log).overflowY !== 'visible') return;
    if (atEnd.current) log.lastElementChild?.scrollIntoView({ block: 'nearest' });
    atEnd.current = atLogEnd(log);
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
      atEnd.current = true;
    }
  };
  return (
    <section class="swarm-workspace" aria-label="Session workspace">
      <div class="swarm-thread">
        <div class="panel-head">
          <h2 class={channels ? undefined : 'visually-hidden'}>{channels ? 'Session channels' : 'Conversation'}</h2>
          {run.privacy !== 'private' && (
            <button type="button" onClick={() => setChannels(!channels)}>
              {channels ? 'Back to conversation' : 'Session channels'}
            </button>
          )}
          <a class="swarm-run-controls" data-native href="#swarm-about">
            Run controls
          </a>
        </div>
        {channels && <SessionChannels key={run.runId} run={run} now={now} />}
        <div
          hidden={channels}
          class="swarm-messages"
          role="log"
          aria-label="Session messages"
          // A reply that grows word by word is not read out again with every word.
          aria-relevant="additions"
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
          {transcript.trimmed ? <p class="meta">Older replies are no longer kept.</p> : null}
          {transcript.link === 'reconnecting' ? (
            <p class="meta" role="status">
              Replies are not updating. Trying again.
            </p>
          ) : null}
          {items.length > shown && (
            <button type="button" onClick={() => setShown(shown + 40)}>
              Load earlier messages
            </button>
          )}
          {items.slice(-shown).map(({ key, entry, event }) => {
            if (entry?.kind === 'tool') return <ToolCall key={key} entry={entry} over={over(entry)} />;
            if (entry) {
              return (
                <Reply
                  key={key}
                  entry={entry}
                  name={nameOfAgent(entry.assignmentId)}
                  index={indexOf(entry.assignmentId)}
                  now={now}
                  over={over(entry)}
                />
              );
            }
            const owner = event.type === 'steer.accepted' || event.type === 'approval.resolved';
            const detail = describeEvent(event);
            const agent = tasks.find((t) => t.id === event.assignmentId);
            return (
              <article class={owner ? 'swarm-person' : ''} key={key}>
                <header>
                  {owner ? (
                    <strong>You</strong>
                  ) : agent ? (
                    <AgentName index={indexOf(agent.id)} name={nameOfAgent(agent.id)} />
                  ) : (
                    <strong>Swarm</strong>
                  )}
                  <Ago value={event.at} now={now} />
                </header>
                {event.type === 'activity' ? (
                  <Prose text={detail.title} />
                ) : (
                  <p>{event.type === 'steer.accepted' && event.text ? event.text : detail.title}</p>
                )}
                {detail.detail && <p class="meta">{detail.detail}</p>}
              </article>
            );
          })}
          {answers.map((a) => (
            <article key={a.id}>
              <header>
                <AgentName index={indexOf(a.id)} name={tasks.length > 1 ? `${titleOf(a.title)} · Result` : 'Result'} />
              </header>
              <Prose text={proseOf(a.summary ?? '')} />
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
            <textarea
              rows={2}
              aria-label="Message the agent"
              placeholder="Send new directions…"
              value={draft}
              readOnly={busy}
              aria-busy={busy}
              maxLength={4000}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div class="swarm-compose-bar">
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
