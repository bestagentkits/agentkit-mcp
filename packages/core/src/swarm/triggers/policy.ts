import type { GitHubDelivery, TriggerKind } from './github-delivery.js';

/** How old an event may be. GitHub signs no send time, so the time of the event inside the body counts. */
export const MAX_EVENT_AGE_MS = 60 * 60 * 1000;
/** How long a rule goes on without its owner being on the console. */
export const MAX_OWNER_ABSENCE_MS = 14 * 86_400_000;
/** How far GitHub's clock may run ahead of ours. */
const CLOCK_SKEW_MS = 5 * 60 * 1000;

/** The gateway reserves this client namespace for GitHub rules. It outlives the rule on a run. */
export const TRIGGER_CLIENT_PREFIX = 'github-trigger:';

export type TriggerState = 'active' | 'paused' | 'revoked';

/** What a person allowed for one repository. Nothing but the state ever changes. */
export interface TriggerRule {
  id: string;
  owner: string;
  repositoryId: number;
  repository: string;
  installationId: number;
  /** The GitHub account of the owner when the rule was made. It may always trigger. */
  githubUserId: number;
  triggers: TriggerKind[];
  /** Further GitHub logins that may trigger, lower case. Each also needs push access at that moment. */
  actors: string[];
  /** Assigning an issue to this login triggers; lower case. */
  assignee: string;
  perRunMicros: number;
  perDayMicros: number;
  perMonthMicros?: number | undefined;
  model: string;
  state: TriggerState;
  createdAt: number;
  expiresAt: number;
  /** The last time the owner was seen on the console. */
  ownerSeenAt: number;
  /** The person saved the rule while it said that runs push fixes for failing checks to their draft. */
  updatesDraft?: boolean;
}

/** The last run that was asked for this issue. */
export interface Intent {
  generation: number;
  /** Null while its start is not recorded. */
  runId: string | null;
  working: boolean;
  occurredAt: number;
  /** When the run ended, as the gateway learned it. */
  endedAt: number | null;
  /** Of another rule, or of a run whose content is gone: nothing to link to. */
  stale: boolean;
}

export type IgnoreReason = 'trigger_off' | 'other_assignee';
export type RefuseReason =
  | 'owner_not_allowed'
  | 'owner_sign_in_needed'
  | 'rate_limited'
  | 'rule_paused'
  | 'rule_expired'
  | 'installation_changed'
  | 'stale_event'
  | 'actor_not_allowed'
  | 'actor_no_access'
  | 'connection_changed'
  | 'day_limit'
  | 'month_limit';
export type Screened =
  | { kind: 'ignore'; reason: IgnoreReason }
  | { kind: 'refuse'; reason: RefuseReason }
  | { kind: 'pass' };
export type Decision =
  | Exclude<Screened, { kind: 'pass' }>
  | { kind: 'start'; generation: number }
  | { kind: 'link'; runId: string };

const refuse = (reason: RefuseReason) => ({ kind: 'refuse' as const, reason });

/**
 * What the delivery and the stored rule settle alone, before GitHub is asked anything. A stranger is
 * told only that, whatever state the rule is in.
 */
export function screenDelivery(
  delivery: GitHubDelivery,
  rule: TriggerRule,
  now: number,
  ownerSubject?: string,
): Screened {
  const named = delivery.sender.id === rule.githubUserId || rule.actors.includes(delivery.sender.login);
  if (!named) return refuse('actor_not_allowed');
  if (ownerSubject !== undefined && rule.owner !== ownerSubject) return refuse('owner_not_allowed');
  if (now - rule.ownerSeenAt > MAX_OWNER_ABSENCE_MS) return refuse('owner_sign_in_needed');
  if (rule.state !== 'active') return refuse('rule_paused');
  if (now >= rule.expiresAt) return refuse('rule_expired');
  if (delivery.installationId !== rule.installationId) return refuse('installation_changed');
  if (!rule.triggers.includes(delivery.kind)) return { kind: 'ignore', reason: 'trigger_off' };
  if (delivery.kind === 'assigned' && delivery.assignee !== rule.assignee) {
    return { kind: 'ignore', reason: 'other_assignee' };
  }
  const age = now - delivery.occurredAt;
  if (age > MAX_EVENT_AGE_MS || age < -CLOCK_SKEW_MS) return refuse('stale_event');
  return { kind: 'pass' };
}

interface Reservations {
  reservedTodayMicros: number;
  reservedThisMonthMicros: number;
}

/** Full caps count for the UTC period of the intent, even after the rule changes. */
export function triggerLimit(
  rule: Pick<TriggerRule, 'perRunMicros' | 'perDayMicros' | 'perMonthMicros'>,
  reserved: Reservations,
): 'day_limit' | 'month_limit' | null {
  if (reserved.reservedTodayMicros + rule.perRunMicros > rule.perDayMicros) return 'day_limit';
  if (rule.perMonthMicros !== undefined && reserved.reservedThisMonthMicros + rule.perRunMicros > rule.perMonthMicros)
    return 'month_limit';
  return null;
}

export interface TriggerFacts extends Reservations {
  delivery: GitHubDelivery;
  rule: TriggerRule;
  now: number;
  /** The one account this gateway is pinned to, when it is. */
  ownerSubject?: string | undefined;
  /** Whether GitHub says, now, that the sender may push through the rule's installation. */
  actorMayPush: boolean;
  /** The owner's GitHub account now; null when disconnected. */
  connectedUserId: number | null;
  latest: Intent | null;
}

/**
 * Start, link to the run that exists, ignore or refuse. One issue has one intent until an authorized
 * person writes the command after its run ended. Labels and assignments never ask a second time.
 */
export function decideTrigger(facts: TriggerFacts): Decision {
  const { delivery, rule, latest } = facts;
  const screened = screenDelivery(delivery, rule, facts.now, facts.ownerSubject);
  if (screened.kind !== 'pass') return screened;
  if (facts.connectedUserId !== rule.githubUserId) return refuse('connection_changed');
  if (!facts.actorMayPush) return refuse('actor_no_access');
  let generation = 1;
  if (latest?.stale) {
    generation = latest.generation + 1;
  } else if (latest) {
    // A start that was never recorded is tried again under its own key, which starts at most one run.
    if (latest.runId === null) return { kind: 'start', generation: latest.generation };
    // Written after the run ended: what was typed while it worked is not a second request.
    const asksAgain =
      delivery.kind === 'comment' && !latest.working && latest.endedAt !== null && delivery.occurredAt > latest.endedAt;
    if (!asksAgain) return { kind: 'link', runId: latest.runId };
    generation = latest.generation + 1;
  }
  const limit = triggerLimit(rule, facts);
  return limit ? refuse(limit) : { kind: 'start', generation };
}
