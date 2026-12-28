import { z } from 'zod/v4';
import { cancellation, directCost, type Observation, observations, outcomes, reportSource } from './cohort-outcomes.js';

/** Local, read-only analysis of a reconciled snapshot. No prompt, repository, account or payment details. */
const DAY = 86_400_000;
const key = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const amount = z.number().int().nonnegative();
const instant = z.number().int().nonnegative().max(8_640_000_000_000_000);
const purchase = z
  .strictObject({
    id: key,
    settledAt: instant,
    funding: z.enum(['customer', 'promo']),
    settledMicros: amount.positive(),
    reversedMicros: amount,
  })
  .refine((p) => p.reversedMicros <= p.settledMicros);
const task = z
  .strictObject({
    id: key,
    session: key,
    startedAt: instant,
    endedAt: instant.nullable(),
    state: z.enum(['working', 'completed', 'cancelled', 'failed']),
    useful: z.boolean(),
    // Only customer-funded usage confirmed by settlement counts. Never infer it from a hold or a tariff.
    paid: z.boolean(),
    cancellationReason: cancellation.optional(),
    observations: observations.optional(),
  })
  .refine((t) => (t.endedAt === null ? t.state === 'working' : t.state !== 'working' && t.endedAt >= t.startedAt))
  .refine((t) => !t.useful || t.state === 'completed')
  .refine((t) => !t.cancellationReason || t.state === 'cancelled')
  .refine((t) => {
    const measures = t.observations;
    if (!measures) return true;
    if (t.state === 'working' || (measures.pullRequest === 'accepted' && !t.useful)) return false;
    if (measures.earnedMicros !== null && measures.earnedMicros > 0 !== t.paid) return false;
    const cost = directCost(measures);
    return cost === null || measures.platformPaidMicros === null || measures.platformPaidMicros <= cost;
  });
const snapshot = z
  .strictObject({
    source: reportSource,
    start: instant,
    asOf: instant,
    days: z.number().int().positive().max(366).default(30),
    people: z.array(
      z.strictObject({
        id: key,
        kind: z.enum(['customer', 'staff', 'bot']),
        channel: z.enum(['direct', 'referral', 'partner', 'other', 'unknown']).default('unknown'),
        tasks: z.array(task),
        purchases: z.array(purchase),
      }),
    ),
  })
  .refine((s) => s.start < s.asOf);

function ratio(numerator: number, denominator: number) {
  return { numerator, denominator, fraction: denominator ? numerator / denominator : null };
}

function sum(total: number, value: number) {
  const next = total + value;
  if (!Number.isSafeInteger(next)) throw new Error('Amount exceeds safe precision');
  return next;
}

/** Reject repeated rows, including conflicting snapshots. The caller supplies one final row per item. */
function once(seen: Set<string>, id: string) {
  if (seen.has(id)) throw new Error('Duplicate row in cohort input');
  seen.add(id);
}

export function cohortReport(input: unknown) {
  const { source, start, asOf, days, people } = snapshot.parse(input);
  const windowEnd = start + days * DAY;
  const end = Math.min(asOf, windowEnd);
  const inside = (at: number) => at >= start && at < end;
  const accounts = new Set<string>();
  const purchases = new Set<string>();
  const tasks = new Set<string>();
  const measured: (Observation | undefined)[] = [];
  const cancellations = { owner: 0, budget: 0, permission: 0, timeout: 0, other: 0, unknown: 0 };
  const timeToFirst: number[] = [];
  const activationsByChannel = { direct: 0, referral: 0, partner: 0, other: 0, unknown: 0 };
  let activated = 0;
  let payers = 0;
  let converted = 0;
  let returning = 0;
  let fundedAgain = 0;
  let deposits = 0;
  let reversed = 0;
  let paidTasks = 0;
  let completed = 0;
  const retention = [7, 30].map((day) => ({ day, eligible: 0, returned: 0 }));
  for (const person of people) {
    once(accounts, person.id);
    const eligible = person.kind === 'customer';
    let firstStart = Number.POSITIVE_INFINITY;
    let first = Number.POSITIVE_INFINITY;
    let purchasesKept = 0;
    const sessions = new Set<string>();
    for (const p of person.purchases) {
      once(purchases, p.id);
      if (p.settledAt >= asOf) throw new Error('Purchase outside the snapshot');
      if (!eligible || !inside(p.settledAt) || p.funding !== 'customer') continue;
      const net = p.settledMicros - p.reversedMicros;
      reversed = sum(reversed, p.reversedMicros);
      deposits = sum(deposits, net);
      if (net > 0) purchasesKept++;
    }
    for (const t of person.tasks) {
      once(tasks, t.id);
      if (t.startedAt >= asOf || (t.endedAt !== null && t.endedAt >= asOf))
        throw new Error('Task outside the snapshot');
      if (t.observations && t.observations.source !== source) throw new Error('Mixed observation sources');
      if (!eligible) continue;
      firstStart = Math.min(firstStart, t.startedAt);
      if (t.useful && t.endedAt !== null) first = Math.min(first, t.endedAt);
      if (!inside(t.startedAt)) continue;
      const ended = t.endedAt !== null && t.endedAt < end;
      measured.push(ended ? t.observations : undefined);
      if (ended && t.state === 'cancelled') cancellations[t.cancellationReason ?? 'unknown']++;
      if (!t.paid) continue;
      sessions.add(t.session);
      paidTasks++;
      if (t.state === 'completed' && t.endedAt !== null && t.endedAt < end) completed++;
    }
    const paying = purchasesKept > 0;
    if (paying) {
      payers++;
      if (purchasesKept >= 2) fundedAgain++;
      if (sessions.size >= 2) returning++;
    }
    if (!inside(first)) continue;
    activated++;
    timeToFirst.push(first - firstStart);
    activationsByChannel[person.channel]++;
    if (paying) converted++;
    // Follow-up can extend past the acquisition window. Incomplete observation days are censored.
    for (const cohort of retention) {
      const from = first + cohort.day * DAY;
      if (from + DAY > asOf) continue;
      cohort.eligible++;
      if (person.tasks.some((t) => t.startedAt >= from && t.startedAt < from + DAY)) cohort.returned++;
    }
  }
  timeToFirst.sort((a, b) => a - b);
  const quantile = (p: number) => timeToFirst[Math.ceil(p * timeToFirst.length) - 1] ?? null;
  return {
    source,
    start,
    end,
    asOf,
    windowComplete: asOf >= windowEnd,
    activated,
    activationsByChannel,
    timeToFirstUsefulMs: { count: activated, p50: quantile(0.5), p95: quantile(0.95) },
    payers,
    netDepositsMicros: deposits,
    reversedMicros: reversed,
    conversion: ratio(converted, activated),
    returningPayers: ratio(returning, payers),
    repeatFunding: ratio(fundedAgain, payers),
    paidCompletion: ratio(completed, paidTasks),
    cancellations,
    outcomes: outcomes(measured),
    retention: retention.map(({ day, eligible, returned }) => ({ day, ...ratio(returned, eligible) })),
  };
}
