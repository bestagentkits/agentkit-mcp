/**
 * Money is a whole number of micro-USD (1 USD = 1,000,000). Integers keep sums exact, so a cap
 * comparison never depends on floating-point rounding.
 */
export type Micros = number;

export const MICROS_PER_USD = 1_000_000;
/** Largest amount a contract field accepts: one million USD, far below the safe-integer limit. */
export const MAX_MICROS = 1_000_000 * MICROS_PER_USD;

export function isMicros(value: unknown): value is Micros {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_MICROS;
}

/** The cost of `units` at a price per million units, rounded up so a charge is never understated. */
export function costMicros(units: number, microsPerMillionUnits: Micros): Micros {
  if (!Number.isSafeInteger(units) || units < 0) throw new RangeError('units must be a non-negative integer');
  if (!isMicros(microsPerMillionUnits)) throw new RangeError('price must be whole micro-USD');
  const product = BigInt(units) * BigInt(microsPerMillionUnits);
  const cost = Number((product + 999_999n) / 1_000_000n);
  if (!isMicros(cost)) throw new RangeError('cost is out of range');
  return cost;
}
