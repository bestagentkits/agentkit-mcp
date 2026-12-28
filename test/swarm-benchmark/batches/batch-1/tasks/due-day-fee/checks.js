// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultPolicy } from '../src/policy.js';
import { book, desk, openLoan } from './check-helpers.js';

async function feeFor(due, returnedAt, policy = defaultPolicy) {
  const at = desk(returnedAt, { items: [book('I1', 'Emma')], loans: [openLoan('L1', 'I1', 'M1', due)] }, { policy });
  return (await at.giveBack('L1')).body.feeCents;
}

test('the due day costs nothing until local midnight, in winter and in summer', async () => {
  assert.equal(await feeFor('2026-01-20', '2026-01-21T01:30:00Z'), 0);
  assert.equal(await feeFor('2026-01-20', '2026-01-21T04:59:00Z'), 0);
  assert.equal(await feeFor('2026-01-20', '2026-01-21T05:01:00Z'), 25);
  assert.equal(await feeFor('2026-07-20', '2026-07-21T03:59:00Z'), 0);
  assert.equal(await feeFor('2026-07-20', '2026-07-21T04:01:00Z'), 25);
});

test('days are counted by the calendar when the clocks change', async () => {
  assert.equal(await feeFor('2026-03-07', '2026-03-09T03:30:00Z'), 25);
  assert.equal(await feeFor('2026-03-07', '2026-03-09T04:30:00Z'), 50);
  assert.equal(await feeFor('2026-10-31', '2026-11-02T04:30:00Z'), 25);
  assert.equal(await feeFor('2026-10-31', '2026-11-02T05:30:00Z'), 50);
});

test('the time zone comes from the policy', async () => {
  const auckland = { ...defaultPolicy, timeZone: 'Pacific/Auckland' };
  assert.equal(await feeFor('2026-01-20', '2026-01-20T10:30:00Z', auckland), 0);
  assert.equal(await feeFor('2026-01-20', '2026-01-20T11:30:00Z', auckland), 25);
});

test('an evening loan starts on the local day', async () => {
  const at = desk('2026-03-03T01:30:00Z', { items: [book('I1', 'Emma', { copies: 2 })] });
  assert.equal((await at.lend('I1', 'M1')).body.due, '2026-03-23');
  at.moveTo('2026-03-02T17:00:00Z');
  assert.equal((await at.lend('I1', 'M2')).body.due, '2026-03-23');
});

test('a very late book still stops at the cap', async () => {
  assert.equal(await feeFor('2026-01-20', '2026-06-20T17:00:00Z'), 1000);
});
