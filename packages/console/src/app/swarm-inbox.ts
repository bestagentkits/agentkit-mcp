import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { SessionView } from './api.js';
import { budgetMoney, groupRuns, isContentGone, neededFrom, simulatedCharge } from './swarm.js';

// The owner-scoped run list is the durable record, even on a new device. A tab remembers only
// which final revisions it actually displayed. No goals, outputs or browser storage.
const seen = new WeakMap<SessionView, Map<string, string>>();
const revision = (run: SwarmRunView) =>
  [
    run.state,
    run.lastSeq,
    run.content.state,
    run.spend.actualMicros,
    run.spend.chargedMicros,
    run.spend.capMicros,
    run.spend.remainingMicros,
    run.spend.heldMicros,
    run.spend.unknownMicros,
  ].join('/');

export function viewedResult(session: SessionView, run: SwarmRunView, result: SwarmResultView, now: number) {
  if (
    !run.finished ||
    run.stale ||
    result.runId !== run.runId ||
    result.state !== run.state ||
    isContentGone(run, now) ||
    isContentGone(result, now) ||
    result.content.state === 'collecting'
  )
    return;
  const visits = seen.get(session) ?? new Map<string, string>();
  // A finished run stops polling before the final cost settles. Record the amount the owner saw.
  visits.set(run.runId, revision({ ...run, spend: result.spend, content: result.content }));
  seen.set(session, visits);
}

export interface InboxItem {
  run: SwarmRunView;
  hint: string;
}

export function runInbox(session: SessionView, runs: SwarmRunView[], now: number) {
  const blocked: InboxItem[] = [];
  const finished: InboxItem[] = [];
  const active: InboxItem[] = [];
  const history: InboxItem[] = [];
  const current = runs.filter((run) => {
    if (!isContentGone(run, now) && !run.stale && (run.finished || !run.cancelRequested)) return true;
    (run.finished ? history : active).push({ run, hint: '' });
    return false;
  });
  const groups = groupRuns(current);
  const needsYou = groups.needsYou.map((run) => ({
    run,
    hint: neededFrom(run) === 'answer' ? 'Review the request' : 'Review the spending limit',
  }));
  for (const run of [...groups.active, ...groups.finished]) {
    if (run.finished && seen.get(session)?.get(run.runId) === revision(run)) {
      history.push({ run, hint: 'Viewed in this tab' });
      continue;
    }
    const failed = run.assignments.filter(({ state }) => state === 'failed').length;
    const waiting = run.assignments.filter(({ state }) => state === 'blocked').length;
    if (failed || waiting || ['failed', 'partial', 'expired'].includes(run.state)) {
      const detail = [failed && `${failed} failed`, waiting && `${waiting} blocked`].filter(Boolean).join(' · ');
      blocked.push({ run, hint: detail || 'Review what stopped the work' });
    } else if (run.finished) {
      finished.push({
        run,
        hint: run.content.state === 'collecting' ? 'Files are being collected' : 'Review the outcome',
      });
    } else {
      active.push({ run, hint: '' });
    }
  }
  return { needsYou, blocked, active, finished, history };
}

/** What the run is charged against its limit, short enough for one row. All prices are test prices. */
export function inboxBudget(spend: SwarmRunView['spend']) {
  const limit = spend.capMicros === null ? ', no limit' : ` of ${budgetMoney(spend.capMicros)}`;
  const unknown = spend.unknownMicros > 0 ? ` · up to ${budgetMoney(spend.unknownMicros)} unsettled` : '';
  return `${budgetMoney(simulatedCharge(spend))}${limit}${unknown}`;
}
