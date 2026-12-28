import * as z from 'zod/v4';
import {
  type AttemptUsage,
  AttemptUsageSchema,
  isTerminalRunState,
  type RunSnapshot,
  SpendSchema,
  TERMINAL_RUN_STATES,
} from './contracts.js';
import { MAX_MICROS, MICROS_PER_USD } from './money.js';
import { SIMULATED_TARIFF, SIMULATED_WEB_TARIFF, simulateTariff } from './tariff.js';

/**
 * The simulated price and margin of runs, as text for whoever runs the gateway. A price that nobody is
 * charged could be read as a bill, so no page, tool or answer for an owner may hold this report.
 */

/** What the report reads of one run: amounts and states, never content. */
export interface TariffRecord {
  id: string;
  priceVersion: string;
  /** The phase and state the gateway holds for the run, which can be past what the runtime last reported. */
  phase: 'starting' | 'running' | 'reconciling' | 'ended';
  state: string;
  submittedAt: number | null;
  /** The limit the run was stored with; null for a run without one. */
  capMicros: number | null;
  reason: Pick<NonNullable<RunSnapshot['reason']>, 'code' | 'retryable'> | null;
  /** Net amounts after corrections. Identity is compared in the database and never exported. */
  ledger: {
    valid: number;
    ownerMatches: number;
    versionMatches: number;
    entries: number;
    first: number | null;
    hold: number;
    settle: number;
    release: number;
    unknown: number;
  } | null;
  /** The last one the runtime reported; null when it reported none. */
  snapshot: {
    state: RunSnapshot['state'];
    spend: RunSnapshot['spend'];
    usage: readonly AttemptUsage[] | null;
  } | null;
}

// Imported expenses are additional costs only. The ledger supplies every model, tool and sandbox amount.
const amount = z.int().nonnegative().max(MAX_MICROS).nullable();
const expense = z.strictObject({
  runId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  priceVersion: z.string().min(1).max(128),
  meteredMicros: z.int().nonnegative().max(MAX_MICROS),
  infrastructure: z.strictObject({ network: amount, storage: amount, workers: amount }),
  allocated: z.strictObject({ paymentFeesMicros: amount, operationsMicros: amount, supportMicros: amount }),
});
const expenses = z.strictObject({
  source: z.enum(['fixture', 'reconciled-export']),
  runs: z.array(expense).min(1),
});
type Expense = z.infer<typeof expense>;

/** Check the entire input before contacting the database. A fixture may only accompany a local read. */
export function readTariffCosts(input: unknown, local: boolean) {
  const parsed = expenses.safeParse(input);
  if (!parsed.success || parsed.data.source !== (local ? 'fixture' : 'reconciled-export')) return null;
  const rows = new Map(parsed.data.runs.map((row) => [row.runId, row]));
  if (rows.size !== parsed.data.runs.length) return null;
  return { source: parsed.data.source, rows };
}

/** One consistent read. A correction can be negative, so compare totals rather than counting positive rows. */
export function tariffQuery(since: number): string {
  if (!Number.isSafeInteger(since)) throw new RangeError('An integer timestamp is required');
  return `SELECT r.id, r.price_version AS priceVersion, r.phase, r.state, r.submitted_at AS submittedAt,
    NULLIF(r.cap_micros, 0) AS capMicros, json_extract(r.reason, '$.code') AS reasonCode,
    json_extract(r.reason, '$.retryable') AS retryable, json_extract(r.snapshot, '$.state') AS reportedState,
    json_extract(r.snapshot, '$.spend') AS spend, json_extract(r.snapshot, '$.usage') AS usage,
    (SELECT CASE WHEN COUNT(*) > 0 THEN json_object(
      'valid', MIN(seq)=0 AND MAX(seq)=COUNT(*)-1 AND
        MIN(typeof(seq)='integer' AND typeof(amount_micros)='integer'
          AND kind IN ('hold','settle','release','unknown') AND (kind <> 'hold' OR amount_micros >= 0)),
      'ownerMatches', MIN(owner=r.owner), 'versionMatches', MIN(price_version=r.price_version),
      'entries', COUNT(*), 'first', MAX(CASE WHEN seq=0 AND kind='hold' THEN amount_micros END),
      'hold', SUM(CASE WHEN kind='hold' THEN amount_micros ELSE 0 END),
      'settle', SUM(CASE WHEN kind='settle' THEN amount_micros ELSE 0 END),
      'release', SUM(CASE WHEN kind='release' THEN amount_micros ELSE 0 END),
      'unknown', SUM(CASE WHEN kind='unknown' THEN amount_micros ELSE 0 END))
     END FROM swarm_ledger WHERE run_id=r.id) AS ledger
    FROM swarm_runs r WHERE r.created_at >= ${since} ORDER BY r.created_at, r.id`;
}

