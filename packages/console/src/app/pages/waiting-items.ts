import type {
  ApprovalView,
  ConnectionView,
  SavedSkillView,
  SwarmApprovalView,
  SwarmRunView,
  UploadedSkillView,
} from '@agentkit-mcp/core/console-api';
import type { IconName } from '../icons.js';
import { href, segment } from '../router.js';
import { type AgentsState, needsSignIn } from '../shell/data.js';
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
import { savedBy } from './memory.js';

/** One thing that waits for the person, as Home and Needs you both list it. */
export interface WaitingItem {
  key: string;
  kind: 'budget' | 'answer' | 'sign_in' | 'start' | 'call' | 'skill';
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
  // No count is said before every source answered: it could still grow, and zero could be wrong.
  if (loading) return 'Checking what needs you';
  if (!waiting) return failed ? 'Not everything could be checked' : 'Home';
  const { count, more } = waiting;
  if (count === 0) return failed || more ? 'Not everything could be checked' : 'Nothing needs you';
  if (more) return `More than ${count} things need you`;
  if (count === 1) return 'One thing needs you';
  return `${WORDS[count - 1] ?? count} things need you`;
}

/** The line under the Home heading. It says agents go on only when nothing is unread or stopping them. */
export function homeLead({
  items,
  savedOnly = false,
  reads,
  settled,
  agents,
}: {
  items: number;
  /** Every one of them is a saved skill: agents go on meanwhile. */
  savedOnly?: boolean;
  /** Whether this session can read anything that waits. */
  reads: boolean;
  /** Every source answered, and none holds anything. */
  settled: boolean;
  agents: AgentsState;
}): string {
  // The banner above already says that everything is stopped.
  if (agents === 'stopped') {
    if (items > 0) return 'Stop all is in effect: they go on only after you let your agents work again.';
    return settled ? 'No decision is waiting.' : '';
  }
  if (items > 0 && savedOnly) return 'Your agents use what they saved once you approve it.';
  if (items > 0) return 'Your agents wait for your answer before they go on.';
  if (!reads) return 'This session cannot see what waits for a person.';
  if (!settled) return '';
  return agents === 'working'
    ? 'No decision is waiting. Your agents can go on by themselves.'
    : 'No decision is waiting.';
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

/** Servers whose sign-in lapsed, as the gateway's own run summary counts them. */
export function signInItems(connections: readonly ConnectionView[]): WaitingItem[] {
  return needsSignIn(connections).map((connection) => ({
    key: `sign_in ${connection.id}`,
    kind: 'sign_in',
    id: connection.id,
    icon: 'server',
    title: `${connection.name} needs you to sign in again`,
    sub: 'Its tools cannot be called until you do.',
    href: href(`/connections/${segment(connection.id)}`),
    action: 'Sign in',
    at: new Date(connection.lastRefreshedAt ?? connection.createdAt).getTime(),
    decide: false,
  }));
}

/** Skills an agent saved that wait for the owner, who reads and approves them on the Memory page. */
export function skillItems(skills: readonly SavedSkillView[]): WaitingItem[] {
  return skills.flatMap(({ name, waiting }) =>
    waiting
      ? [
          {
            key: `skill ${name}`,
            kind: 'skill' as const,
            id: name,
            icon: 'library' as const,
            title: `The skill ${name} waits for your approval`,
            sub: `Saved by ${savedBy(waiting.savedBy)}. Your agents do not use this version until you approve it.`,
            href: href('/memory'),
            action: 'Review',
            at: waiting.savedAt,
            decide: false,
          },
        ]
      : [],
  );
}

/** Skills an agent wrote into the library that wait for the owner, who reads them and turns them on. */
export function writtenSkillItems(skills: readonly UploadedSkillView[]): WaitingItem[] {
  return skills
    .filter((skill) => skill.waiting)
    .map((skill) => ({
      key: `written skill ${skill.name}`,
      kind: 'skill' as const,
      id: skill.name,
      icon: 'library' as const,
      title: `The skill ${skill.name} waits for you to turn it on`,
      sub: `Written by ${skill.author}. Your agents do not use it until you turn it on.`,
      href: href('/skills/library', { view: 'uploaded', skill: skill.name }),
      action: 'Review',
      at: skill.updatedAt,
      decide: false,
    }));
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

/** The workflow a held change saves (ADR 0088), or null for a tool call. */
export function savedWorkflow({ connectionId }: { connectionId: string }): string | null {
  return connectionId.startsWith('workflow:') ? connectionId.slice('workflow:'.length) : null;
}

export function callItems(
  approvals: readonly ApprovalView[],
  connections: readonly ConnectionView[],
  now: number,
): WaitingItem[] {
  const names = new Map(connections.map(({ id, name }) => [id, name] as const));
  return approvals.map((approval) => {
    const workflow = savedWorkflow(approval);
    const where = workflow === null ? `On ${names.get(approval.connectionId) ?? approval.connectionId}` : 'Workflow';
    return {
      key: `call ${approval.id}`,
      kind: 'call',
      id: approval.id,
      icon: 'approvals',
      title:
        workflow === null
          ? `${approval.requesterClientId} wants to run ${approval.toolName}`
          : `${approval.requesterClientId} wants to save the workflow ${workflow}`,
      sub: `${where} · ${endsIn(new Date(approval.expiresAt).getTime(), now)}`,
      href: href('/approvals', { approval: approval.id }),
      action: 'Review',
      at: new Date(approval.createdAt).getTime(),
      decide: approval.status === 'pending' && new Date(approval.expiresAt).getTime() > now,
    };
  });
}

/** Calls that were already decided or ran out, named by what they asked for. */
const APPROVAL_LABELS: Readonly<Record<string, string>> = {
  pending: 'Waiting',
  approved: 'Approved',
  denied: 'Declined',
  consumed: 'Approved and run',
  expired: 'Expired',
};

/** A saved workflow's approval is used only when the change was stored. */
const WORKFLOW_LABELS: Readonly<Record<string, string>> = {
  approved: 'Approved, not saved',
  consumed: 'Approved and saved',
};

/** Where an approval stands, in words; an approved workflow change is saved, not run. */
export const approvalLabel = (status: string, workflow = false): string =>
  (workflow ? WORKFLOW_LABELS[status] : undefined) ?? APPROVAL_LABELS[status] ?? status;

export function historyItems(
  approvals: readonly ApprovalView[],
  connections: readonly ConnectionView[],
  now: number,
): WaitingItem[] {
  const names = new Map(connections.map(({ id, name }) => [id, name] as const));
  return callItems(approvals, connections, now).map((item, index) => {
    const approval = approvals[index] as ApprovalView;
    const workflow = savedWorkflow(approval);
    return {
      ...item,
      title:
        workflow === null
          ? `${approval.requesterClientId} asked to run ${approval.toolName}`
          : `${approval.requesterClientId} asked to save the workflow ${workflow}`,
      sub:
        workflow === null
          ? `${approvalLabel(approval.status)} · on ${names.get(approval.connectionId) ?? approval.connectionId}`
          : approvalLabel(approval.status, true),
      decide: false,
    };
  });
}

const SETTLED: Record<string, string> = {
  approved: 'Approved',
  denied: 'Declined',
  consumed: 'Approved and run',
  expired: 'Expired unanswered',
};

/** Calls decided, or run out, since the person's local midnight. */
export function settledToday(
  approvals: readonly ApprovalView[],
  connections: readonly ConnectionView[],
  now: number,
): WaitingItem[] {
  const today = new Date(now).toDateString();
  const names = new Map(connections.map(({ id, name }) => [id, name] as const));
  const settled = approvals.flatMap((approval) => {
    const at = new Date(approval.decidedAt ?? approval.expiresAt).getTime();
    return approval.status !== 'pending' && at <= now && new Date(at).toDateString() === today
      ? [{ approval, at }]
      : [];
  });
  return historyItems(
    settled.map(({ approval }) => approval),
    connections,
    now,
  ).map((item, index) => {
    const { approval, at } = settled[index] as (typeof settled)[number];
    return {
      ...item,
      icon: 'check-circle',
      sub:
        savedWorkflow(approval) === null
          ? `${SETTLED[approval.status] ?? approval.status} · on ${names.get(approval.connectionId) ?? approval.connectionId}`
          : approval.status === 'consumed' || approval.status === 'approved'
            ? approvalLabel(approval.status, true)
            : (SETTLED[approval.status] ?? approval.status),
      at,
    };
  });
}
