import { type BudgetHold, isMicros, type Micros, type Result, refuse, type SwarmBilling } from '@agentkit-mcp/swarm';
import type { SqlDatabase } from '../store/sql.js';
import { dayOf, type OperatorLimits, operatorRoomSql } from './spend-limits.js';

/** Billing as the gateway uses it: the shared port, plus a person raising the cap of a held run. */
export interface RunBilling extends SwarmBilling {
  /**
   * Extend the hold to `capMicros`. The same cap again changes nothing; a lower one is refused, and
   * so is one that passes a limit of the operator for the day the run started on.
   */
  raise(input: RaiseInput): Promise<Result<{ hold: BudgetHold }>>;
}
interface RaiseInput {
  runId: string;
  capMicros: Micros;
  within: { startedAt: number; operator: OperatorLimits };
}

type EntryKind = 'hold' | 'settle' | 'release' | 'unknown';
interface LedgerRow {
  owner: string;
  kind: EntryKind;
  amount_micros: number;
  price_version: string;
}

/** How often a write that lost a race against another writer of the same run is tried again. */
const WRITE_TRIES = 5;
/** Unlike a cap, a reported cost has no ceiling: it adds up what providers charged. */
const isAmount = (value: number) => Number.isSafeInteger(value) && value >= 0;

/**
 * The only billing implementation: an append-only ledger in integer micro-dollars that charges
 * nobody. For every run, holds equal settled + released + unknown + what is still held; a correction
 * is another entry (unknown usage that turned out to be a charge is a negative `unknown` and a
 * positive `settle`), never a change to an earlier one. Entry numbers are the primary key and each
 * write names the number of entries it read, so two writers cannot both append. A run without a cap
 * starts with a hold of 0, which no cap can be; its hold grows to what it used when it is settled.
 */
export class SimulatedLedger implements RunBilling {
  constructor(
    private readonly db: SqlDatabase,
    private readonly now: () => number,
  ) {}

  /** Holding again for the same run and owner changes nothing, also after the cap was raised. */
  hold(input: Parameters<SwarmBilling['hold']>[0]): Promise<Result<{ hold: BudgetHold }>> {
    const { runId, owner, capMicros, priceVersion } = input;
    return this.change(runId, (rows) => {
      if (capMicros !== null && (!isMicros(capMicros) || capMicros === 0))
        return refuse('invalid_request', 'The cap must be a positive amount');
      if (rows.length === 0) return { owner, priceVersion, entries: [['hold', capMicros ?? 0]] };
      const same = isUncapped(rows) ? capMicros === null : capMicros !== null && totals(rows).hold >= capMicros;
      return rows[0]?.owner === owner && same
        ? null
        : refuse('idempotency_conflict', 'This run already has another hold');
    });
  }

  raise({ runId, capMicros, within }: RaiseInput): Promise<Result<{ hold: BudgetHold }>> {
    const decide = (rows: LedgerRow[]): Decision => {
      const [first] = rows;
      if (!first) return refuse('not_found', 'No such hold');
      const sum = totals(rows);
      if (stateOf(rows) !== 'held') return refuse('state_conflict', 'This run is already settled');
      if (isUncapped(rows)) return refuse('invalid_request', 'This run has no cap to raise');
      if (!isMicros(capMicros) || capMicros < sum.hold) {
        // Also reached after a raise that the runtime never confirmed: the hold already grew.
        return refuse(
          'invalid_request',
          `${sum.hold} is already held for this run and a cap can only be raised; ask for ${sum.hold} or more`,
        );
      }
      if (capMicros === sum.hold) return null;
      return { owner: first.owner, priceVersion: first.price_version, entries: [['hold', capMicros - sum.hold]] };
    };
    return this.change(runId, decide, { ...within, capMicros });
  }

  settle(input: Parameters<SwarmBilling['settle']>[0]): Promise<Result<{ hold: BudgetHold }>> {
    const { runId, actualMicros, unknownMicros } = input;
    return this.change(runId, (rows) => {
      const [first] = rows;
      if (!first) return refuse('not_found', 'No such hold');
      if (!isAmount(actualMicros) || !isAmount(unknownMicros)) return refuse('invalid_request', 'Not an amount');
      const sum = totals(rows);
      const uncapped = isUncapped(rows);
      const used = actualMicros + unknownMicros;
      if (uncapped && !isAmount(used)) return refuse('invalid_request', 'Not an amount');
      const hold = uncapped ? Math.max(sum.hold, used) : sum.hold;
      // Never more than the cap a person approved: the operator bears what a provider charged above it.
      const charged = Math.min(actualMicros, hold);
      const open = Math.min(unknownMicros, hold - charged);
      if (stateOf(rows) === 'settled') {
        return sum.settle === charged && open === 0 ? null : refuse('state_conflict', 'This hold is already settled');
      }
      const entries: [EntryKind, number][] = [
        ['hold', hold - sum.hold],
        ['settle', charged - sum.settle],
        ['unknown', open - sum.unknown],
        ['release', hold - charged - open - sum.release],
      ];
      // The first settlement of a run without a cap is written even when it cost nothing: it closes the hold.
      const closes = uncapped && rows.length === 1;
      return {
        owner: first.owner,
        priceVersion: first.price_version,
        entries: entries.filter(([kind, amount]) => amount !== 0 || (closes && kind === 'settle')),
      };
    });
  }

