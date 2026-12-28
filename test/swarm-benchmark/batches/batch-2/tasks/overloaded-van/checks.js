// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { line, office, vansOf } from './check-helpers.js';

/** What the program takes a weight for. */
async function weigh(kilos) {
  const at = office();
  await at.book(line('Ines', 10, { kilos }));
  return (await at.status('P1')).kilos;
}

test('a comma and a full stop mean the same', async () => {
  assert.equal(await weigh('12,5'), 12.5);
  assert.equal(await weigh('12.5'), 12.5);
  assert.equal(await weigh('0,75'), 0.75);
  assert.equal(await weigh('300'), 300);
});

test('the unit may be there', async () => {
  for (const typed of ['12.5 kg', '12.5kg', '12,5 kg', '12,5kg', '12,5 KG']) {
    assert.equal(await weigh(typed), 12.5, typed);
  }
  assert.equal(await weigh('12 KG'), 12);
});

test('halves count when a van is filled', async () => {
  const at = office();
  await at.book(...['A', 'B', 'C'].map((name) => line(name, 10, { kilos: '33,5' })));
  const plan = await at.plan();
  assert.deepEqual(
    Object.values(vansOf(plan)).map((parcels) => parcels.length),
    [2, 1],
  );
});

test('anything that is not a weight above zero stops the list and names the line', async () => {
  for (const kilos of ['heavy', '', '0', '0,0', '0 kg', '-3', '-2,5', '3 boxes', '3 kg each', 'kg', '12,5 lb', '-']) {
    const message = await office().refused(['book'], [line('Good', 10), line('Bad', 10, { kilos })].join('\n'));
    assert.match(message, /\b2\b/, `"${kilos}": the message names the line`);
  }
});
