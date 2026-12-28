/** Of the school in Quaver Lane. Another school passes its own to createServer. */
export const defaultSettings = {
  name: 'Quaver Lane Music School',
  timeZone: 'Europe/Dublin',
  opens: '9:00',
  closes: '20:00',
  teachers: [
    { id: 'T1', name: 'Ines' },
    { id: 'T2', name: 'Goran' },
    { id: 'T3', name: 'Wilma' },
  ],
  rooms: [
    { id: 'R1', name: 'Attic' },
    { id: 'R2', name: 'Garden room' },
  ],
  /** First and last day of each. */
  holidays: [
    { from: '2026-10-26', to: '2026-10-30' },
    { from: '2026-12-21', to: '2027-01-03' },
  ],
  /** A family gets a credit when it cancels at least this many days before the lesson. */
  cancelDaysAhead: 2,
  /** Off the lessons of every student of a family except the first. */
  familyDiscountPercent: 10,
};
