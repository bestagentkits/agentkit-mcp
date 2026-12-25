import type { SwarmMessageView, SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import type { Failure } from '../api.js';
import { FailureNotice } from '../components.js';
import { type ResourceState, useConsole } from '../state.js';
import { isContentGone, titleOf } from '../swarm.js';
import { messageLabel, readFor, SOURCES_DELETED, type SourcesRead, sourcesIn, sourcesOf } from '../swarm-detail.js';
import { Ago } from './swarm-parts.js';

const SOURCES_SHOWN = 20;

interface AgentProps {
  run: SwarmRunView;
  agentId: string;
  /** The task, when the run has several: it names the section for a screen reader. */
  title: string;
}

/**
 * What one agent sent and was sent. Nothing is read before the section is opened; `count` grows when the
 * run says that a message was sent, and only then more is asked for.
 */
function Messages({ run, agentId, title, count, now }: AgentProps & { count: number; now: number }) {
  const { client, onSignedOut } = useConsole();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<SwarmMessageView[]>([]);
  const [more, setMore] = useState(false);
  const [read, setRead] = useState(false);
  const [asked, setAsked] = useState(0);
  const [failure, setFailure] = useState<Failure | null>(null);
  const last = messages.at(-1)?.seq ?? 0;
  const gone = isContentGone(run, now) || failure?.code === 'content_deleted';

  // What was read before the content was deleted does not stay on the page.
  useEffect(() => {
    if (!gone) return;
    setMessages([]);
    setMore(false);
  }, [gone]);

  useEffect(() => {
    if (!open || gone) return;
    const stop = new AbortController();
    client
      .get(
        'GET /swarm/runs/{runId}/assignments/{assignmentId}/messages',
        { runId: run.runId, assignmentId: agentId },
        { after: last },
        stop.signal,
      )
      .then((answer) => {
        if (stop.signal.aborted) return;
        if (answer.ok) {
          setFailure(null);
          setRead(true);
          setMore(answer.data.more);
          setMessages((before) => {
            const known = before.at(-1)?.seq ?? 0;
            return [...before, ...answer.data.messages.filter(({ seq }) => seq > known)];
          });
        } else {
          setFailure(answer);
          if (answer.kind === 'signed_out') onSignedOut();
        }
      });
    return () => stop.abort();
    // `last` is not a reason to read: the next page is read when the person asks for it.
  }, [open, gone, count, asked, client, run.runId, agentId, onSignedOut]);

  const nameOf = (id: string) => titleOf(run.assignments.find((agent) => agent.id === id)?.title ?? id);
  return (
    <details class="swarm-more" onToggle={({ currentTarget }) => setOpen(currentTarget.open)}>
      <summary aria-label={title ? `Messages of ${title}` : undefined}>Messages</summary>
      {!open ? null : gone ? (
        <p class="meta">The messages of this run were deleted with its content.</p>
      ) : (
        <>
          <p class="meta">What this agent and the others told each other. An agent wrote it, so check what matters.</p>
          {failure ? <FailureNotice failure={failure} /> : null}
          {!read && !failure ? <p class="meta">Loading messages…</p> : null}
          {read && messages.length === 0 ? <p class="empty-state">No messages.</p> : null}
          <ol class="swarm-timeline">
            {messages.map((message) => (
              <li key={message.id} class="swarm-event">
                <span class="meta">
                  {messageLabel(message, messages)} from {nameOf(message.from)} to{' '}
                  {message.to === null ? 'all linked tasks' : nameOf(message.to)} · <Ago value={message.at} now={now} />
                </span>
                <span class="swarm-text">{message.text}</span>
              </li>
            ))}
          </ol>
          {more || failure ? (
            <button type="button" onClick={() => setAsked(asked + 1)}>
              {failure ? 'Try again' : 'Show more messages'}
            </button>
          ) : null}
        </>
      )}
    </details>
  );
}

/** The sources that research found, from the `sources.json` it handed over. Each list is read once. */
function Sources({
  run,
  agentId,
  title,
  result,
  now,
}: AgentProps & { result: ResourceState<SwarmResultView>; now: number }) {
  const { client, onSignedOut } = useConsole();
  const [open, setOpen] = useState(false);
  const [read, setRead] = useState<SourcesRead<Failure> | null>(null);
  const [asked, setAsked] = useState(0);
  const [shown, setShown] = useState(SOURCES_SHOWN);
  const { artifactId, note } = sourcesOf(run, result.last?.data.files, agentId, now);
  const unlisted = result.last ? undefined : result.result;
  const { sources, failure } = readFor(read, artifactId);

  useEffect(() => {
    if (!open || artifactId === null || sources !== undefined) return;
    let live = true;
    setRead(null);
    client.file(run.runId, artifactId).then((answer) => {
      if (!live) return;
      if (answer.ok) setRead({ artifactId, sources: sourcesIn(answer.data) });
      else {
        setRead({ artifactId, failure: answer });
        if (answer.kind === 'signed_out') onSignedOut();
      }
    });
    return () => {
      live = false;
    };
  }, [open, artifactId, sources, asked, client, run.runId, onSignedOut]);

  const retry = (again: () => void) => (
    <button type="button" onClick={again}>
      Try again
    </button>
  );
  const body = () => {
    if (artifactId === null) {
      if (note) return <p class="meta">{note}</p>;
      if (!unlisted || unlisted.ok) return <p class="meta">Loading sources…</p>;
      return (
        <>
          <FailureNotice failure={unlisted} />
          {retry(result.reload)}
        </>
      );
    }
    if (failure?.code === 'content_deleted') return <p class="meta">{SOURCES_DELETED}</p>;
    if (failure) {
      return (
        <>
          <FailureNotice failure={failure} />
          {retry(() => setAsked(asked + 1))}
        </>
      );
    }
    if (sources === undefined) return <p class="meta">Loading sources…</p>;
    return (
      <>
        {note ? <p class="meta">{note}</p> : null}
        {sources === null ? (
          <p class="meta">The list of sources cannot be shown here. Download sources.json under Files.</p>
        ) : sources.length === 0 ? (
          <p class="empty-state">No source was found or read.</p>
        ) : (
          <>
            <p class="meta">A source shows where to look. Nobody checked that it says what the result says.</p>
            <ul>
              {sources.slice(0, shown).map((source) => (
                <li key={source.id}>
                  {source.href ? (
                    <a href={source.href} target="_blank" rel="noopener noreferrer nofollow">
                      {source.title}
                    </a>
                  ) : (
                    <span>{source.title}</span>
                  )}
                  <div class="meta">{[source.id, source.host, source.use].filter(Boolean).join(' · ')}</div>
                </li>
              ))}
            </ul>
            {sources.length > shown ? (
              <button type="button" onClick={() => setShown(shown + SOURCES_SHOWN)}>
                Show more sources
              </button>
            ) : null}
          </>
        )}
      </>
    );
  };
  return (
    <details class="swarm-more" onToggle={({ currentTarget }) => setOpen(currentTarget.open)}>
      <summary aria-label={title ? `Sources of ${title}` : undefined}>Sources</summary>
      {open ? body() : null}
    </details>
  );
}

/** What the detail of one agent adds to its state: its messages and, in research, its sources. */
export function AgentExtras({
  run,
  agentId,
  title,
  messageCount,
  result,
  now,
}: AgentProps & { messageCount: number; result: ResourceState<SwarmResultView>; now: number }) {
  // Only agents that depend on one another can write to each other. A gateway of another release may say nothing
  // about it.
  const linked = run.assignments.some(({ id, dependsOn = [] }) =>
    id === agentId ? dependsOn.length > 0 : dependsOn.includes(agentId),
  );
  return (
    <>
      {linked ? <Messages run={run} agentId={agentId} title={title} count={messageCount} now={now} /> : null}
      {run.profile === 'research' ? (
        <Sources run={run} agentId={agentId} title={title} result={result} now={now} />
      ) : null}
    </>
  );
}
