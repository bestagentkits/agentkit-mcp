// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultPolicy } from '../src/policy.js';
import { book, desk, openLoan } from './check-helpers.js';

const at = (day) => `${day}T17:00:00Z`;
const items = [book('I1', 'Emma')];
const renew = (counter, id = 'L1') => counter.post(`/loans/${id}/renew`);

async function refused(counter, id) {
  const before = await counter.state();
  const answer = await renew(counter, id);
  assert.equal(answer.status, 409);
  assert.ok(answer.body.error.message.length > 0);
  assert.deepEqual(await counter.state(), before);
}

test('a renewal counts from the due date and is saved, twice at most', async () => {
  const counter = desk(at('2026-03-02'), { items });
  const { body: loan } = await counter.lend('I1', 'M1');
  assert.equal(loan.due, '2026-03-23');
  counter.moveTo(at('2026-03-10'));
  const first = await renew(counter, loan.id);
  assert.equal(first.status, 200);
  assert.equal(first.body.id, loan.id);
  assert.equal(first.body.due, '2026-04-13');
  assert.equal((await renew(counter, loan.id)).body.due, '2026-05-04');
  assert.equal((await counter.state()).loans[0].due, '2026-05-04');
  await refused(counter, loan.id);
});

test('the new due date skips closed days', async () => {
  const policy = { ...defaultPolicy, holidays: ['2026-04-10', '2026-04-11'] };
  const loans = [openLoan('L1', 'I1', 'M1', '2026-03-20')];
  assert.equal((await renew(desk(at('2026-03-10'), { items, loans }, { policy }))).body.due, '2026-04-13');
});

test('a loan from before the update can be renewed on its due day', async () => {
  const counter = desk(at('2026-03-20'), { items, loans: [openLoan('L1', 'I1', 'M1', '2026-03-20')] });
  assert.equal((await renew(counter)).status, 200);
  assert.equal((await renew(counter)).status, 200);
  await refused(counter);
});

test('a late or returned loan is refused', async () => {
  await refused(desk(at('2026-03-21'), { items, loans: [openLoan('L1', 'I1', 'M1', '2026-03-20')] }));
  const returned = { ...openLoan('L1', 'I1', 'M1', '2026-03-20'), returnedAt: '2026-03-03T17:00:00.000Z' };
  await refused(desk(at('2026-03-10'), { items, loans: [returned] }));
});

test('nobody renews while somebody waits for that item', async () => {
  const counter = desk(at('2026-03-10'), {
    items: [...items, book('I2', 'Persuasion')],
    loans: [openLoan('L1', 'I1', 'M1', '2026-03-20'), openLoan('L2', 'I2', 'M1', '2026-03-20')],
  });
  await counter.hold('I1', 'M2');
  await refused(counter);
  assert.equal((await renew(counter, 'L2')).status, 200);
});

test('an unknown loan is a 404 with our error', async () => {
  assert.equal((await renew(desk(at('2026-03-10'), { items }), 'L9')).body.error.code, 'unknown_loan');
});
