import type { AttemptUsage, RunSnapshot } from './contracts.js';
import { isMicros, type Micros } from './money.js';
import { WEB_PRICE_VERSION, WORKSPACE_PRICE_VERSION } from './prices.js';
import { WORKSPACE_SLICE_MS } from './workspace-meter.js';

/**
 * What a finished or running run would earn under a tariff, next to what it cost. This is a simulation:
 * it reads ledger amounts and optional operator costs, and nobody is charged by it. Wallets,
 * payments, refunds and settlement with money are private infrastructure and not part of this package.
 */

/** How a price is made from the cost of a run. A changed value needs a new `version`. */
export interface ResourceTariff {
  version: string;
  /** The price list of the ledgers it reads. The amounts of another list mean something else. */
  priceVersion: string;
  /** What one slice of workspace time costs in that price list. */
  workspaceSliceMicros: Micros;
  /** The price in percent of the useful cost, as a whole number. */
  factorPercent: number;
  /** False when a tool may cost something that the ledger does not hold. */
  countsTools: boolean;
}

/**
 * Three times the useful cost. The factor is a hypothesis to be tested, not a price that was decided or
 * offered to anyone. The runtime ships without a tool that costs anything, so the ledger holds all of that.
 */
export const SIMULATED_TARIFF: ResourceTariff = {
  version: 'simulated-2026-12-24',
  priceVersion: WORKSPACE_PRICE_VERSION,
  workspaceSliceMicros: 6_168,
  factorPercent: 300,
  countsTools: true,
};

/** The same hypothesis for runs of the price list that also counts paid searches, as tool cost. */
export const SIMULATED_WEB_TARIFF: ResourceTariff = {
  ...SIMULATED_TARIFF,
  version: 'simulated-web-2026-12-24',
  priceVersion: WEB_PRICE_VERSION,
};

/** Cost that belongs to more than one run. Null when nobody has a figure with a source: there is no default. */
export interface AllocatedCost {
  paymentFeesMicros: Micros | null;
  operationsMicros: Micros | null;
  supportMicros: Micros | null;
}

/** `workers` is the time and storage of the Workers and Durable Objects that run the agents. */
export type DirectPart = 'model' | 'workspace' | 'tools' | 'network' | 'storage' | 'workers';

/** Optional, non-overlapping direct costs from an operator export. They never increase the simulated price. */
export type InfrastructureCost = Record<'network' | 'storage' | 'workers', Micros | null>;

export interface Margin {
  /** Negative when the run cost more than it would earn. */
  profitMicros: number;
  /** The profit as a part of the revenue, from 1 downwards. Null when there is no revenue. */
  share: number | null;
}

/** Deposits and reservations do not belong in revenue. A loss with no revenue has no percentage. */
export function contribution(revenueMicros: number, costMicros: number): Margin {
  if (![revenueMicros, costMicros].every((value) => Number.isSafeInteger(value) && value >= 0))
    throw new RangeError('Expected amounts in whole micro-USD');
  const profitMicros = revenueMicros - costMicros;
  return { profitMicros, share: revenueMicros > 0 ? profitMicros / revenueMicros : null };
}

export interface SimulatedRun {
  tariffVersion: string;
  /**
   * Settled cost by resource. Null means not measured, which is not 0. `workspace` is counted time at the
   * rate of the price list, not a measured bill: `WORKSPACE_PRICE_VERSION` assumes full CPU all the time.
   */
  direct: Record<DirectPart, Micros | null>;
  /**
   * The parts of which some or all cost is missing above. The margins are therefore estimates and no limit
   * in either direction: missing cost would lower them, but the real cost of a workspace can be lower than
   * its price at full CPU, and an amount that is still held may cost less or earn something later.
   */
  incomplete: DirectPart[];
  /** Units of answered model calls. Their prices differ by hour, so only their common cost is known. */
  modelUnits: { input: number; cachedInput: number; output: number };
  /** Settled cost that the platform does not bear. Only this earns anything. */
  usefulMicros: Micros;
  /** Settled cost that the platform bears. With `usefulMicros` it adds up to all settled cost. */
  platformPaid: {
    /**
     * Workspace time that failed on the platform's side. The use of an attempt does not say in which slice
     * it failed, so settled cost is taken first. While a slice is held or unknown, this can be too high and
     * the price too low, and after an incomplete final meter it stays so.
     */
    failureMicros: Micros;
    /** What the rest cost above the limit of the run. */
    overLimitMicros: Micros;
  };
  /** Reserved, and not settled yet. Counted as cost in full and never as revenue, like `unknownMicros`. */
  heldMicros: Micros;
  /** Reserved for calls whose cost nobody knows. */
  unknownMicros: Micros;
  /** The simulated price. */
  revenueMicros: Micros;
  /** After all direct cost that is known, with held and unknown amounts. */
  gross: Margin;
  /** After the allocated cost too. Null while a part of that is not known. */
  fullyLoaded: Margin | null;
}

