import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDesk } from './helpers.js';

test('a returned copy is set aside for the member who waits', async () => {
  const desk = openDesk();
  assert.equal((await desk.post('/holds', { itemId: 'I1', memberId: 'M2' })).body.error.code, 'copy_available');
  const loan = await desk.post('/loans', { itemId: 'I1', memberId: 'M1' });
  assert.equal((await desk.post('/holds', { itemId: 'I1', memberId: 'M2' })).status, 201);
  assert.equal((await desk.post('/holds', { itemId: 'I1', memberId: 'M2' })).body.error.code, 'already_waiting');

  await desk.post(`/loans/${loan.body.id}/return`);
  assert.equal((await desk.state()).holds[0].readyUntil, '2026-03-05');
  assert.equal((await desk.post('/loans', { itemId: 'I1', memberId: 'M1' })).body.error.code, 'no_copy');
  assert.equal((await desk.post('/loans', { itemId: 'I1', memberId: 'M2' })).status, 201);
});
