import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useConsole } from '../state.js';
import { markdown } from '../swarm-markdown.js';
import {
  durationLabel,
  followTranscript,
  inputPreview,
  laidOut,
  type MessageEntry,
  NO_TRANSCRIPT,
  type ToolEntry,
  type Transcript,
  toolTitle,
  usageLine,
} from '../swarm-transcript.js';
import { AgentAvatar } from './swarm-avatar.js';
import { Ago } from './swarm-parts.js';

/** The transcript of one run while the page may show it; nothing is kept once it may not. */
export function useTranscript(runId: string, enabled: boolean, working: boolean, finished: boolean): Transcript {
  const { client, onSignedOut } = useConsole();
  const [held, setHeld] = useState<{ runId: string; transcript: Transcript } | null>(null);
  const run = useRef({ working, finished });
  run.current = { working, finished };
  const follower = useRef<ReturnType<typeof followTranscript> | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const follow = followTranscript({
      read: (after, signal) => client.get('GET /swarm/runs/{runId}/transcript', { runId }, { after }, signal),
      run: () => run.current,
      visible: () => document.visibilityState === 'visible',
      now: () => performance.now(),
      onChange: (transcript) => setHeld({ runId, transcript }),
      onSignedOut,
    });
    follower.current = follow;
    const wake = () => {
      if (document.visibilityState === 'visible') follow.poke();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      follow.stop();
      follower.current = null;
      setHeld(null);
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [enabled, runId, client, onSignedOut]);
  // Work that starts again, or a run that ends, is read at once.
  useEffect(() => follower.current?.poke(), [working, finished]);
  return enabled && held?.runId === runId ? held.transcript : NO_TRANSCRIPT;
}

/** What an agent wrote, with its Markdown. Nothing in it is ever HTML. */
export function Prose({ text }: { text: string }) {
  const nodes = useMemo(() => markdown(text), [text]);
  return (
    <div class="md" dir="auto">
      {nodes}
    </div>
  );
}

export function AgentName({ index, name }: { index: number; name: string }) {
  return (
    <>
      <AgentAvatar index={index} />
      <strong title={name}>{name}</strong>
    </>
  );
}

export function Reply({
  entry,
  name,
  index,
  now,
  over,
}: {
  entry: MessageEntry;
  name: string;
  index: number;
  now: number;
  /** Nothing more can come for it, so it is not being written any more. */
  over: boolean;
}) {
  // Only tool calls came of this answer, and each has its own row.
  if (entry.done && !entry.text) {
    return (
      <p class="swarm-usage">
        {name} · {usageLine(entry.usage)}
      </p>
    );
  }
  return (
    <article class="swarm-reply" aria-busy={!entry.done && !over}>
      <header>
        <AgentName index={index} name={name} />
        <Ago value={entry.at} now={now} />
      </header>
      <Prose text={entry.text} />
      {entry.done ? (
        <p class="swarm-usage">{usageLine(entry.usage)}</p>
      ) : over ? (
        <p class="swarm-usage">Not finished</p>
      ) : (
        <p class="swarm-writing">
          <span class="swarm-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          Writing…
        </p>
      )}
    </article>
  );
}

const TOOL_STATE = {
  running: { label: 'Running', tone: 'unknown' },
  completed: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'error' },
} as const;

function Block({ label, text, empty }: { label: string; text: string | null; empty: string }) {
  return (
    <>
      <h4>{label}</h4>
      {text ? (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user scrolls it with the arrow keys.
        <pre tabIndex={0}>{laidOut(text)}</pre>
      ) : (
        <p class="meta">{empty}</p>
      )}
    </>
  );
}

/** One tool call, closed until the person opens it. */
export function ToolCall({ entry, over }: { entry: ToolEntry; over: boolean }) {
  const [open, setOpen] = useState(false);
  const running = entry.state === 'running' && !over;
  const state = TOOL_STATE[entry.state] ?? TOOL_STATE.running;
  const tone = state.tone;
  const label = entry.state === 'running' && over ? 'Not finished' : state.label;
  return (
    <details class="swarm-tool" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span class={`swarm-mark tone-${tone}`} aria-hidden="true" />
        <strong>{toolTitle(entry.name)}</strong>
        <span class="swarm-tool-preview">{inputPreview(entry.input)}</span>
        <span class="meta">
          {label}
          {entry.durationMs === null ? '' : ` · ${durationLabel(entry.durationMs)}`}
        </span>
      </summary>
      {open ? (
        <div class="swarm-tool-body">
          <Block label="Input" text={entry.input} empty="Nothing went in." />
          <Block label="Output" text={entry.output} empty={running ? 'No output yet.' : 'No output.'} />
          {entry.truncated ? <p class="meta">This is long, so part of it was left out.</p> : null}
        </div>
      ) : null}
    </details>
  );
}