/** Only a successful single query can report zero runs. Never echo failed CLI output. */
const rowSchema = z.object({
  id: z.string().min(1),
  priceVersion: z.string().min(1),
  phase: z.enum(['starting', 'running', 'reconciling', 'ended']),
  state: z.string().min(1),
  submittedAt: z.number().int().nullable(),
  capMicros: z.number().int().positive().nullable(),
  reasonCode: z.string().nullable(),
  retryable: z.union([z.literal(0), z.literal(1)]).nullable(),
  reportedState: z.string().nullable(),
  spend: z.string().nullable(),
  usage: z.string().nullable(),
  ledger: z.string().nullable(),
});
const responseSchema = z.tuple([z.object({ success: z.literal(true), results: z.array(rowSchema) })]);
export function tariffRows(input: unknown) {
  const result = responseSchema.safeParse(input);
  return result.success ? result.data[0].results : null;
}

/** Compare direct cost with the gateway hold, never with the hypothetical sale price. */
function discrepancy(run: TariffRecord, actual: number, open: number, cap: number | null): string | null {
  const row = run.ledger;
  if (!row) return 'missing ledger';
  if (!row.ownerMatches) return 'owner mismatch';
  if (!row.versionMatches) return 'price version mismatch';
  const { first, hold, settle, release, unknown } = row;
  if (
    !row.valid ||
    first === null ||
    ![first, hold, settle, release, unknown].every((x) => Number.isSafeInteger(x) && x >= 0)
  ) {
    return 'invalid ledger entry or sequence';
  }
  if ((first === 0) !== (cap === null) || (cap !== null && (first > cap || hold < cap || hold < (run.capMicros ?? 0))))
    return 'hold does not cover the approved cap';
  if (hold !== settle + release + unknown || (first === 0 && row.entries === 1))
    return 'hold still open or out of balance';
  // A raise that the runtime did not confirm may have left a larger hold. The excess must be released.
  const charged = cap === null ? actual : Math.min(actual, cap);
  const pending = cap === null ? open : Math.min(open, cap - charged);
  if (settle !== charged || unknown !== pending) return 'settled or unknown amount differs from the runtime result';
  if (open || run.phase === 'reconciling') return 'settlement is not final';
  return null;
}

/** Only for showing amounts: nobody holds or buys credits. */
export const CREDITS_PER_USD = 100;
const usageSchema = AttemptUsageSchema.array();

const usd = (micros: number) => `${micros < 0 ? '-' : ''}$${(Math.abs(micros) / MICROS_PER_USD).toFixed(6)}`;
const measured = (micros: number | null) => (micros === null ? 'unknown' : usd(micros));
const usdAndCredits = (micros: number) =>
  `${usd(micros)} (${((micros * CREDITS_PER_USD) / MICROS_PER_USD).toFixed(2)} credits)`;
const percent = (share: number | null) => (share === null ? 'none without a price' : `${(share * 100).toFixed(1)}%`);
const margin = (price: number, cost: number) =>
  `gross margin ${usd(price - cost)}, ${percent(price > 0 ? (price - cost) / price : null)}`;

/** What one run adds to the report. */
interface Entry {
  lines: string[];
  /** Null when nothing bounds what the run may have cost. */
  cost: number | null;
  /** Null when there is no price. */
  price: number | null;
  /** Never include unverified amounts, even in the subtotal of unpriced runs. */
  unverified?: boolean;
  /** Set only for priced runs with imported costs. Missing components make the total unknown. */
  loadedCost?: number | null;
}

/**
 * How the gateway reads the money of a run, the same rules as its views and spend limits: a run that ended
 * without ever being sent, or that the runtime refused, cost nothing. A run that ended without a final
 * report was lost: it may have spent everything left of its limit, which is unknown, never zero.
 */
function ending({ phase, submittedAt, snapshot, reason }: TariffRecord) {
  const finished = phase === 'reconciling' || phase === 'ended';
  const reported = snapshot !== null && isTerminalRunState(snapshot.state);
  const refused = snapshot === null && reason !== null && !reason.retryable && reason.code !== 'expired';
  const neverRan = finished && (submittedAt === null || refused);
  return { finished, neverRan, lost: finished && !neverRan && !reported };
}

