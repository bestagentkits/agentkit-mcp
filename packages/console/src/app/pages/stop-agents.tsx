import type { StopEnvelope } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef } from 'preact/hooks';
import { FailureNotice, useNow } from '../components.js';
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
 * The stop of every agent, on each page (ADR 0059): the question the button in the top bar opens, and
 * while the stop holds a banner with the way back. `onKnown` tells the shell which of the two applies.
 */
export function StopAgents({
  asking,
  onClose,
  onKnown,
}: {
  asking: boolean;
  onClose: () => void;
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
  const { key } = useLocation();
  useEffect(() => resume.clear(), [key]);
  // Only the latest answer counts: an older one must not hide the button.
  const known = permissions.result?.ok ? permissions.result.data.stoppedAt : undefined;
  const state = known === undefined ? 'unknown' : known === null ? 'working' : 'stopped';
  useEffect(() => onKnown(state), [state]);
  useEffect(() => {
    if (asking) keep.current?.focus();
  }, [asking]);

  const stopAll = async () => {
    resume.clear();
    onClose();
    await stop.run('Stop all agents', () => client.post('POST /permissions/stop', {}, {}));
    permissions.reload();
  };
  const letWork = async () => {
    stop.clear();
    await resume.run('Let agents work again', () => client.post('POST /permissions/resume', {}, {}));
    permissions.reload();
  };
  const stopFailure = stop.last && !stop.last.result.ok ? stop.last.result : null;
  const resumeFailure = resume.last && !resume.last.result.ok ? resume.last.result : null;

  return (
    <>
      {asking && known == null ? (
        <fieldset
          class="confirm-panel stop-question"
          onKeyDown={(event: KeyboardEvent) => {
            if (event.key === 'Escape') onClose();
          }}
        >
          <legend>Stop all agents?</legend>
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
        </fieldset>
      ) : null}
      {stopFailure ? (
        <>
          <p class="notice notice-error" role="alert">
            <strong>Your agents may still be working: the stop did not go through.</strong>
          </p>
          <FailureNotice failure={stopFailure} onRetry={stopAll} />
        </>
      ) : null}
      {typeof known === 'number' ? (
        <div class="notice notice-warn stopped-banner" role="status">
          <strong>All your agents are stopped.</strong>
          <div>
            You stopped them <Ago value={known} now={now} />. Every new call is refused; one already sent to a server
            may still finish there.{stop.last?.result.ok ? ` ${endedLabel(stop.last.result.data)}` : ''}
          </div>
          <button type="button" class="primary" disabled={resume.busy !== null} onClick={letWork}>
            Let agents work again
          </button>
          {resumeFailure ? <FailureNotice failure={resumeFailure} onRetry={letWork} /> : null}
        </div>
      ) : null}
      {resume.last?.result.ok ? (
        <p class="notice" role="status">
          Your agents can work again. What was stopped stays stopped: ask an agent to start it anew.
        </p>
      ) : null}
    </>
  );
}
