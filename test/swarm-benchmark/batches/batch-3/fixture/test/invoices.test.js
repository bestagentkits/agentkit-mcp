import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mia, openOffice } from './office.js';

test('a family gets one invoice a month with a line for each lesson', async (t) => {
  const office = await openOffice(t);
  await office.post('/lessons', mia);
  await office.post('/lessons', { ...mia, student: 'S2', room: 'R2', teacher: 'T2', instrument: 'cello', from: '2026-09-28' });
  const { status, body } = await office.post('/invoices', { month: '2026-09' });
  assert.equal(status, 201);
  assert.equal(body.invoices.length, 1);
  const [invoice] = body.invoices;
  assert.equal(invoice.family, 'F1');
  assert.equal(invoice.lines.length, 5);
  assert.partialDeepStrictEqual(invoice.lines.find(({ lesson }) => lesson === 'L2'), { lesson: 'L2', date: '2026-09-28', text: 'Tom, cello', amountCents: 2880 });
  assert.equal(invoice.totalCents, 4 * 3200 + 2880);
  assert.deepEqual((await office.post('/invoices', { month: '2026-09' })).body.invoices, []);
  assert.equal((await office.get('/invoices?month=2026-09')).body.invoices.length, 1);
  assert.equal((await office.get('/invoices?month=2026-10')).body.invoices.length, 0);
});

test('a cancelled lesson is not billed, or credited when it was billed before', async (t) => {
  const office = await openOffice(t);
  await office.post('/lessons', mia);
  await office.post('/lessons/L1/cancellations', { date: '2026-09-07', by: 'family' });
  const [september] = (await office.post('/invoices', { month: '2026-09' })).body.invoices;
  assert.equal(september.totalCents, 3 * 3200);
  await office.post('/lessons/L1/cancellations', { date: '2026-09-21', by: 'family' });
  const [november] = (await office.post('/invoices', { month: '2026-11' })).body.invoices;
  assert.partialDeepStrictEqual(november.credits, [{ lesson: 'L1', date: '2026-09-21', amountCents: 3200 }]);
  assert.equal(november.totalCents, 4 * 3200);
  const [december] = (await office.post('/invoices', { month: '2026-12' })).body.invoices;
  assert.deepEqual(december.credits, []);
});

test('payments are taken off what is open', async (t) => {
  const office = await openOffice(t);
  await office.post('/lessons', { ...mia, until: mia.from });
  const [{ number }] = (await office.post('/invoices', { month: '2026-09' })).body.invoices;
  await office.post(`/invoices/${number}/payments`, { amountCents: 1200 });
  const { body } = await office.get(`/invoices/${number}`);
  assert.equal(body.paidCents, 1200);
  assert.equal(body.openCents, 2000);
  assert.equal((await office.post(`/invoices/${number}/payments`, { amountCents: 0.5 })).status, 400);
  assert.equal((await office.get('/invoices/99')).status, 404);
});
