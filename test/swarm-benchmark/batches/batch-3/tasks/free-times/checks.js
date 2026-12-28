// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultSettings } from '../src/settings.js';
import { booked, cancelled, openOffice, REED } from './check-helpers.js';

const at = (id, time, minutes, more = {}) => booked(id, { time, minutes, ...more });

async function free(office, query, teacher = 'T1') {
  const { status, body } = await office.get(`/teachers/${teacher}/free?${query}`);
  assert.equal(status, 200, query);
  return body.free.map(({ from, to }) => `${from}-${to}`);
}

test('it finds every stretch between opening and closing, as long as it can be', async (t) => {
  const entries = [REED, at('L1', '16:30', 45), at('L2', '9:30', 60), at('L3', '12:00', 30), at('L4', '12:30', 30)];
  const office = await openOffice(t, { entries });
  const monday = ['10:30-12:00', '13:00-16:30', '17:15-20:00'];
  assert.deepEqual(await free(office, 'date=2026-09-14&minutes=30'), ['09:00-09:30', ...monday]);
  assert.deepEqual(await free(office, 'date=2026-09-14'), ['09:00-09:30', ...monday], '30 minutes if missing');
  assert.deepEqual(await free(office, 'date=2026-09-14&minutes=31'), monday);
  assert.deepEqual(await free(office, 'date=2026-09-14&minutes=165'), ['13:00-16:30', '17:15-20:00']);
  assert.deepEqual(await free(office, 'date=2026-09-14&minutes=211'), []);
  assert.deepEqual(await free(office, 'date=2026-09-15&minutes=30'), ['09:00-20:00']);
  assert.deepEqual(await free(office, 'date=2026-08-31&minutes=30'), ['09:00-20:00'], 'a day in the past');
});

test('a day that is full to the edges has nothing at the edges', async (t) => {
  const entries = [REED, at('L1', '09:00', 60), at('L2', '19:00', 60)];
  assert.deepEqual(await free(await openOffice(t, { entries }), 'date=2026-09-07&minutes=5'), ['10:00-19:00']);
});

test('only the lessons of this teacher count, and only those that take place', async (t) => {
  const other = { teacher: 'T2', room: 'R2' };
  const entries = [REED, at('L1', '10:00', 60), at('L2', '12:00', 60, other), cancelled('L1', '2026-09-14', false)];
  const office = await openOffice(t, { entries });
  assert.deepEqual(await free(office, 'date=2026-09-14'), ['09:00-20:00']);
  assert.deepEqual(await free(office, 'date=2026-09-21'), ['09:00-10:00', '11:00-20:00']);
  assert.deepEqual(await free(office, 'date=2026-09-21', 'T2'), ['09:00-12:00', '13:00-20:00']);
  assert.deepEqual(await free(office, 'date=2026-09-21', 'T3'), ['09:00-20:00']);
  assert.deepEqual(await free(office, 'date=2026-10-26'), [], 'nobody has time in the holidays');
  assert.deepEqual(await free(office, 'date=2026-10-27', 'T3'), []);
});

test('lessons that overlap or contain each other are no trouble', async (t) => {
  const entries = [REED, at('L1', '10:00', 180), at('L2', '10:30', 30), at('L3', '12:30', 60), at('L4', '15:00', 60)];
  const office = await openOffice(t, { entries });
  assert.deepEqual(await free(office, 'date=2026-09-07&minutes=5'), ['09:00-10:00', '13:30-15:00', '16:00-20:00']);
});

test('another school has other hours', async (t) => {
  const settings = { ...defaultSettings, opens: '8:15', closes: '12:05' };
  const office = await openOffice(t, { entries: [REED, at('L1', '9:05', 30)], settings });
  assert.deepEqual(await free(office, 'date=2026-09-07&minutes=10'), ['08:15-09:05', '09:35-12:05']);
});

test('a question that makes no sense is refused', async (t) => {
  const office = await openOffice(t);
  const bad = ['minutes=30', 'date=2026-02-30', 'date=monday', 'date=', ...['0', '-5', '1.5', 'x'].map((m) => `date=2026-09-07&minutes=${m}`)];
  for (const query of bad) {
    const { status, body } = await office.get(`/teachers/T1/free?${query}`);
    assert.equal(status, 400, query);
    assert.ok(body.error);
  }
  const unknown = await office.get('/teachers/T9/free?date=2026-09-07');
  assert.equal(unknown.status, 404);
  assert.ok(unknown.body.error);
});
