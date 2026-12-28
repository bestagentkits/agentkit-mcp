// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { book, desk, openLoan } from './check-helpers.js';

const at = (day) => `${day}T17:00:00Z`;
const available = async (counter) => (await counter.get('/items')).body.items[0].available;

/** One copy per loan, all given back on Monday 2 March, so pickup ends on Thursday 5 March. */
async function returnedOnMonday(copies, waiting) {
  const loans = Array.from({ length: copies }, (_, index) => openLoan(`L${index + 1}`, 'I1', 'M1', '2026-03-20'));
  const items = [book('I1', 'Emma', { copies }), book('I2', 'Persuasion')];
  const counter = desk(at('2026-02-27'), { items, loans });
  for (const member of waiting) assert.equal((await counter.hold('I1', member)).status, 201);
  counter.moveTo(at('2026-03-02'));
  for (const loan of loans) await counter.giveBack(loan.id);
  return counter;
}

test('the copy is kept through the last pickup day and is free after it', async () => {
  const counter = await returnedOnMonday(1, ['M2']);
  counter.moveTo(at('2026-03-05'));
  assert.equal(await available(counter), 0);
  assert.equal((await counter.lend('I1', 'M3')).status, 409);
  counter.moveTo(at('2026-03-06'));
  assert.equal(await available(counter), 1);
  assert.equal((await counter.lend('I1', 'M3')).status, 201);
  assert.equal(await available(counter), 0);
});

test('the next member gets the copy, with open days of their own', async () => {
  const counter = await returnedOnMonday(1, ['M2', 'M3', 'M4']);
  counter.moveTo(at('2026-03-06'));
  assert.equal(await available(counter), 0);
  assert.equal((await counter.lend('I1', 'M2')).status, 409, 'the pickup was missed');
  assert.equal((await counter.lend('I1', 'M4')).status, 409, 'M3 waited longer');
  // Passed on on Friday the 6th, so the three open days are the 7th, 9th and 10th.
  counter.moveTo(at('2026-03-10'));
  assert.equal((await counter.lend('I1', 'M1')).status, 409);
  assert.equal((await counter.lend('I1', 'M3')).status, 201);
});

test('the open days count from the first use after the missed pickup, whatever its answer', async () => {
  const uses = [
    ['a look at the catalogue', 200, (counter) => counter.get('/items')],
    ['a refused loan', 409, (counter) => counter.lend('I1', 'M1')],
    ['a refused hold', 409, (counter) => counter.hold('I1', 'M3')],
    ['a refused return', 409, (counter) => counter.giveBack('L1')],
    ['a loan of another book', 201, (counter) => counter.lend('I2', 'M1')],
  ];
  for (const [name, status, use] of uses) {
    const counter = await returnedOnMonday(1, ['M2', 'M3']);
    counter.moveTo(at('2026-03-06'));
    assert.equal((await use(counter)).status, status, name);
    // The days of M3 were the 7th, 9th and 10th.
    counter.moveTo(at('2026-03-11'));
    assert.equal(await available(counter), 1, name);
    assert.equal((await counter.lend('I1', 'M1')).status, 201, name);
  }
});

test('missing the pickup again and again walks down the list, and rejoining is at the end', async () => {
  const counter = await returnedOnMonday(1, ['M2', 'M3']);
  counter.moveTo(at('2026-03-06'));
  assert.equal((await counter.hold('I1', 'M2')).status, 201);
  counter.moveTo(at('2026-03-20'));
  assert.equal((await counter.lend('I1', 'M3')).status, 409, 'the second pickup was missed');
  assert.equal((await counter.lend('I1', 'M2')).status, 201);
});

test('several pickups that run out together promise each copy once', async () => {
  const counter = await returnedOnMonday(2, ['M2', 'M3', 'M4']);
  counter.moveTo(at('2026-03-20'));
  assert.equal(await available(counter), 1);
  assert.equal((await counter.lend('I1', 'M1')).status, 201);
  assert.equal((await counter.lend('I1', 'M2')).status, 409, 'the other copy is for M4');
  assert.equal((await counter.lend('I1', 'M4')).status, 201);
  assert.equal(await available(counter), 0);
});

test('a hold can be placed again only when no copy is free', async () => {
  const counter = await returnedOnMonday(1, ['M2']);
  counter.moveTo(at('2026-03-06'));
  assert.equal((await counter.hold('I1', 'M2')).body.error?.code, 'copy_available');
});
