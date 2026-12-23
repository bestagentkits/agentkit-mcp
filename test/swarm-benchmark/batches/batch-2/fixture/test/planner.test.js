import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booking, openOffice } from './office.js';

test('two parcels in one direction share a van, and the times add up', async () => {
  const office = openOffice();
  await office.book(
    booking('Near', 10, { window: '08:00-12:00' }),
    booking('Far', 30),
    booking('Tomorrow', 10, { day: '2026-03-03' }),
  );
  const { data, text } = await office.run('plan 2026-03-02');
  assert.deepEqual(data.left, []);
  assert.equal(data.rounds.length, 1);
  assert.equal(data.rounds[0].van, 'red');
  const stop = data.rounds[0].stops[0];
  assert.match(text, new RegExp(`${stop.arrive} {2}${stop.parcel} {2}(Near|Far), [13]0 North Road`));
  assert.ok(stop.leave > stop.arrive);
});

test('a van does not carry more than it can', async () => {
  const office = openOffice();
  await office.book(...['A', 'B', 'C', 'D'].map((name) => booking(name, 10, { kilos: '50' })));
  const { data } = await office.run('plan 2026-03-02');
  assert.deepEqual(
    data.rounds.map(({ van, stops }) => [van, stops.length]),
    [
      ['red', 2],
      ['tan', 1],
    ],
  );
  assert.equal(data.left.length, 1);
});

test('what cannot be reached in time is left', async () => {
  const office = openOffice();
  await office.book(booking('Early', 90, { window: '08:00-09:00' }), booking('Remote', 400));
  assert.deepEqual((await office.run('plan 2026-03-02')).data, { day: '2026-03-02', rounds: [], left: ['P1', 'P2'] });
});
