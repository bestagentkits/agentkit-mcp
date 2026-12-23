// HIDDEN music-school check: never show this file to an agent under test.
import { createServer } from '../src/server.js';
import { memoryJournal } from '../src/store.js';

// Entries of the journal as the version before any of the changes wrote them.

export const joined = (id, name, students, at = '2026-08-01T10:00:00.000Z') => ({
  type: 'family-joined',
  at,
  id,
  name,
  email: `${name.toLowerCase()}@example.com`,
  students: Object.entries(students).map(([student, first]) => ({ id: student, name: first })),
});

/** A weekly piano lesson of S1 with T1 in R1, on Mondays from 7 September 2026 unless `more` says otherwise. */
export const booked = (id, more = {}) => ({
  type: 'lesson-booked',
  at: '2026-08-02T10:00:00.000Z',
  id,
  student: 'S1',
  teacher: 'T1',
  room: 'R1',
  instrument: 'piano',
  from: '2026-09-07',
  until: null,
  time: '16:30',
  minutes: 45,
  priceCents: 3200,
  ...more,
});

export const cancelled = (lesson, date, credited = true, by = 'family') => ({
  type: 'lesson-cancelled',
  at: '2026-09-01T10:00:00.000Z',
  lesson,
  date,
  by,
  credited,
});

/** An invoice with a line for each date, all of the same lesson and price. */
export const issued = (number, month, dates, more = {}) => ({
  type: 'invoice-issued',
  at: `${month}-01T11:00:00.000Z`,
  number,
  family: 'F1',
  month,
  lines: dates.map((date) => ({ lesson: 'L1', date, text: 'Mia, piano', amountCents: 3200 })),
  credits: [],
  totalCents: dates.length * 3200,
  ...more,
});

export const REED = joined('F1', 'Reed', { S1: 'Mia', S2: 'Tom' });

/** Starts an office for the test `t`. It is noon in UTC on `today`. The other options go to createServer. */
export async function openOffice(t, { entries = [REED], today = '2026-09-01', ...options } = {}) {
  let now = new Date(`${today}T12:00:00Z`);
  const journal = options.journal ?? memoryJournal(structuredClone(entries));
  const server = createServer({ clock: () => new Date(now), ...options, journal });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = `http://127.0.0.1:${server.address().port}`;

  /** What a browser would send back. */
  const cookies = new Map();

  /** Like fetch, but never follows a redirect, keeps cookies, and with the parsed body. */
  async function ask(path, init) {
    const response = await fetch(new URL(path, address), {
      ...{ redirect: 'manual', ...init },
      headers: { ...init?.headers, ...(cookies.size && { cookie: [...cookies.values()].join('; ') }) },
    });
    for (const line of response.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(';');
      const name = pair.split('=')[0].trim();
      const isGone = attributes.some((attribute) => /^\s*(max-age=(0|-\d+)|expires=.*\b1970\b.*)$/i.test(attribute));
      if (isGone) cookies.delete(name);
      else cookies.set(name, pair);
    }
    const raw = await response.text();
    const type = response.headers.get('content-type') ?? '';
    return {
      status: response.status,
      type,
      location: response.headers.get('location'),
      body: type.startsWith('application/json') ? JSON.parse(raw) : raw,
    };
  }

  return {
    address,
    ask,
    get: (path) => ask(path),
    post: (path, body) =>
      ask(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    moveTo: (day) => {
      now = new Date(`${day}T12:00:00Z`);
    },
    /** The same journal, read again by a program that has just started. */
    restart: (more = {}) => openOffice(t, { ...options, today, ...more, entries: journal.entries }),
  };
}
