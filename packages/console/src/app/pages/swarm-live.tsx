import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { Fragment } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { Panel } from '../components.js';
import { useConsole } from '../state.js';
import { titleOf } from '../swarm.js';
import { followOutput, type LiveView, liveStatus } from '../swarm-live.js';

type Agent = SwarmRunView['assignments'][number];

/** Close enough to the end to count as following it. */
const NEAR_END_PX = 8;
const OVER = new Set<Agent['state']>(['succeeded', 'failed', 'blocked', 'cancelled']);

/** Reads while it is on the page and the tab is shown. */
function Output({ runId, assignmentId, label }: { runId: string; assignmentId: string; label: string }) {
  const { client, onSignedOut } = useConsole();
  const [view, setView] = useState<LiveView | null>(null);
  const [follows, setFollows] = useState(true);
  const box = useRef<HTMLElement>(null);

  useEffect(() => {
    const follower = followOutput({
      read: (cursor, signal) =>
        client.get(
          'GET /swarm/runs/{runId}/assignments/{assignmentId}/output',
          { runId, assignmentId },
          cursor ?? {},
          signal,
        ),
      visible: () => document.visibilityState === 'visible',
      now: Date.now,
      onChange: (next) => {
        setView(next);
        if (next.failure?.kind === 'signed_out') onSignedOut();
      },
    });
    const wake = () => {
      if (document.visibilityState === 'visible') follower.poke();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      follower.stop();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [client, runId, assignmentId, onSignedOut]);

  const parts = view?.parts ?? [];
  useLayoutEffect(() => {
    if (follows && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [parts, follows]);

  const { state, detail } = view ? liveStatus(view) : { state: 'Loading the output…', detail: null };
  return (
    <>
      {/* Only a change of state is announced: neither new lines nor the passing seconds. */}
      <p class="meta" role="status">
        {state}
      </p>
      {detail ? <p class="meta">{detail}</p> : null}
      {parts.length > 0 ? (
        <section
          class="swarm-output"
          aria-label={label}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a keyboard user scrolls it with the arrow keys.
          tabIndex={0}
          ref={box}
          onScroll={({ currentTarget: at }) =>
            setFollows(at.scrollHeight - at.scrollTop - at.clientHeight < NEAR_END_PX)
          }
        >
          <pre>
            {parts.map((part, index) => (
              <Fragment key={index}>
                {index > 0 ? <span class="swarm-gap">Some output was not kept.</span> : null}
                {part}
              </Fragment>
            ))}
          </pre>
        </section>
      ) : null}
      {parts.length > 0 && !follows ? (
        <button
          type="button"
          onClick={() => {
            setFollows(true);
            box.current?.focus();
          }}
        >
          Latest
        </button>
      ) : null}
    </>
  );
}

/**
 * The output of each coding agent at work, closed at first: nothing is read before the person opens
 * it. One that is open stays when its agent ends, so what was read does not vanish.
 */
export function LiveOutputPanel({ run }: { run: SwarmRunView }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const listed = run.assignments.filter(
    (agent) =>
      open.has(agent.id) ||
      (!run.finished && agent.attempts > 0 && agent.state !== 'pending' && !OVER.has(agent.state)),
  );
  if (listed.length === 0) return null;
  return (
    <Panel title="Live output" id="swarm-live">
      <p class="meta">
        What the commands of an agent print. Known kinds of secrets are removed, but an unusual one may still show.
      </p>
      {listed.map((agent) => {
        const title = titleOf(agent.title);
        return (
          <details
            key={agent.id}
            class="swarm-more"
            onToggle={({ currentTarget }) => {
              const isOpen = currentTarget.open;
              setOpen((before) => {
                const next = new Set(before);
                if (isOpen) next.add(agent.id);
                else next.delete(agent.id);
                return next;
              });
            }}
          >
            <summary>Live output of {title}</summary>
            {open.has(agent.id) ? (
              <Output runId={run.runId} assignmentId={agent.id} label={`Live output of ${title}`} />
            ) : null}
          </details>
        );
      })}
    </Panel>
  );
}
