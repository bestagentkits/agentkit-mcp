import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booking, openOffice } from './office.js';

test('a list is booked with a number for each parcel', async () => {
  const office = openOffice();
  const answer = await office.book('# Monday', booking('Ines', 10, { note: 'ring twice' }), '', booking('Otto', 20));
  assert.deepEqual(answer.data, { booked: ['P1', 'P2'] });
  const { data } = await office.run('status P1');
  assert.equal(data.name, 'Ines');
  assert.equal(data.address, '10 North Road');
  assert.equal(data.kilos, 1);
  assert.equal(data.note, 'ring twice');
  assert.equal(data.status, 'booked');
});

test('one wrong line stops the whole list', async () => {
  const office = openOffice();
  for (const wrong of [
    booking('', 10),
    booking('Otto', 10, { day: '2026-02-30' }),
    booking('Otto', 10, { window: '12:00-11:00' }),
    booking('Otto', 10, { window: '' }),
  ]) {
    const answer = await office.book(booking('Ines', 10), wrong);
    assert.equal(answer.ok, false);
    assert.match(answer.error, /^Line 2: /);
  }
  assert.deepEqual(office.events, []);
});
