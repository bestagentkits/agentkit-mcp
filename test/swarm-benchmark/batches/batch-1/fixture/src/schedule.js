import { addDays, weekday } from './dates.js';

const LONGEST_CLOSURE_DAYS = 366;

/** Open unless the weekday is a closed one or the day is a holiday. */
export function isOpen(day, policy) {
  return !policy.closedWeekdays.includes(weekday(day)) && !policy.holidays.includes(day);
}

/**
 * The day itself when the library is open, otherwise the first open day after it. Throws a
 * RangeError when the library does not open within a year.
 */
export function nextOpenDay(day, policy) {
  let candidate = day;
  for (let tried = 0; tried <= LONGEST_CLOSURE_DAYS; tried += 1) {
    if (isOpen(candidate, policy)) return candidate;
    candidate = addDays(candidate, 1);
  }
  throw new RangeError(`the library does not open within a year of ${day}`);
}

/** When a loan taken on `start` is due: after the loan period, and never on a closed day. */
export function dueDay(start, policy) {
  return nextOpenDay(addDays(start, policy.loanDays), policy);
}

/** The `count`-th open day after `start`. The start itself never counts. */
export function addOpenDays(start, count, policy) {
  let day = start;
  for (let counted = 0; counted < count; counted += 1) day = nextOpenDay(addDays(day, 1), policy);
  return day;
}