/**
 * Apply a tariff to the ledger of one run. `priceVersion` is the one the run was approved with, because its
 * snapshot does not name it. Amounts are whole micro-USD: failed time is rounded up once for the run, and
 * the price is rounded down once, after the factor.
 *
 * @throws RangeError when the ledger was priced by another list or its amounts do not add up.
 */
export function simulateTariff(
  tariff: ResourceTariff,
  run: { priceVersion: string; spend: RunSnapshot['spend']; usage: readonly AttemptUsage[] },
  allocated: AllocatedCost,
  infrastructure: InfrastructureCost = { network: null, storage: null, workers: null },
): SimulatedRun {
  const { spend, usage } = run;
  if (run.priceVersion !== tariff.priceVersion) {
    throw new RangeError(`The tariff ${tariff.version} is for the price list ${tariff.priceVersion}`);
  }
  const shared = [allocated.paymentFeesMicros, allocated.operationsMicros, allocated.supportMicros];
  if (!shared.every((amount) => amount === null || isMicros(amount))) {
    throw new RangeError('Allocated cost must be whole micro-USD, or null when it is not known');
  }
  const sum = (pick: (attempt: AttemptUsage) => number) => usage.reduce((total, each) => total + pick(each), 0);
  const model = sum((each) => each.model.actualMicros);
  const workspace = sum((each) => each.workspace.actualMicros);
  const tools = sum((each) => each.toolMicros);
  const settled = model + workspace + tools;
  const open = spend.heldMicros + spend.unknownMicros;
  if (settled !== spend.actualMicros || sum((each) => each.openMicros) !== open) {
    throw new RangeError('The use of the attempts does not add up to the spending of the run');
  }

  const failureMicros = failedCost(tariff, usage);
  // Failed time is taken off first. It may be the very cost that crossed the limit, and counts once.
  const rest = settled - failureMicros;
  const usefulMicros = Math.min(rest, spend.capMicros ?? rest);
  const revenueMicros = Number((BigInt(usefulMicros) * BigInt(tariff.factorPercent)) / 100n);
  const resources = ['network', 'storage', 'workers'] as const;
  let directCost = settled + open;
  for (const resource of resources) {
    const cost = infrastructure[resource];
    if (cost === null) continue;
    if (!isMicros(cost)) throw new RangeError('Infrastructure cost must be whole micro-USD or null');
    directCost += cost;
  }
  const known = shared.filter((amount) => amount !== null);
  const isTimeComplete = usage.every((each) => each.workspace.isComplete);
  return {
    tariffVersion: tariff.version,
    direct: {
      model,
      workspace,
      tools: tariff.countsTools || tools > 0 ? tools : null,
      network: infrastructure.network,
      storage: infrastructure.storage,
      workers: infrastructure.workers,
    },
    incomplete: [
      ...(isTimeComplete ? [] : (['workspace'] as const)),
      ...(tariff.countsTools ? [] : (['tools'] as const)),
      ...resources.filter((key) => infrastructure[key] === null),
    ],
    modelUnits: {
      input: sum((each) => each.model.inputUnits),
      cachedInput: sum((each) => each.model.cachedInputUnits),
      output: sum((each) => each.model.outputUnits),
    },
    usefulMicros,
    platformPaid: { failureMicros, overLimitMicros: rest - usefulMicros },
    heldMicros: spend.heldMicros,
    unknownMicros: spend.unknownMicros,
    revenueMicros,
    gross: contribution(revenueMicros, directCost),
    fullyLoaded:
      known.length === shared.length
        ? contribution(
            revenueMicros,
            known.reduce((total, amount) => total + amount, directCost),
          )
        : null,
  };
}

/**
 * The settled cost that failed workspace time may have caused. Of an attempt it is never more than its
 * settled workspace cost. Failed time may lie in a slice that is still held or unknown, but nothing says so,
 * and a price must not include time that may have failed.
 */
function failedCost(tariff: ResourceTariff, usage: readonly AttemptUsage[]): Micros {
  const slice = BigInt(WORKSPACE_SLICE_MS);
  let scaled = 0n;
  for (const { workspace } of usage) {
    const failed = BigInt(workspace.platformMs) * BigInt(tariff.workspaceSliceMicros);
    const settled = BigInt(workspace.actualMicros) * slice;
    scaled += failed < settled ? failed : settled;
  }
  return Number((scaled + slice - 1n) / slice);
}
