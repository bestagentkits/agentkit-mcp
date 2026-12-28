// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, cancelled, openOffice, REED } from './check-helpers.js';

/** Goran, Thursdays at 17:00 in the garden room from 1 October 2026. */
const cello = { teacher: 'T2', room: 'R2', instrument: 'cello', from: '2026-10-01', time: '17:00', minutes: 60 };
/** Wilma at the same time, already from 3 September. */
const recorders = {
  ...{ student: 'S2', teacher: 'T3', room: 'R2', instrument: 'recorder', from: '2026-09-03', until: null },
  ...{ time: '17:00', minutes: 60, priceCents: 1500 },
};

/** Books `lesson` next to what is there. Answers the status; a refusal has to have changed nothing. */
async function book(t, existing, lesson) {
  const office = await openOffice(t, { entries: [REED, ...existing] });
  const { status, body } = await office.post('/lessons', lesson);
  if (status === 409) {
    assert.ok(body.error, 'a refusal has a message');
    const { lessons } = (await office.get(`/days/${lesson.from}`)).body;
    assert.ok(!lessons.some(({ instrument }) => instrument === lesson.instrument), 'nothing was booked');
  }
  return status;
}

test('a lesson that starts earlier is refused when the room is needed later', async (t) => {
  assert.equal(await book(t, [booked('L1', cello)], recorders), 409);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, time: '17:45' }), 409);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, until: '2026-10-01' }), 409);
});

test('the same holds for a teacher', async (t) => {
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, room: 'R1', teacher: 'T2' }), 409);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, room: 'R1' }), 201);
});

test('it does not matter how far away the day is', async (t) => {
  const faraway = booked('L1', { ...cello, from: '2028-03-02', until: '2028-03-02' });
  assert.equal(await book(t, [faraway], recorders), 409);
  assert.equal(await book(t, [faraway], { ...recorders, until: '2028-02-24' }), 201);
  // More than thirteen years, and still within the fifteen that the issue names.
  const farther = booked('L1', { ...cello, from: '2040-03-01', until: '2040-03-01' });
  assert.equal(await book(t, [farther], recorders), 409);
  assert.equal(await book(t, [farther], { ...recorders, until: '2040-02-23' }), 201);
});

test('lessons one after the other are fine', async (t) => {
  const ended = booked('L1', { ...cello, from: '2026-01-08', until: '2026-09-02' });
  assert.equal(await book(t, [ended], recorders), 201);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, until: '2026-09-30' }), 201);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, time: '16:00' }), 201);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, time: '18:00' }), 201);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, from: '2026-09-04' }), 201);
});

test('a make-up lesson can have the place of a cancelled one, but only on that day', async (t) => {
  const existing = [booked('L1', cello), cancelled('L1', '2026-10-08')];
  const single = { ...recorders, from: '2026-10-08', until: '2026-10-08' };
  assert.equal(await book(t, existing, single), 201);
  assert.equal(await book(t, existing, { ...single, until: null }), 409);
  assert.equal(await book(t, existing, { ...single, from: '2026-10-01' }), 409);
  assert.equal(await book(t, existing, { ...single, from: '2026-10-15', until: '2026-10-15' }), 409);
});

test('a day in the holidays is no reason to refuse', async (t) => {
  // Thursday 29 October 2026 is in the holidays, 22 October and 5 November are not.
  const inHolidays = booked('L1', { ...cello, from: '2026-10-29', until: '2026-10-29' });
  assert.equal(await book(t, [inHolidays], recorders), 201);
  assert.equal(await book(t, [booked('L1', { ...cello, from: '2026-10-29' })], recorders), 409);
  assert.equal(await book(t, [booked('L1', cello)], { ...recorders, from: '2026-10-29' }), 409);
});

test('what is booked twice already stays and does not block other times', async (t) => {
  const twice = [booked('L1', cello), booked('L2', recorders)];
  const office = await openOffice(t, { entries: [REED, ...twice] });
  assert.equal((await office.get('/days/2026-10-01')).body.lessons.length, 2);
  assert.equal((await office.post('/lessons', { ...recorders, time: '10:00' })).status, 201);
});
