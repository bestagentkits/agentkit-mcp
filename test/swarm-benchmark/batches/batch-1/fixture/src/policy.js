/** What the library decides. Weekdays count from Sunday, 0. */
export const defaultPolicy = {
  name: 'Millbrook Library',
  timeZone: 'America/Toronto',
  loanDays: 21,
  pickupOpenDays: 3,
  closedWeekdays: [0],
  holidays: ['2026-04-03', '2026-05-18', '2026-07-01', '2026-12-25', '2026-12-26'],
  fees: {
    book: { perDayCents: 25, capCents: 1000 },
    film: { perDayCents: 100, capCents: 2000 },
  },
};
