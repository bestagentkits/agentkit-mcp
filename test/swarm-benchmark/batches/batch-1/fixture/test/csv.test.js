import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDesk } from './helpers.js';

test('items are exported and imported', async () => {
  const desk = openDesk();
  const exported = await desk.get('/items.csv');
  assert.equal(exported.type, 'text/csv');
  assert.equal(exported.body, 'title,author,kind,copies\r\nEmma,Jane Austen,book,1\r\n');

  const imported = await desk.post('/items/import', 'author,title,copies,kind\r\nFritz Lang,Metropolis,2,film\r\n');
  assert.equal(imported.status, 201);
  assert.equal((await desk.state()).items[1].title, 'Metropolis');
  assert.equal((await desk.state()).items[1].copies, 2);
});
