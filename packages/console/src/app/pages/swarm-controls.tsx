import { FailureNotice } from '../components.js';
import { useChange, useConsole, useResource } from '../state.js';
import { canStopAll, stoppingLabel } from '../swarm.js';
import { Ago, ConfirmButton } from './swarm-parts.js';

const REFRESH_MS = 30_000;

/** Stopping all of Swarm and letting it start runs again, the same on every Swarm page. */
export function useSwarmControls(onChanged: () => void) {
  const { client } = useConsole();
  const controls = useResource(() => client.get('GET /swarm/controls'), [], REFRESH_MS);
  const change = useChange<string>();
  /** Send one change; the answer becomes the sentence shown, and the page reads itself again. */
  const act = async (label: string, send: Parameters<typeof change.run>[1]) => {
    if (!(await change.run(label, send))) return;
    controls.reload();
    onChanged();
  };
  const stopAll = () =>
    act('Stop everything', async () => {
      const answer = await client.post('POST /swarm/controls/stop');
      return answer.ok ? { ...answer, data: stoppingLabel(answer.data.runs) } : answer;
    });
  const lift = () =>
    act('Allow new runs', async () => {
      const answer = await client.post('POST /swarm/controls/resume');
      return answer.ok
        ? { ...answer, data: 'Agents can start new runs again without asking you. Stopped runs stay stopped.' }
        : answer;
    });
  // Only the latest answer says that Swarm is stopped: an older one may be out of date, and must not hide the stop button.
  const known = controls.result?.ok ? controls.result.data : undefined;
  return { controls, change, act, stopAll, lift, known, busy: change.busy !== null };
}

type Controls = ReturnType<typeof useSwarmControls>;

export function StoppedNotice({ swarm, now }: { swarm: Controls; now: number }) {
  const stoppedAt = swarm.known?.stoppedAt ?? null;
  if (stoppedAt === null) return null;
  return (
    <div class="notice notice-warn" role="status">
      <strong>Swarm is stopped: no new run can start.</strong>
      <div>
        You stopped Swarm <Ago value={stoppedAt} now={now} />. Runs that were going are told to stop; each session says
        when it has.
      </div>
      <button type="button" class="primary" disabled={swarm.busy} onClick={swarm.lift}>
        Allow new runs again
      </button>
    </div>
  );
}

export function ControlsUnread({ swarm, now }: { swarm: Controls; now: number }) {
  const { controls } = swarm;
  if (!controls.result || controls.result.ok) return null;
  return (
    <>
      <p>
        The console could not check whether Swarm is stopped.
        {controls.last?.data.stoppedAt ? (
          <>
            {' '}
            It was stopped when last checked, <Ago value={controls.last.receivedAt} now={now} />.
          </>
        ) : null}{' '}
        You can still stop everything.
      </p>
      <FailureNotice failure={controls.result} onRetry={controls.reload} />
    </>
  );
}

/** Belongs in the page header. */
export function StopEverything({ swarm }: { swarm: Controls }) {
  if (!canStopAll(swarm.known)) return null;
  return (
    <ConfirmButton
      label="Stop everything"
      keepLabel="Keep going"
      busy={swarm.busy}
      consequences="Every run stops, including ones waiting for you, approvals no agent used yet are taken back, and no new run can start until you allow it. Finished work is kept. Stopped runs cannot continue."
      onConfirm={swarm.stopAll}
    />
  );
}
