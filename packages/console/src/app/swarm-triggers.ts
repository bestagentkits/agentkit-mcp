import type { SwarmTriggerQuote, SwarmTriggerView } from '@agentkit-mcp/core/console-api';
import type { Tone } from './format.js';

/** How the console words the rules for work from GitHub: pure display logic, no DOM access. */

type Trigger = SwarmTriggerView['triggers'][number];
export type TriggerOutcome = SwarmTriggerView['lastOutcomes'][number];

/** The events a rule can start on, in the words of the person, with the login they watch. */
export const triggerChoices = (assignee: string): readonly { kind: Trigger; label: string }[] => [
  { kind: 'labeled', label: 'Someone adds the label “ai-handle” to an issue' },
  { kind: 'comment', label: 'Someone writes “/agentkit run” as the first line of a new comment' },
  { kind: 'assigned', label: `Someone assigns an issue to @${assignee}` },
];

/** How long a rule goes on without its owner opening the console (the gateway enforces it). */
export const SIGN_IN_DAYS = 14;
export const END_CHOICES = [7, 30, 90] as const;
export const DEFAULT_DAYS = 30;

/** Limits offered before the person types: the usual ones, never above what they allow themselves. */
export function presetLimits(limits: { perRunMicros: number | null; perDayMicros: number | null }) {
  const perRun = Math.min(
    2_000_000,
    limits.perRunMicros ?? Number.MAX_SAFE_INTEGER,
    limits.perDayMicros ?? Number.MAX_SAFE_INTEGER,
  );
  const perDay = Math.max(perRun, Math.min(3 * perRun, limits.perDayMicros ?? Number.MAX_SAFE_INTEGER));
  return { perRun, perDay };
}

/** `owner/name` from what a person typed or pasted, or null. */
export function parseRepository(text: string): string | null {
  const name = text
    .trim()
    .replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, '')
    .replace(/(?:\.git)?\/*$/, '');
  return /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(name) ? name : null;
}

/** GitHub names separated by commas or spaces, or null when one of them cannot be a name. */
export function parseLogins(text: string): string[] | null {
  const names = text
    .split(/[\s,]+/)
    .map((name) => name.replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  const good = names.every((name) => /^[a-z0-9][a-z0-9-]{0,38}$/.test(name));
  return good && names.length <= 20 ? [...new Set(names)] : null;
}

export function ruleStatus(
  rule: Pick<SwarmTriggerView, 'state' | 'expiresAt'>,
  now: number,
): { label: string; tone: Tone } {
  if (rule.state === 'revoked') return { label: 'Ended', tone: 'unknown' };
  if (now >= rule.expiresAt) return { label: 'Ran out', tone: 'unknown' };
  return rule.state === 'paused' ? { label: 'Paused', tone: 'warn' } : { label: 'On', tone: 'ok' };
}

/** Why nothing started, as the person can act on it. */
const REASONS: Record<string, string> = {
  day_limit: 'this rule’s limit for the day is used up',
  month_limit: 'this rule’s limit for the month is used up',
  rate_limited: 'too many events arrived at once',
  rule_paused: 'the rule was paused',
  rule_revoked: 'the rule was ended',
  rule_expired: 'the rule had run out',
  owner_sign_in_needed: `you had not opened this console for ${SIGN_IN_DAYS} days`,
  owner_not_allowed: 'this gateway serves another account now',
  installation_changed: 'the GitHub App was installed anew; make a new rule',
  stale_event: 'the event arrived more than an hour late',
  actor_no_access: 'that person may not push to the repository',
  connection_changed: 'your GitHub connection changed; make a new rule',
  github_unavailable: 'GitHub did not answer',
  app_suspended: 'the GitHub App is suspended',
  app_permission_missing: 'the GitHub App lacks a permission',
  github_not_configured: 'the gateway’s GitHub App is not set up',
  runtime_unavailable: 'the model provider was unavailable',
  run_limit: 'another run was still working',
  approval_required: 'it would have needed your approval',
  limit_reached: 'a spending limit did not allow it',
  your_run_limit: 'it passed your limit for each run',
  your_day_limit: 'your limit for the day did not leave enough',
  your_month_limit: 'your limit for this month did not leave enough',
  your_app_run_limit: 'it passed your limit for each run of this rule’s app',
  your_app_day_limit: 'your limit for this rule’s app today did not leave enough',
  your_app_month_limit: 'your limit for this rule’s app this month did not leave enough',
  gateway_limit: 'the gateway’s limit for the day is used up',
  emergency_stopped: 'you had stopped Swarm',
  app_stopped: 'you had stopped this rule’s runs',
  trigger_off: 'this kind of event is not part of the rule',
  other_assignee: 'the issue was assigned to somebody else',
};

const KINDS: Record<string, string> = { labeled: 'label added', comment: 'comment', assigned: 'assigned' };

export function outcomeLine({ issue, kind, result, reason }: TriggerOutcome): string {
  const what = `Issue #${issue}, ${KINDS[kind] ?? 'event'}:`;
  if (result === 'started') return `${what} work started.`;
  if (result === 'linked') return `${what} already asked for, so nothing new started.`;
  const why = (reason && REASONS[reason]) || 'it could not start';
  return `${what} nothing started, because ${why}.`;
}

/** What the dry run found, in one sentence each. `canActivate` is false where the gateway would refuse. */
export function decisionLine({ decision }: Pick<SwarmTriggerQuote, 'decision'>): {
  text: string;
  canActivate: boolean;
} {
  const { blockedBy } = decision;
  if (!blockedBy) return { text: 'A run like this can start right away, without asking you.', canActivate: true };
  if (blockedBy === 'run_limit') {
    return {
      text: 'Another run is working now. You can turn the rule on; events that arrive meanwhile start nothing.',
      canActivate: true,
    };
  }
  if (blockedBy === 'day_limit' || blockedBy === 'month_limit') {
    const period = blockedBy === 'day_limit' ? 'day' : 'month';
    return {
      text: `You can turn this rule on. Earlier runs on this repository leave too little for another run this UTC ${period}.`,
      canActivate: true,
    };
  }
  const why =
    blockedBy === 'approval_required'
      ? `a run with this limit would need your approval. ${decision.why ?? 'It passes a limit of yours'}. Lower the rule’s limit for each run, or raise yours`
      : (REASONS[blockedBy] ?? 'a run could not start now');
  return { text: `It cannot be turned on yet: ${why}.`, canActivate: false };
}

export const COMMENT_NOTES: Record<SwarmTriggerQuote['comments'], string> = {
  on: 'A short status comment appears on the issue and is updated when the work ends. It never holds code, logs or costs.',
  permission_missing:
    'No status comment will appear on issues: the GitHub App has no “Issues: Read and write” permission. Work still starts. Whoever manages the App can grant it.',
  unavailable: 'No status comment will appear on issues with this gateway setup. Work still starts.',
};
