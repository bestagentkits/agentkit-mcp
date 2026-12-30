import { href, segment } from '../router.js';
import { useConsole } from '../state.js';
import { isContentGone, progressLabel, runStatus, runTitle } from '../swarm.js';
import { type InboxItem, inboxBudget } from '../swarm-inbox.js';
import { isPreviewOpen } from '../swarm-preview.js';
import { Ago } from './swarm-parts.js';

/** Draft pull requests the run is known to have opened. */
const draftsOf = ({ assignments }: InboxItem['run']) =>
  new Set(
    assignments.flatMap(({ effects }) =>
      (effects ?? []).filter((e) => e.kind === 'pull_request' && e.receipt).map((e) => e.target),
    ),
  ).size;

/** One run as a dense row: state, title, what it needs, then progress, cost and age. */
export function RunRow({ item: { run, hint }, now }: { item: InboxItem; now: number }) {
  const { session } = useConsole();
  const gone = isContentGone(run, now);
  const { label, tone } = runStatus(run);
  const drafts = draftsOf(run);
  return (
    <li class="swarm-card">
      <div class="swarm-row">
        <span class={`swarm-mark tone-${tone}${run.finished ? ' is-done' : ''}`} aria-hidden="true" />
        <div class="swarm-row-main">
          <a href={href(`/swarm/${segment(run.runId)}`)}>{runTitle(run, now)}</a>
          <span class={`swarm-state tone-${tone}`}>{label}</span>
          {!gone && session.swarmPreview && isPreviewOpen(run) ? (
            <span class="swarm-state tone-ok">Preview open</span>
          ) : null}
          {hint ? <span class="meta">{hint}</span> : null}
          <span class="meta">
            {gone ? 'Saved content no longer available' : run.repository}
            {run.stale ? ' · last known state, the service that runs it is not answering' : ''}
          </span>
        </div>
        <span class="swarm-cell">{drafts > 0 ? `${drafts} draft ${drafts === 1 ? 'PR' : 'PRs'}` : ''}</span>
        <span class="swarm-cell">{progressLabel(run.assignments)}</span>
        <span class="swarm-cell">{inboxBudget(run.spend)}</span>
        <span class="swarm-cell swarm-when">
          <span class="visually-hidden">Updated </span>
          <Ago value={run.updatedAt} now={now} />
        </span>
      </div>
    </li>
  );
}
