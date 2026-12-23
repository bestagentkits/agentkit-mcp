// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, openOffice, REED } from './check-helpers.js';

// All on Saturday 5 September 2026, in none of the orders that a sheet could have.
const TYPED = ['14:00', '9:30', '19:00', '10:00', '09:15', '9:00', '11:45'];
const ORDERED = ['9:00', '09:15', '9:30', '10:00', '11:45', '14:00', '19:00'];
const saturday = TYPED.map((time, index) =>
  booked(`L${index + 1}`, { student: index % 2 ? 'S2' : 'S1', from: '2026-09-05', time, minutes: 15 }),
);

test('lessons that are booked already are in the order of the day, with the times as typed', async (t) => {
  const office = await openOffice(t, { entries: [REED, ...saturday] });
  const { body } = await office.get('/days/2026-09-05');
  assert.deepEqual(
    body.lessons.map(({ time }) => time),
    ORDERED,
  );
});

test('the page of the family has the same order', async (t) => {
  const office = await openOffice(t, { entries: [REED, ...saturday.map((entry) => ({ ...entry, until: entry.from }))] });
  const { body } = await office.get('/families/F1');
  // A page may name a time more than once, for example in a button.
  assert.deepEqual([...new Set(body.replace(/<[^>]*>/g, ' ').match(/\b\d{1,2}:\d\d\b/g))], ORDERED);
});

test('a new booking keeps the time as it was typed', async (t) => {
  const office = await openOffice(t);
  const lesson = { student: 'S1', teacher: 'T1', room: 'R1', instrument: 'piano', from: '2026-09-05', minutes: 30, priceCents: 3200 };
  for (const time of ['14:00', '9:30', '09:00']) {
    const { status, body } = await office.post('/lessons', { ...lesson, time });
    assert.equal(status, 201);
    assert.equal(body.time, time);
  }
  const { body } = await office.get('/days/2026-09-05');
  assert.deepEqual(
    body.lessons.map(({ time }) => time),
    ['09:00', '9:30', '14:00'],
  );
});
