/**
 * The per-invocation budget of one scheduled maintenance run. Each step declares the worst-case cost
 * of one unit of work (a tenant, a connection, a delivery) before starting it, and starts it only
 * while the budget still covers that cost; work it cannot afford stays pending for the next run.
 * Costs are declared worst cases, not measurements, so a run that charges every unit it starts
 * never exceeds the ceiling whatever the units actually cost.
 */

/** D1 queries (each statement of a batch counted as one) and external fetches, DNS lookups included. */
export interface RunCost {
  queries: number;
  fetches: number;
}

export interface RunBudget {
  /** Whether the remaining budget still covers `cost`. */
  canAfford(cost: RunCost): boolean;
  /** Record `cost` as spent; call it before the work it pays for. */
  charge(cost: RunCost): void;
  /** What is left, never below zero. */
  remaining(): RunCost;
}

/**
 * The Workers Free ceiling: 45 of the 50 D1 queries per invocation, leaving 5 for anything
 * uncounted, and all 50 external subrequests. A run that applies pending migrations charges their
 * statements to this budget before its steps start.
 */
export const WORKERS_FREE_RUN_BUDGET: RunCost = { queries: 45, fetches: 50 };

/**
 * The Workers Paid ceiling: 900 D1 queries and 900 external subrequests, under the Paid limit of
 * 1,000 queries per invocation.
 */
export const WORKERS_PAID_RUN_BUDGET: RunCost = { queries: 900, fetches: 900 };

/** The budget a `SCHEDULED_RUN_BUDGET` plan names; absent means `free`. */
export function runBudgetFor(plan: 'free' | 'paid' | undefined): RunCost {
  return plan === 'paid' ? WORKERS_PAID_RUN_BUDGET : WORKERS_FREE_RUN_BUDGET;
}

/** No ceiling, for a runtime without per-invocation limits (Node). */
export const UNBOUNDED_RUN_BUDGET: RunCost = {
  queries: Number.POSITIVE_INFINITY,
  fetches: Number.POSITIVE_INFINITY,
};

function checkCost(cost: RunCost, name: string): void {
  for (const value of [cost.queries, cost.fetches]) {
    if (!(value >= 0)) throw new RangeError(`${name} must be non-negative query and fetch counts`);
  }
}

export function createRunBudget(limits: RunCost): RunBudget {
  checkCost(limits, 'run budget limits');
  const spent: RunCost = { queries: 0, fetches: 0 };
  const remaining = (): RunCost => ({
    queries: Math.max(0, limits.queries - spent.queries),
    fetches: Math.max(0, limits.fetches - spent.fetches),
  });
  return {
    canAfford(cost) {
      checkCost(cost, 'cost');
      const left = remaining();
      return cost.queries <= left.queries && cost.fetches <= left.fetches;
    },
    charge(cost) {
      checkCost(cost, 'cost');
      spent.queries += cost.queries;
      spent.fetches += cost.fetches;
    },
    remaining,
  };
}

/**
 * How many units of `unit` the budget covers after a step's fixed cost `fixed`, at most `max`:
 * 0 when it cannot cover the fixed cost and one unit.
 */
export function affordableUnits(budget: RunBudget, fixed: RunCost, unit: RunCost, max: number): number {
  if (!Number.isSafeInteger(max) || max < 0) throw new RangeError('max units must be a whole number');
  let units = 0;
  while (
    units < max &&
    budget.canAfford({
      queries: fixed.queries + (units + 1) * unit.queries,
      fetches: fixed.fetches + (units + 1) * unit.fetches,
    })
  ) {
    units += 1;
  }
  return units;
}
