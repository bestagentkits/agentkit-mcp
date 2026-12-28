export const DAY_MS = 86_400_000;

/** The day of an instant, as YYYY-MM-DD. */
export function dayOf(instant) {
  return new Date(instant).toISOString().slice(0, 10);
}

export function addDays(day, count) {
  return dayOf(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS);
}

/** 0 for Sunday to 6 for Saturday. */
export function weekday(day) {
  return new Date(`${day}T00:00:00Z`).getUTCDay();
}
