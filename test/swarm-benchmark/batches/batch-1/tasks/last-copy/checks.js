// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { book, desk, members, openLoan } from './check-helpers.js';

/** A disk that takes a moment for everything and can be full. */
function slowDisk(state) {
  let saved = JSON.stringify({ nextId: 100, items: [], members, loans: [], holds: [], ...state });
  const disk = {
    full: false,
    async load() {
      const read = saved;
      await wait(5);
      return JSON.parse(read);
    },
    async save(next) {
      const written = JSON.stringify(next);
      await wait(5);
      if (disk.full) throw new Error('ENOSPC');
      saved = written;
    },
  };
  return disk;
}

const NOON = '2026-03-02T17:00:00Z';
const statuses = (answers) => answers.map((answer) => answer.status).sort();

test('the last copy goes to one of two members', async () => {
  const backend = slowDisk({ items: [book('I1', 'Metropolis', { kind: 'film' })] });
  const counter = desk(NOON, {}, { backend });
  const answers = await Promise.all([counter.lend('I1', 'M1'), counter.lend('I1', 'M2'), counter.lend('I1', 'M3')]);
  assert.deepEqual(statuses(answers), [201, 409, 409]);
  assert.equal(answers.find((answer) => answer.status === 409).body.error.code, 'no_copy');
  assert.equal((await counter.state()).loans.length, 1);
});

test('changes of every kind at the same time are all kept', async () => {
  const backend = slowDisk({
    items: [book('I1', 'Emma', { copies: 3 }), book('I2', 'Persuasion')],
    loans: [openLoan('L1', 'I1', 'M1', '2026-03-20'), openLoan('L2', 'I2', 'M2', '2026-03-20')],
  });
  const counter = desk(NOON, {}, { backend });
  const answers = await Promise.all([
    counter.giveBack('L1'),
    counter.lend('I1', 'M3'),
    counter.hold('I2', 'M4'),
    counter.lend('I1', 'M4'),
    counter.post('/items', { title: 'Sanditon' }),
    counter.post('/items/import', 'title,author,kind,copies\r\nLady Susan,Jane Austen,book,1\r\n'),
  ]);
  assert.deepEqual(statuses(answers), [200, 201, 201, 201, 201, 201]);
  const state = await counter.state();
  assert.equal(state.loans.length, 4);
  assert.equal(state.loans.filter((loan) => loan.returnedAt).length, 1);
  assert.equal(state.holds.length, 1);
  assert.equal(state.items.length, 4);
  const ids = [...state.loans, ...state.holds, ...state.items].map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('an entry that cannot be saved is an error, is not kept and blocks nobody', async () => {
  const backend = slowDisk({ items: [book('I1', 'Emma')] });
  const counter = desk(NOON, {}, { backend });
  backend.full = true;
  const failed = await Promise.all([counter.lend('I1', 'M1'), counter.lend('I1', 'M2')]);
  assert.deepEqual(statuses(failed), [500, 500]);
  backend.full = false;
  assert.equal((await counter.get('/items')).body.items[0].available, 1);
  assert.equal((await counter.lend('I1', 'M3')).status, 201);
  assert.equal((await counter.state()).loans.length, 1);
});

test('a refused request does not hold up the next one', async () => {
  const counter = desk(NOON, {}, { backend: slowDisk({ items: [book('I1', 'Emma')] }) });
  const answers = await Promise.all([counter.lend('I9', 'M1'), counter.giveBack('L9'), counter.lend('I1', 'M2')]);
  assert.deepEqual(statuses(answers), [201, 404, 404]);
});
