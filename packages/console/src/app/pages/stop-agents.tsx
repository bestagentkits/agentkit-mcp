import type { StopEnvelope } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import { FailureNotice, useNow } from '../components.js';
import { Dismissable } from '../dismiss.js';
import { holds } from '../format.js';
import { useLocation } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import { Ago } from './swarm-parts.js';

/** What a stop ended, in the words of the banner. */
export function endedLabel({ tasks, swarmRuns }: Pick<StopEnvelope, 'tasks' | 'swarmRuns'>): string {
  const parts = [
    ...(tasks > 0 ? [tasks === 1 ? '1 background task' : `${tasks} background tasks`] : []),
    ...(swarmRuns > 0 ? [swarmRuns === 1 ? '1 Swarm run' : `${swarmRuns} Swarm runs`] : []),
  ];
  return parts.length === 0 ? 'Nothing was running in the background.' : `Told to end: ${parts.join(' and ')}.`;
}

/**
 * The stop of every agent, on each page (ADR 0061): the question the button in the top bar opens, and
 * while the stop holds a banner with the way back. `onKnown` tells the shell which of the two applies.
 */
export function StopAgents({
  asking,
  onClose,
  opener,
  onKnown,
}: {
  asking: boolean;
  onClose: () => void;
  /** The button that asked, when a button did. */
  opener: () => HTMLElement | null;
  onKnown: (state: 'working' | 'stopped' | 'unknown') => void;
}) {
  const { client, session } = useConsole();
  const now = useNow();
  const permissions = useResource(
    holds(session.scopes, 'mcp:manage') ? () => client.get('GET /permissions') : null,
    [],
    60_000,
  );
  const stop = useChange<StopEnvelope>();
  const resume = useChange<{ stoppedAt: null }>();
  const keep = useRef<HTMLButtonElement>(null);
  const banner = useRef<HTMLDivElement>(null);
  const resumed = useRef<HTMLParagraphElement>(null);
  const { key } = useLocation();
  useEffect(() => resume.clear(), [key]);
  // What the person just did is known before the next read, and while a read fails.
  const [done, setDone] = useState<{ stoppedAt: number | null; after: unknown } | null>(null);
  // Read when an answer arrives: a timed read may have landed while the change was on its way.
  const lastRead = useRef(permissions.last);
  lastRead.current = permissions.last;
  // Only the latest answer hides the button; an older one still shows the banner, so the way back stays.
  const read = permissions.result?.ok ? permissions.result.data.stoppedAt : undefined;
  const known = done !== null && done.after === permissions.last ? done.stoppedAt : read;
  const shown = known === undefined ? permissions.last?.data.stoppedAt : known;
  const state = known === undefined ? 'unknown' : known === null ? 'working' : 'stopped';
  useEffect(() => onKnown(state), [state]);
  useEffect(() => {
    if (asking) keep.current?.focus();
  }, [asking]);
  useEffect(() => {
    // Stopped meanwhile from elsewhere: the question is answered.
    if (asking && state === 'stopped') onClose();
  }, [asking, state]);
  useEffect(() => {
    // What an earlier change said is out of date once the stop shows.
    if (state !== 'stopped') return;
    if (stop.last && !stop.last.result.ok) stop.clear();
    if (resume.last?.result.ok) resume.clear();
  }, [state]);
  // The button that had the focus is gone after either change, so the focus follows to what it did. A
  // person who went on to something else meanwhile keeps their place.
  useEffect(() => {
    const at = document.activeElement;
    if (done && (!at || at === document.body || at.id === 'main' || at.closest('[data-stop-agents]')))
      (done.stoppedAt === null ? resumed : banner).current?.focus();
  }, [done]);

  const stopAll = async () => {
    resume.clear();
    onClose();
    const answer = await stop.run('Stop all agents', () => client.post('POST /permissions/stop', {}, {}));
    if (answer?.ok) setDone({ stoppedAt: answer.data.stoppedAt, after: lastRead.current });
    permissions.reload();
  };
  const letWork = async () => {
    stop.clear();
    const answer = await resume.run('Let agents work again', () => client.post('POST /permissions/resume', {}, {}));
    if (answer?.ok) setDone({ stoppedAt: null, after: lastRead.current });
    permissions.reload();
  };
  // An answer that was lost no longer matters once a read shows the stop.
  const stopFailure = state !== 'stopped' && stop.last && !stop.last.result.ok ? stop.last.result : null;
  const resumeFailure = resume.last && !resume.last.result.ok ? resume.last.result : null;

  return (
    <>
      {asking && state !== 'stopped' ? (
        <Dismissable
          tag="fieldset"
          class="confirm-panel stop-question"
          aria-labelledby="stop-question-title"
          onDismiss={onClose}
          returnTo={opener}
        >
          <h2 class="confirm-title" id="stop-question-title">
            Stop all agents?
          </h2>
          <div>
            Every new call is refused at once, and background tasks and Swarm runs end. They do not continue later. Your
            permission settings stay as they are.
          </div>
          <div class="actions">
            <button type="button" class="danger" onClick={stopAll}>
              Stop all agents
            </button>
            <button type="button" ref={keep} onClick={onClose}>
              Keep working
            </button>
          </div>
        </Dismissable>
      ) : null}
      {stopFailure ? (
        <>
          <p class="notice notice-error" role="alert">
            <strong>Your agents may still be working: the stop was not confirmed. Try again.</strong>
          </p>
          <FailureNotice failure={stopFailure} onRetry={stopAll} />
        </>
      ) : null}
      {typeof shown === 'number' ? (
        <div class="notice notice-warn stopped-banner" role="status" ref={banner} tabIndex={-1}>
          <strong>All your agents are stopped.</strong>
          <div>
            You stopped them <Ago value={shown} now={now} />. Every new call is refused; one already sent to a server
            may still finish there.{stop.last?.result.ok ? ` ${endedLabel(stop.last.result.data)}` : ''}
            {known === undefined ? ' This could not be checked again just now.' : ''}
          </div>
          <button type="button" class="primary" disabled={resume.busy !== null} onClick={letWork}>
            Let agents work again
          </button>
          {resumeFailure ? <FailureNotice failure={resumeFailure} onRetry={letWork} /> : null}
        </div>
      ) : null}
      {state !== 'stopped' && resume.last?.result.ok ? (
        <p class="notice" role="status" ref={resumed} tabIndex={-1}>
          Your agents can work again. What was stopped stays stopped: ask an agent to start it anew.
        </p>
      ) : null}
    </>
  );
}
