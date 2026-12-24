import { TERMINAL_RUN_STATES } from '@agentkit-mcp/swarm';
import { fail, type SwarmResult } from './failure.js';
import { SWARM_LIMITS } from './limits.js';

const DAY_MS = 24 * 60 * 60_000;

/** The limits of the operator, in micro-dollars. Null is no limit; an owner can never pass one. */
export interface OperatorLimits {
  /** What the runs one owner starts in a day may cost together. */
  perOwnerDayMicros: number | null;
  /** What the runs of all owners started in a day may cost together. */
  perDayMicros: number | null;
}
export const NO_OPERATOR_LIMITS: OperatorLimits = { perOwnerDayMicros: null, perDayMicros: null };

/** What the owner allows. The version changes with every change of a limit. */
export interface OwnerLimits {
  perRunMicros: number | null;
  perDayMicros: number | null;
  version: number;
}

/** What one owner may still spend on a day, as read at one moment. */
export interface Allowance {
  owner: OwnerLimits;
  operator: OperatorLimits;
  /** Null when a run of the day has no known highest cost: nothing of a limit is left then. */
  ownerUsedMicros: number | null;
  /** The same as the operator bears it: also what providers charged above the cap of a run. */
  ownerCostMicros: number | null;
  /** That for all owners, read only when the operator limits it. */
  allCostMicros: number | null;
}

/** The UTC day of a moment: a run counts, with all it costs, toward the day it started. */
export function dayOf(at: number): { from: number; to: number } {
  const from = Math.floor(at / DAY_MS) * DAY_MS;
  return { from, to: from + DAY_MS };
}

/** Settled, unclear and still held. NULL for a run without ledger entries. */
const ON_LEDGER = `(SELECT SUM(CASE kind WHEN 'hold' THEN amount_micros WHEN 'release' THEN -amount_micros ELSE 0 END)
  FROM swarm_ledger WHERE run_id = r.id)`;
const REPORTED = ['actualMicros', 'heldMicros', 'unknownMicros']
  .map((field) => `json_extract(r.snapshot, '$.spend.${field}')`)
  .join(' + ');
const NEVER_SENT = `r.phase = 'ended' AND r.submitted_at IS NULL`;
/** The runtime refused the run and never had it: `wasRefused` in service.ts is the same rule. */
const REFUSED = `r.phase = 'ended' AND r.snapshot IS NULL
  AND json_extract(r.reason, '$.retryable') = 0 AND json_extract(r.reason, '$.code') <> 'expired'`;
const CAPPED = `COALESCE(${ON_LEDGER}, CASE WHEN ${NEVER_SENT} THEN 0 ELSE r.cap_micros END)`;
/**
 * The most a run can have cost, where `capped` is that of a run with a cap. A run without one (cap
 * column 0) holds 0 while it works, so its ledger says nothing until the runtime reported its end:
 * before that, and when it was lost, the answer is NULL, never 0.
 */
const runMicros = (capped: string) => `CASE
  WHEN r.cap_micros > 0 THEN ${capped}
  WHEN ${NEVER_SENT} THEN 0
  WHEN ${REFUSED} THEN 0
  WHEN r.phase IN ('reconciling', 'ended')
    AND json_extract(r.snapshot, '$.state') IN (${TERMINAL_RUN_STATES.map((state) => `'${state}'`).join(', ')})
    THEN MAX(COALESCE(${ON_LEDGER}, 0), ${REPORTED})
END`;
/** What an owner is charged: never more than the cap. */
const CHARGED = runMicros(CAPPED);
/** What the operator bears: the cap, or what providers charged when that is more. */
const BORNE = runMicros(`MAX(${CAPPED}, COALESCE(${REPORTED}, 0))`);
/** What the runs `r` that match cost together; NULL as soon as one of them has no known highest cost. */
const sumSql = (micros: string, where: string) =>
  `(SELECT CASE WHEN COUNT(*) = COUNT(micros) THEN COALESCE(SUM(micros), 0) END
    FROM (SELECT ${micros} AS micros FROM swarm_runs r WHERE ${where}))`;

/** SQL expressions, usually numbered parameters. */
interface DaySql {
  owner: string;
  from: string;
  to: string;
  /** The id of a run to leave out: the one whose cap changes. */
  except: string;
}
const startedOn = ({ from, to, except }: DaySql) =>
  `r.created_at >= ${from} AND r.created_at < ${to} AND r.id <> ${except}`;
export const ownerSpentSql = (day: DaySql) => sumSql(CHARGED, `r.owner = ${day.owner} AND ${startedOn(day)}`);
export const ownerCostSql = (day: DaySql) => sumSql(BORNE, `r.owner = ${day.owner} AND ${startedOn(day)}`);
export const allCostSql = (day: DaySql) => sumSql(BORNE, startedOn(day));
/** Whether a sum leaves room for `cap` more. A sum that is not known fits no limit. */
export const fitsSql = (limit: string, sum: string, cap: string) => `(${limit} IS NULL OR ${sum} + ${cap} <= ${limit})`;
/** Whether a run with this cap fits both limits of the operator next to the other runs of the day. */
export const operatorRoomSql = (day: DaySql & { cap: string; perOwner: string; perDay: string }) =>
  `${fitsSql(day.perOwner, ownerCostSql(day), day.cap)} AND ${fitsSql(day.perDay, allCostSql(day), day.cap)}`;

/** The smallest limit that applies; null when none does. */
export function smallest(...limits: (number | null)[]): number | null {
  const set = limits.filter((limit) => limit !== null);
  return set.length === 0 ? null : Math.min(...set);
}
const left = (limit: number | null, used: number | null) =>
  limit === null ? null : used === null ? 0 : Math.max(0, limit - used);
