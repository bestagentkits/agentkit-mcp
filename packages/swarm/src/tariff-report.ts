import { type AttemptUsage, isTerminalRunState, type RunSnapshot } from './contracts.js';
import { MICROS_PER_USD } from './money.js';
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
  /** The last one the runtime reported; null when it reported none. */
  snapshot: {
    state: RunSnapshot['state'];
    spend: RunSnapshot['spend'];
    usage: readonly AttemptUsage[] | null;
  } | null;
}

/** Only for showing amounts: nobody holds or buys credits. */
const CREDITS_PER_USD = 100;

const usd = (micros: number) => `${micros < 0 ? '-' : ''}$${(Math.abs(micros) / MICROS_PER_USD).toFixed(6)}`;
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

function entryOf(run: TariffRecord): Entry {
  const { snapshot } = run;
  const { finished, neverRan, lost } = ending(run);
  const cap = run.capMicros === null ? null : (snapshot?.spend.capMicros ?? run.capMicros);
  const marks = [
    ...(finished ? [] : ['not final']),
    ...(lost ? ['lost by the runtime'] : []),
    ...(run.phase === 'reconciling' ? ['reconciling: held or unknown amounts can still change'] : []),
  ];
  const head = [`run ${run.id} (${run.state})`, ...marks].join(', ');
  if (neverRan) return { lines: [head, `  never ran: cost ${usd(0)}`], cost: 0, price: 0 };
  if (!snapshot) {
    if (!finished) {
      const most = cap === null ? 'and it has no limit' : `at most ${usd(cap)}`;
      return { lines: [head, `  no report yet: cost not known yet, ${most}`], cost: null, price: null };
    }
    if (cap === null) {
      return { lines: [head, '  cost not known: no report and no limit'], cost: null, price: null };
    }
    // Nothing is settled, so nothing earns, whatever the tariff.
    return {
      lines: [
        head,
        `  cost ${usd(cap)}: settled ${usd(0)}, held or unknown ${usd(cap)}`,
        `  simulated price ${usdAndCredits(0)}, no report of its use`,
        `  ${margin(0, cap)}`,
      ],
      cost: cap,
      price: 0,
    };
  }

  const { spend, usage } = snapshot;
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
  const known = unbounded ? null : cost;
  const unpriced = (why: string): Entry => ({ lines: [...lines, `  no price, ${why}`], cost: known, price: null });
  const tariff = [SIMULATED_TARIFF, SIMULATED_WEB_TARIFF].find((each) => each.priceVersion === run.priceVersion);
  if (!tariff) return unpriced(`no tariff for ${run.priceVersion}`);
  if (!usage) return unpriced('its use was not reported');
  let result: ReturnType<typeof simulateTariff>;
  try {
    result = simulateTariff(
      tariff,
      { priceVersion: run.priceVersion, spend, usage },
      { paymentFeesMicros: null, operationsMicros: null, supportMicros: null },
    );
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return unpriced(error.message);
  }
  lines.push(
    `  simulated price ${usdAndCredits(result.revenueMicros)}, tariff ${result.tariffVersion}`,
    // A margin over a least cost would read as a profit that may not be there.
    known === null ? '  gross margin not known' : `  ${margin(result.revenueMicros, cost)}`,
    `  not measured, in part or at all: ${result.incomplete.join(', ')}`,
  );
  return { lines, cost: known, price: result.revenueMicros };
}

/**
 * One block for each run and a total. The total holds only runs that have ended and have a known cost and
 * a price, because the amounts of a working run still change. What it leaves out is counted below it.
 */
export function tariffReport(runs: readonly TariffRecord[], days: number): string {
  const lines = [
    'SIMULATED. Nobody is charged, and the factor of the tariff is a hypothesis, not a price.',
    `Runs started in the last ${days} days. Not listed: runs started earlier, and runs whose records the gateway has already deleted.`,
  ];
  let counted = 0;
  let reconciling = 0;
  let cost = 0;
  let price = 0;
  let working = 0;
  let unpriced = 0;
  let unpricedCost = 0;
  let unknown = 0;
  for (const run of runs) {
    const entry = entryOf(run);
    lines.push(...entry.lines);
    if (!ending(run).finished) working += 1;
    else if (entry.cost === null) unknown += 1;
    else if (entry.price === null) {
      unpriced += 1;
      unpricedCost += entry.cost;
    } else {
      counted += 1;
      if (run.phase === 'reconciling') reconciling += 1;
      cost += entry.cost;
      price += entry.price;
    }
  }
  lines.push(
    `total of ${counted} ended and priced runs: cost ${usd(cost)}, simulated price ${usdAndCredits(price)}, ${margin(price, cost)}`,
    `in the total and still reconciling, so it can change: ${reconciling}`,
    `left out of the total: ${working} still working, ${unpriced} ended without a price (cost ${usd(unpricedCost)}), ${unknown} ended with a cost that is not known`,
    'Fully loaded margin: not known, because payment fees, operations and support have no figure.',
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
