// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, line, office, settings, vansOf } from './check-helpers.js';

const FULL = 100;

test('a window that begins before ten is booked with and without the zero', async () => {
  const at = office();
  const windows = ['9:00-11:00', '09:00-11:00', '8:15-9:45', '08:15-9:45', '9:59-10:00'];
  const { data } = await at.book(...windows.map((window) => line('Bakery', 10, { window })));
  assert.equal(data.booked.length, windows.length);
});

test('a window that ends too early or lasts no time is refused', async () => {
  for (const window of ['11:00-9:00', '10:00-9:30', '9:30-9:00', '9:00-09:00', '09:00-9:00', '12:00-12:00']) {
    const message = await office().refused(['book'], [line('Good', 10), line('Bad', 10, { window })].join('\n'));
    assert.match(message, /\b2\b/, `${window}: the message names the line`);
  }
});

test('what is not a time of the day is refused', async () => {
  for (const window of ['13:00-25:00', '9:75-11:00', '09:00-10:60', '9.30-11:00', '09:000-11:00', 'nine-ten', '08:00-noon']) {
    const message = await office().refused(['book'], [line('Good', 10), line('Bad', 10, { window })].join('\n'));
    assert.match(message, /\b2\b/, `${window}: the message names the line`);
  }
});

test('the window that ends first gets the last place, however it was typed', async () => {
  const oneVan = { ...settings, vans: [{ name: 'red', kilos: FULL }] };
  for (const [early, late] of [
    ['8:00-9:30', '8:00-10:30'],
    ['08:00-9:30', '08:00-10:30'],
    ['8:00-09:30', '8:00-9:45'],
    ['8:00-9:30', '08:00-09:45'],
  ]) {
    const at = office([], { settings: oneVan });
    await at.book(
      line('Later', 10, { window: late, kilos: `${FULL}` }),
      line('Bakery', 10, { window: early, kilos: `${FULL}` }),
    );
    const plan = await at.plan();
    assert.deepEqual([vansOf(plan), plan.left], [{ red: ['P2'] }, ['P1']], `${early} before ${late}`);
  }
});

test('bookings that are in the journal already are planned right as well', async () => {
  const events = [
    booked('P1', 'Later', 10, { until: '10:30', kilos: FULL }),
    booked('P2', 'Other', 10, { until: '11:00', kilos: FULL }),
    booked('P3', 'Bakery', 10, { from: '8:00', until: '9:30', kilos: FULL }),
  ];
  const at = office(events);
  const plan = await at.plan();
  assert.deepEqual(plan.left, ['P2']);
  assert.deepEqual(Object.values(vansOf(plan)).flat().sort(), ['P1', 'P3']);
  assert.deepEqual(at.events().slice(0, 3), events, 'the bookings in the journal stay as they are');
});
