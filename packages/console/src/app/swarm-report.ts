import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { ConsoleClient } from './api.js';

const statuses = [
  ['succeeded', 'Succeeded'],
  ['failed', 'Failed'],
  ['blocked', 'Blocked'],
  ['cancelled', 'Cancelled'],
] as const;

function available(view: SwarmRunView | SwarmResultView, now: number) {
  const { content } = view;
  return (
    ['completed', 'partial', 'failed', 'cancelled'].includes(view.state) &&
    view.reason?.code !== 'access_revoked' &&
    view.assignments.every(
      ({ reason, state }) => reason?.code !== 'access_revoked' && statuses.some(([key]) => key === state),
    ) &&
    content.state === 'available' &&
    content.availableUntil !== null &&
    content.availableUntil > now &&
    view.expiresAt > now
  );
}

export function canReport(run: SwarmRunView, result: SwarmResultView, now: number) {
  return (
    run.finished &&
    !run.stale &&
    result.runId === run.runId &&
    result.state === run.state &&
    available(run, now) &&
    available(result, now)
  );
}

/** AK Render Page Spec. Only local labels and counts cross the download boundary. */
export function reportSpec(run: SwarmRunView, result: SwarmResultView, now: number) {
  if (!canReport(run, result, now)) return null;
  const { assignments, files } = result;
  const rows = statuses.map(([state, label]) => [label, String(assignments.filter((a) => a.state === state).length)]);
  const drafts = assignments.filter((a) =>
    a.effects.some(({ kind, state }) => kind === 'pull_request' && state === 'applied'),
  );
  const outputs = files.filter(
    (f) =>
      f.direction === 'output' && f.state === 'ready' && f.artifactId && (f.expiresAt === null || f.expiresAt > now),
  );
  return {
    meta: { title: 'AgentKit Swarm' },
    blocks: [
      {
        type: 'stats',
        items: [
          { label: 'Assignments', value: String(assignments.length) },
          { label: 'Draft PRs opened', value: String(drafts.length) },
          { label: 'Outputs available', value: String(outputs.length) },
        ],
      },
      { type: 'table', columns: ['Assignment status', 'Count'], rows },
      { type: 'text', text: 'Counts include the closing review when present. Open the original run for evidence.' },
    ],
  };
}

/** Never fall back to the copy displayed before the owner clicked. */
export async function readReport(client: ConsoleClient, run: SwarmRunView, signal: AbortSignal) {
  const answer = await client.get('GET /swarm/runs/{runId}/result', { runId: run.runId }, {}, signal);
  if (signal.aborted) return null;
  if (!answer.ok) return answer.kind === 'signed_out' ? 'signed_out' : null;
  return reportSpec(run, answer.data, Date.now());
}
