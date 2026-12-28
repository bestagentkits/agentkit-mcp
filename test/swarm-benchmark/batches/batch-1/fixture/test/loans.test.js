import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDesk } from './helpers.js';

test('a loan is due after the loan period and frees the copy when it comes back', async () => {
  const desk = openDesk();
  const loan = await desk.post('/loans', { itemId: 'I1', memberId: 'M1' });
  assert.equal(loan.status, 201);
  assert.equal(loan.body.due, '2026-03-23');
  assert.equal((await desk.post('/loans', { itemId: 'I1', memberId: 'M2' })).body.error.code, 'no_copy');

  desk.moveTo('2026-03-20');
  const returned = await desk.post(`/loans/${loan.body.id}/return`);
  assert.equal(returned.body.feeCents, 0);
  assert.equal((await desk.get('/items')).body.items[0].available, 1);
  assert.equal((await desk.post(`/loans/${loan.body.id}/return`)).status, 409);
});

test('a late book costs a fee for each day, up to the cap', async () => {
  for (const [day, fee] of [
    ['2026-03-26', 75],
    ['2026-07-02', 1000],
  ]) {
    const desk = openDesk();
    const loan = await desk.post('/loans', { itemId: 'I1', memberId: 'M1' });
    desk.moveTo(day);
    assert.equal((await desk.post(`/loans/${loan.body.id}/return`)).body.feeCents, fee);
  }
});

test('unknown items, members and loans are refused', async () => {
  const desk = openDesk();
  assert.equal((await desk.post('/loans', { itemId: 'I9', memberId: 'M1' })).status, 404);
  assert.equal((await desk.post('/loans', { itemId: 'I1', memberId: 'M9' })).status, 404);
  assert.equal((await desk.post('/loans/L9/return')).status, 404);
});
