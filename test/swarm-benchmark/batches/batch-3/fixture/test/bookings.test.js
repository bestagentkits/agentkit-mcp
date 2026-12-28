import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mia, openOffice } from './office.js';

test('a lesson takes place every week until it ends, but not in the holidays', async (t) => {
  const office = await openOffice(t);
  const { status, body } = await office.post('/lessons', { ...mia, until: '2026-11-09' });
  assert.equal(status, 201);
  assert.equal(body.id, 'L1');
  for (const [day, count] of [
    ['2026-08-31', 0],
    ['2026-09-07', 1],
    ['2026-09-08', 0],
    ['2026-10-19', 1],
    ['2026-10-26', 0],
    ['2026-11-09', 1],
    ['2026-11-16', 0],
  ]) {
    assert.equal((await office.get(`/days/${day}`)).body.lessons.length, count, day);
  }
});

test('the sheet of a day shows names', async (t) => {
  const office = await openOffice(t);
  await office.post('/lessons', mia);
  assert.partialDeepStrictEqual((await office.get('/days/2026-09-14')).body, {
    date: '2026-09-14',
    lessons: [
      {
        id: 'L1',
        time: '16:30',
        minutes: 45,
        student: 'Mia',
        teacher: 'Ines',
        room: 'Attic',
        instrument: 'piano',
        cancelled: false,
      },
    ],
  });
});

test('a room and a teacher can only be in one lesson at a time', async (t) => {
  const office = await openOffice(t);
  await office.post('/lessons', mia);
  const tom = { ...mia, student: 'S2', teacher: 'T2', instrument: 'cello', time: '17:00' };
  assert.equal((await office.post('/lessons', tom)).status, 409);
  assert.equal((await office.post('/lessons', { ...tom, teacher: 'T1', room: 'R2' })).status, 409);
  assert.equal((await office.post('/lessons', { ...tom, room: 'R2' })).status, 201);
  assert.equal((await office.post('/lessons', { ...tom, time: '17:15' })).status, 409);
  assert.equal((await office.post('/lessons', { ...tom, teacher: 'T3', time: '17:15' })).status, 201);
});

test('a family that cancels in time gets a credit', async (t) => {
  const office = await openOffice(t, '2026-09-12');
  await office.post('/lessons', mia);
  const cancel = (date, by) => office.post('/lessons/L1/cancellations', { date, by });
  assert.equal((await cancel('2026-09-14', 'family')).body.credited, true);
  assert.equal((await cancel('2026-09-14', 'family')).status, 409);
  assert.equal((await cancel('2026-09-15', 'family')).status, 400);
  office.moveTo('2026-09-20');
  assert.equal((await cancel('2026-09-21', 'family')).body.credited, false);
  office.moveTo('2026-09-28');
  assert.equal((await cancel('2026-09-28', 'school')).body.credited, true);
  assert.equal((await office.get('/days/2026-09-14')).body.lessons[0].cancelled, true);
});

test('a request that makes no sense says why', async (t) => {
  const office = await openOffice(t);
  for (const [changes, status] of [
    [{ student: 'S9' }, 404],
    [{ from: '2026-02-30' }, 400],
    [{ until: '2026-09-01' }, 400],
    [{ time: '19:30' }, 400],
    [{ minutes: 0 }, 400],
  ]) {
    const answer = await office.post('/lessons', { ...mia, ...changes });
    assert.equal(answer.status, status);
    assert.ok(answer.body.error);
  }
  assert.equal((await office.get('/days/tomorrow')).status, 400);
  assert.equal((await office.get('/nowhere')).status, 404);
});
