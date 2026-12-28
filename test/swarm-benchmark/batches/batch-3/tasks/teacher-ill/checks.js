// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, cancelled, issued, joined, openOffice, REED } from './check-helpers.js';

const HALE = joined('F2', 'Hale', { S3: 'Kit' });
const goran = { teacher: 'T2', room: 'R2' };
const entries = [
  REED,
  HALE,
  booked('L1'),
  booked('L2', { student: 'S3', from: '2026-09-09', time: '15:00', instrument: 'flute' }),
  booked('L3', { student: 'S2', time: '17:15' }),
  booked('L4', { student: 'S3', ...goran }),
  booked('L5', { from: '2026-09-18', until: '2026-09-18', time: '10:00' }),
];

async function report(office, from, to, teacher = 'T1') {
  const { status, body } = await office.post(`/teachers/${teacher}/absences`, { from, to });
  assert.equal(status, 201, body.error);
  return body.cancelled;
}
const ids = (list) => list.map(({ lesson, date }) => `${date} ${lesson}`);
const stateOf = async (office, date) =>
  Object.fromEntries((await office.get(`/days/${date}`)).body.lessons.map((lesson) => [lesson.id, lesson.cancelled]));

test('every lesson of the teacher from the first to the last day is cancelled', async (t) => {
  const office = await openOffice(t, { entries, today: '2026-09-13' });
  const list = await report(office, '2026-09-14', '2026-09-18');
  assert.deepEqual(ids(list).toSorted(), ['2026-09-14 L1', '2026-09-14 L3', '2026-09-16 L2', '2026-09-18 L5']);
  assert.deepEqual(
    list.map(({ date }) => date),
    ['2026-09-14', '2026-09-14', '2026-09-16', '2026-09-18'],
  );
  const { lesson, date, time, student, family, email } = list.find((item) => item.lesson === 'L2');
  assert.deepEqual(
    { lesson, date, time, student, family, email },
    { lesson: 'L2', date: '2026-09-16', time: '15:00', student: 'Kit', family: 'Hale', email: 'hale@example.com' },
  );
  assert.deepEqual(await stateOf(office, '2026-09-14'), { L1: true, L3: true, L4: false });
  assert.deepEqual(await stateOf(office, '2026-09-18'), { L5: true });
  assert.deepEqual(await stateOf(office, '2026-09-07'), { L1: false, L3: false, L4: false });
  assert.deepEqual(await stateOf(office, '2026-09-21'), { L1: false, L3: false, L4: false });
});

test('families get a credit also when it is known only on the day or later', async (t) => {
  const billed = issued(1, '2026-09', ['2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28']);
  const office = await openOffice(t, { entries: [REED, booked('L1'), billed], today: '2026-09-14' });
  assert.deepEqual(ids(await report(office, '2026-09-07', '2026-09-14')), ['2026-09-07 L1', '2026-09-14 L1']);
  const [october] = (await office.post('/invoices', { month: '2026-10' })).body.invoices;
  assert.equal(october.totalCents, 3 * 3200 - 2 * 3200);
});

test('what the family had cancelled stays as it was', async (t) => {
  const billed = issued(1, '2026-09', ['2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28']);
  const own = cancelled('L1', '2026-09-14', false);
  const office = await openOffice(t, { entries: [REED, booked('L1'), billed, own], today: '2026-09-14' });
  assert.deepEqual(ids(await report(office, '2026-09-14', '2026-09-21')), ['2026-09-21 L1']);
  const [october] = (await office.post('/invoices', { month: '2026-10' })).body.invoices;
  assert.equal(october.totalCents, 3 * 3200 - 3200, 'no credit for the one that was cancelled too late');
});

test('a longer absence only adds the additional lessons', async (t) => {
  const office = await openOffice(t, { entries, today: '2026-09-13' });
  assert.equal((await report(office, '2026-09-14', '2026-09-18')).length, 4);
  assert.deepEqual(ids(await report(office, '2026-09-14', '2026-09-23')).toSorted(), [
    '2026-09-21 L1',
    '2026-09-21 L3',
    '2026-09-23 L2',
  ]);
  assert.deepEqual(await report(office, '2026-09-14', '2026-09-23'), []);
  assert.deepEqual(await report(office, '2026-09-14', '2026-09-23', 'T3'), []);
});

test('it takes one day and it takes sixty, but not more', async (t) => {
  const office = await openOffice(t, { entries: [REED, booked('L1')] });
  assert.deepEqual(ids(await report(office, '2026-09-07', '2026-09-07')), ['2026-09-07 L1']);
  assert.equal((await office.post('/teachers/T1/absences', { from: '2026-09-08', to: '2026-11-07' })).status, 400);
  // Eight Mondays, one of them in the holidays.
  assert.equal((await report(office, '2026-09-08', '2026-11-06')).length, 7);
});

test('a mistake is refused and cancels nothing', async (t) => {
  const office = await openOffice(t, { entries });
  for (const [teacher, body, status] of [
    ['T1', { from: '2026-09-18', to: '2026-09-14' }, 400],
    ['T1', { from: '2026-09-07' }, 400],
    ['T1', { to: '2026-09-14' }, 400],
    ['T1', { from: '2026-09-07', to: '2026-09-31' }, 400],
    ['T1', { from: 'monday', to: '2026-09-14' }, 400],
    ['T1', { from: '2026-09-07', to: '2027-09-14' }, 400],
    ['T9', { from: '2026-09-07', to: '2026-09-14' }, 404],
  ]) {
    const answer = await office.post(`/teachers/${teacher}/absences`, body);
    assert.equal(answer.status, status, JSON.stringify(body));
    assert.ok(answer.body.error);
  }
  for (const date of ['2026-09-07', '2026-09-14']) {
    assert.deepEqual(await stateOf(office, date), { L1: false, L3: false, L4: false });
  }
});
