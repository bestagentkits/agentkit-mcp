import { DAY_MS } from './dates.js';

/** What a loan costs in late fees when it comes back at `at`. */
export function lateFee(loan, at, policy) {
  const endOfDueDay = Date.parse(`${loan.due}T00:00:00Z`) + DAY_MS;
  const daysLate = Math.max(0, Math.ceil((Date.parse(at) - endOfDueDay) / DAY_MS));
  const { perDayCents, capCents } = policy.fees[loan.kind];
  return Math.min(daysLate * perDayCents, capCents);
}
