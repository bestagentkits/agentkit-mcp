import type { ApprovalView, ConnectionView, SwarmApprovalView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { IconName } from '../icons.js';
import { href, segment } from '../router.js';
import {
  budgetMoney,
  groupRuns,
  limitAmount,
  limitLabel,
  neededFrom,
  runTitle,
  splitRequests,
  titleOf,
} from '../swarm.js';

/** One thing that waits for the person, as Home and Needs you both list it. */
export interface WaitingItem {
  key: string;
  kind: 'budget' | 'answer' | 'start' | 'call';
  /** The id the Needs you page selects it by; runs open their own page instead. */
  id: string;
  icon: IconName;
  title: string;
  sub: string;
  href: string;
  action: string;
  at: number;
  /** A held call that can still be decided on the approval page. */
  decide: boolean;
}

const WORDS = ['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

/** The Home heading. `failed` means at least one of the reads behind the count did not answer. */
export function homeHeadline(
  waiting: { count: number; more: boolean } | null,
  { loading, failed }: { loading: boolean; failed: boolean },
): string {
  if (!waiting) return loading ? 'Checking what needs you' : 'Home';
  const { count, more } = waiting;
  if (count === 0) return failed || more ? 'Not everything could be checked' : 'Nothing needs you';
  if (more) return `More than ${count} things need you`;
  if (count === 1) return 'One thing needs you';
  return `${WORDS[count - 1] ?? count} things need you`;
}

/** `ends in 42 minutes`, or that the time is over. */
export function endsIn(expiresAt: number, now: number): string {
  return expiresAt > now ? `ends in ${limitLabel(expiresAt - now)}` : 'has ended';
}

export function runItems(runs: readonly SwarmRunView[], now: number): WaitingItem[] {
  return groupRuns(runs).needsYou.map((run) => {
    const budget = neededFrom(run) === 'budget';
    const { capMicros, remainingMicros } = run.spend;
    const used =
      capMicros === null || remainingMicros === null
        ? 'It cannot go on without a higher limit.'
        : `It used ${budgetMoney(capMicros - remainingMicros)} of ${budgetMoney(capMicros)}.`;
    return {
      key: `run ${run.runId}`,
      kind: budget ? 'budget' : 'answer',
      id: run.runId,
      icon: budget ? 'subscriptions' : 'swarm',
      title: `${runTitle(run, now)} ${budget ? 'needs more budget' : 'needs your answer'}`,
      sub: budget ? used : 'An agent asked a question and waits.',
      href: href(`/swarm/${segment(run.runId)}`),
      action: budget ? 'Raise limit' : 'Answer',
      at: run.updatedAt,
      decide: false,
    };
  });
}

export function startItems(requests: readonly SwarmApprovalView[], now: number): WaitingItem[] {
  return splitRequests(requests).waiting.map((request) => ({
    key: `start ${request.approvalId}`,
    kind: 'start',
    id: request.approvalId,
    icon: 'swarm',
    title: `${request.clientId} asks to start a run`,
    sub: `${titleOf(request.terms.goal)} · Limit ${limitAmount(request.terms.capMicros)} · ${endsIn(request.expiresAt, now)}`,
    href: href('/approvals', { request: request.approvalId }),
    action: 'Review',
    at: request.createdAt,
    decide: false,
  }));
}

export function callItems(
  approvals: readonly ApprovalView[],
  connections: readonly ConnectionView[],
  now: number,
): WaitingItem[] {
  const names = new Map(connections.map(({ id, name }) => [id, name] as const));
  return approvals.map((approval) => ({
    key: `call ${approval.id}`,
    kind: 'call',
    id: approval.id,
    icon: 'approvals',
    title: `${approval.requesterClientId} wants to run ${approval.toolName}`,
    sub: `On ${names.get(approval.connectionId) ?? approval.connectionId} · ${endsIn(new Date(approval.expiresAt).getTime(), now)}`,
    href: href('/approvals', { approval: approval.id }),
    action: 'Review',
    at: new Date(approval.createdAt).getTime(),
    decide: approval.status === 'pending' && new Date(approval.expiresAt).getTime() > now,
  }));
}

/** Calls that were already decided or ran out, named by what they asked for. */
export function historyItems(
  approvals: readonly ApprovalView[],
  connections: readonly ConnectionView[],
  now: number,
): WaitingItem[] {
  const names = new Map(connections.map(({ id, name }) => [id, name] as const));
  return callItems(approvals, connections, now).map((item, index) => {
    const approval = approvals[index] as ApprovalView;
    return {
      ...item,
      title: `${approval.requesterClientId} asked to run ${approval.toolName}`,
      sub: `${approval.status} · on ${names.get(approval.connectionId) ?? approval.connectionId}`,
      decide: false,
    };
  });
}
