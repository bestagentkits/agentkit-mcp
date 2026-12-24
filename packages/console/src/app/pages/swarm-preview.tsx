import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import { ChangeOutcome, FailureNotice, Locked, Panel, Status } from '../components.js';
import { holds } from '../format.js';
import { href, segment } from '../router.js';
import { useChange, useConsole } from '../state.js';
import { titleOf } from '../swarm.js';
import {
  CLOSE_TABS,
  closedPreviewLabel,
  entryAddress,
  isPreviewOpen,
  PREVIEW_ENDS,
  PREVIEW_KEEP_MS,
  PREVIEW_MAY_OPEN,
  PREVIEW_WARNING,
  previewedAgents,
} from '../swarm-preview.js';
import { MANAGE_SWARM } from './swarm-parts.js';

/** While this page is open and a preview is ready, its sign-ins do not run out. */
function useKeep(run: SwarmRunView) {
  const { client } = useConsole();
  const ready = run.finished
    ? ''
    : run.assignments
        .filter(({ preview }) => preview?.state === 'ready')
        .map(({ id }) => id)
        .join('\n');
  useEffect(() => {
    if (!ready) return;
    // Also while this tab is hidden: the person is then most likely looking at the preview.
    const timer = setInterval(() => {
      for (const assignmentId of ready.split('\n')) {
        void client.post('POST /swarm/runs/{runId}/preview', { runId: run.runId }, { action: 'keep', assignmentId });
      }
    }, PREVIEW_KEEP_MS);
    return () => clearInterval(timer);
  }, [client, run.runId, ready]);
}

/** The private previews of a run: what is open, how to look at it and how to close it. */
export function PreviewPanel({ run, onChanged }: { run: SwarmRunView; onChanged: () => void }) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  useKeep(run);
  const agents = previewedAgents(run);
  if (agents.length === 0 && !run.mayPreview) return null;
  const several = run.assignments.length > 1;
  const close = async (assignmentId: string) => {
    await change.run('Close preview', () =>
      client.post('POST /swarm/runs/{runId}/preview', { runId: run.runId }, { action: 'close', assignmentId }),
    );
    onChanged();
  };
  return (
    <Panel title="Preview" id="swarm-preview">
      {change.last ? (
        <ChangeOutcome
          label={change.last.label}
          result={change.last.result}
          success={() => `The preview was closed. ${CLOSE_TABS}`}
        />
      ) : null}
      {isPreviewOpen(run) ? (
        <div class="notice notice-warn">
          <strong>{PREVIEW_WARNING}</strong>
          <div>{PREVIEW_ENDS}</div>
        </div>
      ) : null}
      {agents.length === 0 ? <p class="meta">{PREVIEW_MAY_OPEN}</p> : null}
      {agents.map(({ id, title, preview }) => {
        const name = several ? titleOf(title) : null;
        // A run that is over has no preview, whatever was last heard of it.
        const state = run.finished ? 'closed' : preview.state;
        return (
          <div key={id} class={several ? 'swarm-card' : undefined}>
            {name ? <h3>{name}</h3> : null}
            {state === 'starting' ? (
              <p role="status">
                <Status tone="unknown">Starting the preview…</Status>
              </p>
            ) : null}
            {state === 'ready' ? (
              <>
                <p role="status">
                  <Status tone="ok">The preview is ready</Status>
                </p>
                <div class="actions">
                  <a
                    class="button button-primary"
                    href={href(`/swarm/${segment(run.runId)}/preview/${segment(id)}`)}
                    target="_blank"
                    rel="noopener"
                    aria-label={name ? `Open preview: ${name}` : undefined}
                  >
                    Open preview
                  </a>
                  <button
                    type="button"
                    disabled={change.busy !== null}
                    aria-label={name ? `Close preview: ${name}` : undefined}
                    onClick={() => close(id)}
                  >
                    Close preview
                  </button>
                </div>
                <p class="meta">Opens in a new tab. Network cost of visits: not measured.</p>
              </>
            ) : null}
            {state === 'closed' ? (
              <p class="meta">
                {closedPreviewLabel(preview.state === 'closed' ? preview.reason : 'work_ended')} {CLOSE_TABS}
              </p>
            ) : null}
          </div>
        );
      })}
    </Panel>
  );
}

/**
 * The page in the new tab: asks for a one-time way in and hands the tab over to the preview. The
 * address is used at once and never shown or kept.
 */
function Entry({ runId, assignmentId }: { runId: string; assignmentId: string }) {
  const { client } = useConsole();
  const change = useChange<unknown>();
  const [unusable, setUnusable] = useState(false);
  const open = async () => {
    setUnusable(false);
    const answer = await change.run('Open preview', () =>
      client.post('POST /swarm/runs/{runId}/preview', { runId }, { action: 'open', assignmentId }),
    );
    if (!answer?.ok) return;
    const address = entryAddress((answer.data as { url?: string }).url);
    // Replaced, so that Back does not return to a page that asks again.
    if (address) window.location.replace(address);
    else setUnusable(true);
  };
  const failure = change.last && !change.last.result.ok ? change.last.result : null;
  return (
    <>
      <h1>Preview</h1>
      <p>{PREVIEW_WARNING}</p>
      {failure ? <FailureNotice failure={failure} /> : null}
      {unusable ? (
        <div class="notice notice-error" role="alert">
          The gateway did not answer with a preview address.
        </div>
      ) : null}
      <div class="actions">
        <button type="button" class="primary" disabled={change.busy !== null} onClick={open}>
          {failure || unusable ? 'Try again' : 'Open preview'}
        </button>
      </div>
      {change.busy !== null ? <p role="status">Opening the preview…</p> : null}
      <p>
        <a href={href(`/swarm/${segment(runId)}`)}>Back to the run</a>
      </p>
    </>
  );
}

export function PreviewEntryPage(props: { runId: string; assignmentId: string }) {
  const { session } = useConsole();
  if (!holds(session.scopes, MANAGE_SWARM)) return <Locked scope={MANAGE_SWARM} what="Opening a preview" />;
  return <Entry {...props} />;
}
