// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { book, desk } from './check-helpers.js';

const NOON = '2026-03-02T17:00:00Z';
const titles = (answer) => answer.body.items.map((item) => item.title);
const shelf = (count) =>
  Array.from({ length: count }, (_, index) => {
    const number = String(count - index).padStart(3, '0');
    return book(`I${number}`, `Volume ${number}`);
  });

test('words are found in title and author, whatever their case, accents and order', async () => {
  const counter = desk(NOON, {
    items: [
      book('I1', 'Au Cafe\u0301', { author: 'Émile Zola' }),
      book('I2', 'Café Society', { author: 'Woody Allen' }),
      book('I3', 'Germinal', { author: 'EMILE ZOLA' }),
      book('I4', 'C++ (and *more*)', { author: null }),
    ],
  });
  assert.deepEqual(titles(await counter.get('/items?q=cafe%20zola')), ['Au Cafe\u0301']);
  assert.deepEqual(titles(await counter.get('/items?q=ZOLA+%C3%A9mile')), ['Au Cafe\u0301', 'Germinal']);
  assert.deepEqual(titles(await counter.get('/items?q=CAF%C3%89')), ['Au Cafe\u0301', 'Café Society']);
  assert.deepEqual(titles(await counter.get('/items?q=(and%20*more*)')), ['C++ (and *more*)']);
  assert.deepEqual((await counter.get('/items?q=dickens')).body, { items: [], nextCursor: null });
});

test('items are sorted by title without case and accents, then by id', async () => {
  const counter = desk(NOON, {
    items: [
      book('I5', 'zebra'),
      book('I3', 'Selected Poems'),
      book('I4', 'Émaux'),
      book('I1', 'selected poems'),
      book('I2', 'Emma'),
      book('I6', 'Apple'),
    ],
  });
  const { body } = await counter.get('/items');
  assert.deepEqual(
    body.items.map((item) => item.id),
    ['I6', 'I4', 'I2', 'I1', 'I3', 'I5'],
  );
  assert.equal(body.items[0].available, 1);
});

test('pages have the asked size, 20 if not asked, and end with null', async () => {
  const counter = desk(NOON, { items: shelf(45) });
  const first = await counter.get('/items');
  assert.equal(first.body.items.length, 20);
  const second = await counter.get(`/items?cursor=${encodeURIComponent(first.body.nextCursor)}`);
  const third = await counter.get(`/items?cursor=${encodeURIComponent(second.body.nextCursor)}`);
  assert.deepEqual(
    [...titles(first), ...titles(second), ...titles(third)],
    shelf(45)
      .map((item) => item.title)
      .sort(),
  );
  assert.equal(third.body.nextCursor, null);
  assert.equal((await counter.get('/items?limit=45')).body.nextCursor, null);
  assert.equal((await counter.get('/items?limit=50')).body.items.length, 45);
});

test('items added in the meantime neither repeat nor hide another', async () => {
  const counter = desk(NOON, { items: [book('I1', 'B'), book('I2', 'D'), book('I3', 'D'), book('I4', 'F')] });
  const seen = [];
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const { body } = await counter.get(`/items?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    seen.push(...body.items.map((item) => item.id));
    cursor = body.nextCursor;
    if (!cursor) break;
    if (page < 2) await counter.post('/items', { title: page === 0 ? 'A' : 'C' });
  }
  assert.deepEqual(seen, ['I1', 'I2', 'I3', 'I4']);
});

test('a search keeps its words from page to page', async () => {
  const counter = desk(NOON, { items: [book('I1', 'Red A'), book('I2', 'Blue B'), book('I3', 'Red C')] });
  const first = await counter.get('/items?q=red&limit=1');
  const second = await counter.get(`/items?q=red&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`);
  assert.deepEqual([...titles(first), ...titles(second)], ['Red A', 'Red C']);
  assert.equal(second.body.nextCursor, null);
});

test('a senseless limit or a foreign cursor is a 400', async () => {
  const counter = desk(NOON, { items: shelf(3) });
  const foreign = ['nonsense', '42', btoa('{}'), btoa('null'), btoa('[1,2]')].map((value) => `cursor=${value}`);
  for (const query of ['limit=0', 'limit=-1', 'limit=51', 'limit=ten', 'limit=2.5', ...foreign]) {
    const answer = await counter.get(`/items?${query}`);
    assert.equal(answer.status, 400, query);
    assert.ok(answer.body.error.message, query);
  }
});