function entryOf(run: TariffRecord, extra?: Expense): Entry {
  const { snapshot } = run;
  const { finished, neverRan, lost } = ending(run);
  const cap = run.capMicros === null ? null : (snapshot?.spend?.capMicros ?? run.capMicros);
  const marks = [
    ...(finished ? [] : ['not final']),
    ...(lost ? ['lost by the runtime'] : []),
    ...(run.phase === 'reconciling' ? ['reconciling: held or unknown amounts can still change'] : []),
  ];
  const head = [`run ${run.id} (${run.state})`, ...marks].join(', ');
  const unverified = (lines: string[], why: string): Entry => ({
    lines: [head, ...lines, `  excluded from totals, ${why}`],
    cost: null,
    price: null,
    unverified: true,
  });
  if (finished && !TERMINAL_RUN_STATES.some((state) => state === run.state))
    return unverified([], 'gateway state is not final');
  if (neverRan && snapshot) return unverified([], 'a run marked unsent has a runtime report');
  if (neverRan) {
    const problem = discrepancy(run, 0, 0, cap);
    const line = `  never ran: cost ${usd(0)}`;
    return problem ? unverified([line], problem) : { lines: [head, line], cost: 0, price: 0 };
  }
  if (!snapshot) {
    if (!finished) {
      const most = cap === null ? 'and it has no limit' : `at most ${usd(cap)}`;
      return { lines: [head, `  no report yet: cost not known yet, ${most}`], cost: null, price: null };
    }
    if (cap === null) {
      return { lines: [head, '  cost not known: no report and no limit'], cost: null, price: null };
    }
    return unverified([`  cost unknown, up to ${usd(cap)}`], 'no final runtime report');
  }

  const { spend, usage } = snapshot;
  if (!SpendSchema.safeParse(spend).success) return unverified([], 'invalid spending report');
  const settled = spend.actualMicros;
  const reserved = spend.heldMicros + spend.unknownMicros;
  const open = lost && cap !== null ? Math.max(0, cap - settled) : reserved;
  // Of a lost run without a limit the amounts are only the least it cost.
  const unbounded = lost && cap === null;
  const cost = settled + open;
  const lines = [
    head,
    `  cost ${unbounded ? 'at least ' : ''}${usd(cost)}: settled ${usd(settled)}, held or unknown ${usd(open)}`,
  ];
  if (lost) return unverified(lines.slice(1), 'no final runtime report');
  if (finished) {
    const problem = discrepancy(run, settled, reserved, cap);
    if (problem) return unverified(lines.slice(1), problem);
    if ((run.capMicros === null) !== (spend.capMicros === null)) return unverified(lines.slice(1), 'cap type mismatch');
    if (run.ledger)
      lines.push(`  ledger reconciled, settled ${usd(run.ledger.settle)}, released ${usd(run.ledger.release)}`);
  }
  const unpriced = (why: string): Entry => ({ lines: [...lines, `  no price, ${why}`], cost, price: null });
  const tariff = [SIMULATED_TARIFF, SIMULATED_WEB_TARIFF].find((each) => each.priceVersion === run.priceVersion);
  if (!tariff) return unpriced(`no tariff for ${run.priceVersion}`);
  if (!usage) return unpriced('its use was not reported');
  if (!usageSchema.safeParse(usage).success || new Set(usage.map((a) => a.attemptId)).size !== usage.length)
    return unverified(lines.slice(1), 'invalid or duplicated attempt usage');
  if (usage.some((a) => !a.workspace.isComplete)) return unverified(lines.slice(1), 'workspace time is incomplete');
  let result: ReturnType<typeof simulateTariff>;
  try {
    result = simulateTariff(
      tariff,
      { priceVersion: run.priceVersion, spend, usage },
      extra?.allocated ?? { paymentFeesMicros: null, operationsMicros: null, supportMicros: null },
      extra?.infrastructure,
    );
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return unverified(lines.slice(1), error.message);
  }
  const { direct, modelUnits, platformPaid, revenueMicros, fullyLoaded } = result;
  // The tariff already included measured infrastructure once. The ledger itself remains unchanged.
  const measuredCost = revenueMicros - result.gross.profitMicros;
  const entry: Entry = { lines, cost: measuredCost, price: revenueMicros };
  if (extra) {
    const { paymentFeesMicros, operationsMicros, supportMicros } = extra.allocated;
    entry.loadedCost = fullyLoaded && !result.incomplete.length ? revenueMicros - fullyLoaded.profitMicros : null;
    lines.push(
      `  infrastructure, network ${measured(direct.network)}, storage ${measured(direct.storage)}, workers ${measured(direct.workers)}`,
      `  allocated, payment fees ${measured(paymentFeesMicros)}, operations ${measured(operationsMicros)}, support ${measured(supportMicros)}`,
      `  measured direct cost ${usd(measuredCost)}`,
      `  fully loaded margin ${loadedMargin(revenueMicros, entry.loadedCost)}`,
    );
  }
  lines.push(
    `  direct cost by resource, model ${measured(direct.model)}, workspace ${measured(direct.workspace)}, tools ${measured(direct.tools)}`,
    `  model tokens, input ${modelUnits.input}, cached input ${modelUnits.cachedInput}, output ${modelUnits.output}`,
    `  platform-paid workspace failures ${usd(platformPaid.failureMicros)}, over limit ${usd(platformPaid.overLimitMicros)}, useful cost ${usd(result.usefulMicros)}`,
    `  simulated price ${usdAndCredits(result.revenueMicros)}, tariff ${result.tariffVersion}`,
    `  ${margin(result.revenueMicros, measuredCost)}`,
  );
  if (result.incomplete.length) lines.push(`  not measured, in part or at all: ${result.incomplete.join(', ')}`);
  return entry;
}

