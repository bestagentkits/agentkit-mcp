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
  /** The same for all owners, read only when the operator limits it. */
  allUsedMicros: number | null;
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
/**
 * The most a run can have cost. A run without a cap (cap column 0) holds 0 while it works, so its
 * ledger says nothing until the runtime reported its end: before that, and when it was lost, the
 * answer is NULL, never 0.
 */
const RUN_MICROS = `CASE
  WHEN r.cap_micros > 0 THEN COALESCE(${ON_LEDGER}, CASE WHEN ${NEVER_SENT} THEN 0 ELSE r.cap_micros END)
  WHEN ${NEVER_SENT} THEN 0
  WHEN r.phase IN ('reconciling', 'ended')
    AND json_extract(r.snapshot, '$.state') IN (${TERMINAL_RUN_STATES.map((state) => `'${state}'`).join(', ')})
    THEN MAX(COALESCE(${ON_LEDGER}, 0), ${REPORTED})
END`;
/** What the runs `r` that match cost together; NULL as soon as one of them has no known highest cost. */
const spentSql = (where: string) =>
  `(SELECT CASE WHEN COUNT(*) = COUNT(micros) THEN COALESCE(SUM(micros), 0) END
    FROM (SELECT ${RUN_MICROS} AS micros FROM swarm_runs r WHERE ${where}))`;

/** SQL expressions, usually numbered parameters. */
interface DaySql {
  owner: string;
  from: string;
  to: string;
}
const startedOn = ({ from, to }: DaySql) => `r.created_at >= ${from} AND r.created_at < ${to}`;
export const ownerSpentSql = (day: DaySql) => spentSql(`r.owner = ${day.owner} AND ${startedOn(day)}`);
export const allSpentSql = (day: DaySql) => spentSql(startedOn(day));
/** Whether `add` more fits both limits of a day. A sum that is not known fits no limit. */
export const dayRoomSql = (day: DaySql & { add: string; ownerLimit: string; allLimit: string }) =>
  `(${day.ownerLimit} IS NULL OR ${ownerSpentSql(day)} + ${day.add} <= ${day.ownerLimit})
   AND (${day.allLimit} IS NULL OR ${allSpentSql(day)} + ${day.add} <= ${day.allLimit})`;

/** The smallest limit that applies; null when none does. */
export function smallest(...limits: (number | null)[]): number | null {
  const set = limits.filter((limit) => limit !== null);
  return set.length === 0 ? null : Math.min(...set);
}
const left = (limit: number | null, used: number | null) =>
  limit === null ? null : used === null ? 0 : Math.max(0, limit - used);
export const usd = (micros: number) => `${(Math.floor(micros / 10_000) / 100).toFixed(2)} USD`;

/** What is left of the day for this owner; null without a limit. The use of others is not part of it. */
export const leftToday = ({ owner, operator, ownerUsedMicros }: Allowance): number | null =>
  left(smallest(owner.perDayMicros, operator.perOwnerDayMicros), ownerUsedMicros);

interface Bound {
  code: 'gateway_limit' | 'spend_limit';
  /** Null without this limit. */
  left: number | null;
  message: string;
}
const tooLittle = (bounds: Bound[], micros: number) =>
  bounds.find((bound) => bound.left !== null && bound.left < micros);

function operatorBounds({ operator, ownerUsedMicros, allUsedMicros }: Allowance): Bound[] {
  const ownerLeft = left(operator.perOwnerDayMicros, ownerUsedMicros);
  const allLeft = left(operator.perDayMicros, allUsedMicros);
  return [
    {
      code: 'gateway_limit',
      left: ownerLeft,
      message: `This gateway allows ${usd(operator.perOwnerDayMicros ?? 0)} per person and day, and ${usd(ownerLeft ?? 0)} of it is left`,
    },
    {
      code: 'gateway_limit',
      left: allLeft,
      message: `Swarm has nearly reached the limit of this gateway for all its users today: ${usd(allLeft ?? 0)} is left`,
    },
  ];
}

/** Refuses `micros` more than what a run already holds, when that passes a limit of the operator. */
export function operatorRefusal(allowance: Allowance, micros: number) {
  const bound = tooLittle(operatorBounds(allowance), micros);
  return bound ? fail(bound.code, `${bound.message}. Nothing changed`) : null;
}

/**
 * The cap of a run that starts now. A cap the caller named is taken as it is or refused. Otherwise
 * it is `offered` or, when less is left, what is left, as long as a run can do something with it.
 */
export function capWithin(allowance: Allowance, named: number | undefined, offered: number): SwarmResult<number> {
  const { owner, ownerUsedMicros } = allowance;
  const dayLeft = left(owner.perDayMicros, ownerUsedMicros);
  const bounds: Bound[] = [
    ...operatorBounds(allowance),
    {
      code: 'spend_limit',
      left: owner.perRunMicros,
      message: `The limit for each run is ${usd(owner.perRunMicros ?? 0)}`,
    },
    {
      code: 'spend_limit',
      left: dayLeft,
      message: `The limit for today is ${usd(owner.perDayMicros ?? 0)}, and ${usd(dayLeft ?? 0)} of it is left`,
    },
  ];
  const needed = named ?? Math.min(offered, SWARM_LIMITS.smallestLimitMicros);
  const bound = tooLittle(bounds, needed);
  if (bound) return fail(bound.code, `${bound.message}. This run needs ${usd(needed)}. Nothing was started or spent`);
  return { ok: true, value: named ?? smallest(offered, ...bounds.map((each) => each.left)) ?? offered };
}
