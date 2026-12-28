import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mia, openOffice } from './office.js';

test('the page of a family shows the coming lessons and the open invoices', async (t) => {
  const office = await openOffice(t);
  await office.post('/lessons', mia);
  await office.post('/lessons/L1/cancellations', { date: '2026-09-14', by: 'family' });
  await office.post('/invoices', { month: '2026-09' });
  const { status, body } = await office.get('/families/F1');
  assert.equal(status, 200);
  assert.match(body, /<h1>Reed<\/h1>/);
  assert.match(body, /2026-09-07[^]*?16:30[^]*?Mia[^]*?piano/);
  assert.match(body, /2026-09-14[^]*?cancelled/);
  assert.match(body, /2026-09-28/);
  assert.doesNotMatch(body, /2026-10-05/);
  assert.match(body, /Invoice \d+ for 2026-09: €96\.00/);
});

test('names show up as they were typed', async (t) => {
  const office = await openOffice(t);
  await office.post('/families', { name: 'O\'Neil & "Sons" <b>', email: 'oneil@example.com', students: ['Kit'] });
  assert.match((await office.get('/families/F2')).body, /<h1>O&#39;Neil &amp; &quot;Sons&quot; &lt;b&gt;<\/h1>/);
});