function loadedMargin(price: number, cost: number | null) {
  return cost === null ? 'not known' : `${usd(price - cost)}, ${percent(price > 0 ? (price - cost) / price : null)}`;
}

function add(total: number, value: number) {
  if (!Number.isSafeInteger(total + value)) throw new RangeError('Total exceeds safe precision');
  return total + value;
}

/**
 * One block for each run and a total. The total holds only runs that have ended and have a known cost and
 * a price, because the amounts of a working run still change. What it leaves out is counted below it.
 */
export function tariffReport(
  runs: readonly TariffRecord[],
  days: number,
  costs?: NonNullable<ReturnType<typeof readTariffCosts>>,
): string {
  const lines = [
    'SIMULATED. Nobody is charged, and the factor of the tariff is a hypothesis, not a price.',
    `Runs started in the last ${days} days. Not listed: runs started earlier, and runs whose records the gateway has already deleted.`,
  ];
  if (costs) lines.push(`Additional costs from ${costs.source}. Only measured costs affect the gross margin.`);
  if (costs && new Set(runs.map((run) => run.id)).size !== runs.length) throw new RangeError('Duplicate gateway run');
  let matched = 0;
  let loadedCost: number | null = 0;
  let counted = 0;
  let unverified = 0;
  let cost = 0;
  let price = 0;
  let working = 0;
  let unpriced = 0;
  let unpricedCost = 0;
  let unknown = 0;
  for (const run of runs) {
    const extra = costs?.rows.get(run.id);
    const entry = entryOf(run, extra);
    if (extra) {
      if (
        run.phase !== 'ended' ||
        entry.loadedCost === undefined ||
        run.priceVersion !== extra.priceVersion ||
        run.snapshot?.spend.actualMicros !== extra.meteredMicros
      )
        throw new RangeError('Unmatched or unreconciled expense');
      matched++;
    }
    lines.push(...entry.lines);
    if (!ending(run).finished) working += 1;
    else if (entry.unverified) unverified += 1;
    else if (entry.cost === null) unknown += 1;
    else if (entry.price === null) {
      unpriced += 1;
      unpricedCost = add(unpricedCost, entry.cost);
    } else {
      counted += 1;
      cost = add(cost, entry.cost);
      price = add(price, entry.price);
      loadedCost = loadedCost === null || entry.loadedCost == null ? null : add(loadedCost, entry.loadedCost);
    }
  }
  if (costs && matched !== costs.rows.size) throw new RangeError('Expense outside the selected runs');
  lines.push(
    `total of ${counted} ended and priced runs: cost ${usd(cost)}, simulated price ${usdAndCredits(price)}, ${margin(price, cost)}`,
    `excluded from totals for missing, inconsistent or unfinished evidence: ${unverified}`,
    `left out of the total: ${working} still working, ${unpriced} ended without a price (cost ${usd(unpricedCost)}), ${unknown} ended with a cost that is not known`,
    ...(costs
      ? [
          `Additional costs supplied for ${matched} of ${counted} priced runs.`,
          `Fully loaded margin: ${loadedMargin(price, loadedCost)}.`,
        ]
      : [
          'Gross margin covers measured resources only. Network, storage and Worker costs are unknown.',
          'Fully loaded margin: not known. Allocated payment fees, operations and support are each unknown.',
        ]),
  );
  return lines.join('\n');
}

/** The options of `scripts/swarm-tariff.mjs` as typed. */
export interface TariffOptions {
  env?: string | undefined;
  local?: boolean | undefined;
  days: string;
  persistTo?: string | undefined;
}

/**
 * Why the options are refused, or the number of days. Only the staging database can be read remotely,
 * so no other name is accepted.
 */
export function readTariffOptions({
  env,
  local,
  days,
  persistTo,
}: TariffOptions): { days: number } | { error: string } {
  if (local ? env !== undefined : env !== 'staging') return { error: 'Choose either --env staging or --local.' };
  if (persistTo !== undefined && (!local || persistTo === '')) {
    return { error: '--persist-to names a directory and needs --local.' };
  }
  if (!/^[1-9]\d{0,3}$/.test(days)) return { error: '--days is a whole number of days from 1 to 9999.' };
  return { days: Number(days) };
}