  async lookup(runId: string): Promise<BudgetHold | null> {
    const rows = await this.rows(runId);
    return rows.length === 0 ? null : holdOf(runId, rows);
  }

  private async rows(runId: string): Promise<LedgerRow[]> {
    const { results } = await this.db
      .prepare('SELECT owner, kind, amount_micros, price_version FROM swarm_ledger WHERE run_id = ? ORDER BY seq')
      .bind(runId)
      .all<LedgerRow>();
    return results;
  }

  /** Append what `decide` returns; null means the ledger already says so. */
  private async change(
    runId: string,
    decide: (rows: LedgerRow[]) => Decision,
    /** The cap that has to fit next to the other runs of its day, checked in the statement that adds the entries. */
    within?: RaiseInput['within'] & { capMicros: Micros },
  ): Promise<Result<{ hold: BudgetHold }>> {
    for (let attempt = 0; attempt < WRITE_TRIES; attempt += 1) {
      const rows = await this.rows(runId);
      const decision = decide(rows);
      if (decision && 'ok' in decision) return decision;
      if (!decision || decision.entries.length === 0) return { ok: true, hold: holdOf(runId, rows) };
      const { owner, priceVersion, entries } = decision;
      const day = within && dayOf(within.startedAt);
      const written = await this.db
        .prepare(
          `INSERT INTO swarm_ledger (owner, run_id, seq, kind, amount_micros, price_version, created_at)
           SELECT ?1, ?2, ?3 + e.key, json_extract(e.value, '$[0]'), json_extract(e.value, '$[1]'), ?4, ?5
           FROM json_each(?6) e
           WHERE (SELECT COUNT(*) FROM swarm_ledger WHERE run_id = ?2) = ?3
             ${within ? `AND ${operatorRoomSql({ owner: '?1', from: '?7', to: '?8', except: '?2', cap: '?9', perOwner: '?10', perDay: '?11' })}` : ''}`,
        )
        .bind(
          ...[owner, runId, rows.length, priceVersion, this.now(), JSON.stringify(entries)],
          ...(within && day
            ? [day.from, day.to, within.capMicros, within.operator.perOwnerDayMicros, within.operator.perDayMicros]
            : []),
        )
        .run();
      if (written.meta.changes > 0) {
        const appended = entries.map(([kind, amount]) => ({
          owner,
          kind,
          amount_micros: amount,
          price_version: priceVersion,
        }));
        return { ok: true, hold: holdOf(runId, [...rows, ...appended]) };
      }
    }
    return refuse('limit_reached', 'The ledger is busy; try again');
  }
}

type Decision =
  | { owner: string; priceVersion: string; entries: [EntryKind, number][] }
  | ReturnType<typeof refuse>
  | null;
type Totals = Record<EntryKind, number>;

function totals(rows: readonly LedgerRow[]): Totals {
  const sum: Totals = { hold: 0, settle: 0, release: 0, unknown: 0 };
  for (const row of rows) sum[row.kind] += row.amount_micros;
  return sum;
}

const isUncapped = ([first]: readonly LedgerRow[]) => first?.kind === 'hold' && first.amount_micros === 0;

function stateOf(rows: readonly LedgerRow[]): BudgetHold['state'] {
  if (isUncapped(rows) && rows.length === 1) return 'held';
  const sum = totals(rows);
  if (sum.unknown > 0) return 'reconciling';
  return sum.hold === sum.settle + sum.release ? 'settled' : 'held';
}

function holdOf(runId: string, rows: readonly LedgerRow[]): BudgetHold {
  const sum = totals(rows);
  return {
    runId,
    state: stateOf(rows),
    capMicros: isUncapped(rows) ? null : sum.hold,
    chargedMicros: sum.settle,
    returnedMicros: sum.release,
  };
}