export const usd = (micros: number) => `${(Math.floor(micros / 10_000) / 100).toFixed(2)} USD`;
/** An amount somebody has to provide: rounded up, so that naming it is always enough. */
export const usdNeeded = (micros: number) => `${(Math.ceil(micros / 10_000) / 100).toFixed(2)} USD`;

/** What is left of the day for this owner; null without a limit. The use of others is not part of it. */
export const leftToday = ({ owner, operator, ownerUsedMicros, ownerCostMicros }: Allowance): number | null =>
  smallest(left(owner.perDayMicros, ownerUsedMicros), left(operator.perOwnerDayMicros, ownerCostMicros));

interface Bound {
  code: 'gateway_limit';
  /** Null without this limit. */
  left: number | null;
  message: string;
}
const tooLittle = (bounds: Bound[], micros: number) =>
  bounds.find((bound) => bound.left !== null && bound.left < micros);

const perPerson = (limit: number | null) => `This gateway allows ${usd(limit ?? 0)} per person and day`;

function operatorBounds({ operator, ownerCostMicros, allCostMicros }: Allowance): Bound[] {
  const ownerLeft = left(operator.perOwnerDayMicros, ownerCostMicros);
  return [
    {
      code: 'gateway_limit',
      left: ownerLeft,
      message: `${perPerson(operator.perOwnerDayMicros)}, and ${usd(ownerLeft ?? 0)} of it is left`,
    },
    {
      code: 'gateway_limit',
      left: left(operator.perDayMicros, allCostMicros),
      // Without the amount, which would tell what others spent.
      message: 'This run does not fit what this gateway has left for all its users today',
    },
  ];
}

/** The highest cap one run can have next to the others of the day it started on, which `allowance` is. */
export const highestCap = ({ operator, ownerCostMicros }: Allowance): number =>
  smallest(left(operator.perOwnerDayMicros, ownerCostMicros), SWARM_LIMITS.largestLimitMicros) ?? 0;

/**
 * Refuses a higher cap that passes a limit of the operator. `allowance` is that of the day the run
 * started on, without the run itself, so what is left of it is the highest cap the run can have.
 */
export function raiseRefusal(
  { operator, ownerCostMicros, allCostMicros }: Allowance,
  { heldMicros, capMicros }: { heldMicros: number; capMicros: number },
) {
  const refuse = (why: string) =>
    fail(
      'gateway_limit',
      `This run counts toward the day it started. ${why}. Nothing changed`,
      'Choose a smaller amount, or end the run. Waiting for another day does not help, and only the operator of this gateway can change its limits.',
    );
  const highest = left(operator.perOwnerDayMicros, ownerCostMicros);
  if (highest !== null && highest < capMicros) {
    const reach = highest > heldMicros ? `can be at most ${usd(highest)}` : 'cannot be raised';
    return refuse(`${perPerson(operator.perOwnerDayMicros)}, so the limit of this run ${reach}`);
  }
  const forAll = left(operator.perDayMicros, allCostMicros);
  return forAll !== null && forAll < capMicros
    ? refuse('A limit this high does not fit what this gateway has left for all its users on that day')
    : null;
}

/** What a start does under the limits of this moment. */
export type StartPlan =
  /** It fits, with this cap; null when nothing limits it. */
  | { asks: false; capMicros: number | null }
  /** A person decides first, about this amount. */
  | { asks: true; capMicros: number; why: string };

const refusedBy = (bound: Bound, needed: number) =>
  fail(bound.code, `${bound.message}. This run needs ${usdNeeded(needed)}. Nothing was started or spent`);

/**
 * Whether a run may start now, and with which cap. The operator's limits are never up for a decision.
 * Within them, the owner is asked when the amount the caller named passes a limit of theirs, or when
 * so little of the day is left that a run would hardly get anywhere. `least` is what it takes to begin.
 */
export function planStart(allowance: Allowance, named: number | undefined, least: number): SwarmResult<StartPlan> {
  const { owner, ownerUsedMicros } = allowance;
  const bounds = operatorBounds(allowance);
  const needed = named ?? least;
  const bound = tooLittle(bounds, needed);
  if (bound) return refusedBy(bound, needed);
  const operatorLeft = bounds.map((each) => each.left);
  const dayLeft = left(owner.perDayMicros, ownerUsedMicros);
  const useful = Math.min(SWARM_LIMITS.defaultCapMicros, owner.perRunMicros ?? SWARM_LIMITS.defaultCapMicros);
  const why =
    named !== undefined && owner.perRunMicros !== null && named > owner.perRunMicros
      ? `Your limit for each run is ${usd(owner.perRunMicros)}, and this run asks for ${usd(named)}`
      : dayLeft !== null && dayLeft < Math.max(useful, named ?? 0)
        ? `Your limit for today is ${usd(owner.perDayMicros ?? 0)}, and ${usd(dayLeft)} of it is left`
        : null;
  return {
    ok: true,
    value:
      why === null
        ? { asks: false, capMicros: named ?? smallest(owner.perRunMicros, dayLeft, ...operatorLeft) }
        : { asks: true, capMicros: named ?? smallest(useful, ...operatorLeft) ?? useful, why },
  };
}

/** The cap of a run a person approved: that amount, or less when none was named and the operator leaves less. */
export function approvedCap(
  allowance: Allowance,
  named: number | undefined,
  approved: number,
  least: number,
): SwarmResult<number> {
  const bounds = operatorBounds(allowance);
  const needed = named ?? Math.min(approved, least);
  const bound = tooLittle(bounds, needed);
  if (bound) return refusedBy(bound, needed);
  return { ok: true, value: named ?? smallest(approved, ...bounds.map((each) => each.left)) ?? approved };
}
