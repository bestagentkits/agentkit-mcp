import { describe, expect, it } from 'vitest';
import {
  affordableUnits,
  createRunBudget,
  UNBOUNDED_RUN_BUDGET,
  WORKERS_FREE_RUN_BUDGET,
} from '../../src/modules/gateway/run-budget.js';

describe('scheduled run budget', () => {
  it('covers a cost only while both queries and fetches remain', () => {
    const budget = createRunBudget(WORKERS_FREE_RUN_BUDGET);
    expect(budget.canAfford({ queries: 45, fetches: 50 })).toBe(true);
    budget.charge({ queries: 40, fetches: 10 });
    expect(budget.remaining()).toEqual({ queries: 5, fetches: 40 });
    expect(budget.canAfford({ queries: 6, fetches: 0 })).toBe(false);
    expect(budget.canAfford({ queries: 5, fetches: 41 })).toBe(false);
    expect(budget.canAfford({ queries: 5, fetches: 40 })).toBe(true);
  });

  it('never reports a negative remainder after an overcharge', () => {
    const budget = createRunBudget({ queries: 10, fetches: 10 });
    budget.charge({ queries: 12, fetches: 3 });
    expect(budget.remaining()).toEqual({ queries: 0, fetches: 7 });
    expect(budget.canAfford({ queries: 0, fetches: 0 })).toBe(true);
    expect(budget.canAfford({ queries: 1, fetches: 0 })).toBe(false);
  });

  it('counts the units a budget covers after a fixed cost, up to a maximum', () => {
    const budget = createRunBudget({ queries: 15, fetches: 26 });
    // The fixed 4 queries and 1 query per unit allow 11, the fetches 8, the maximum 5.
    expect(affordableUnits(budget, { queries: 4, fetches: 0 }, { queries: 1, fetches: 3 }, 5)).toBe(5);
    expect(affordableUnits(budget, { queries: 4, fetches: 0 }, { queries: 1, fetches: 3 }, 20)).toBe(8);
    expect(affordableUnits(budget, { queries: 15, fetches: 0 }, { queries: 1, fetches: 0 }, 5)).toBe(0);
    expect(
      affordableUnits(
        createRunBudget(UNBOUNDED_RUN_BUDGET),
        { queries: 3, fetches: 0 },
        { queries: 19, fetches: 24 },
        7,
      ),
    ).toBe(7);
  });

  it('refuses negative or non-numeric costs and unit counts', () => {
    expect(() => createRunBudget({ queries: -1, fetches: 0 })).toThrow(RangeError);
    const budget = createRunBudget(WORKERS_FREE_RUN_BUDGET);
    expect(() => budget.charge({ queries: Number.NaN, fetches: 0 })).toThrow(RangeError);
    expect(() => budget.canAfford({ queries: 0, fetches: -2 })).toThrow(RangeError);
    expect(() =>
      affordableUnits(budget, { queries: 0, fetches: 0 }, { queries: 1, fetches: 0 }, Number.POSITIVE_INFINITY),
    ).toThrow(RangeError);
  });
});
