// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { book, desk } from './check-helpers.js';

const NOON = '2026-03-02T17:00:00Z';
const HEAD = 'title,author,kind,copies\r\n';
const fields = (items) => items.map(({ title, author, kind, copies }) => ({ title, author, kind, copies }));

test('fields with commas, quotes and line breaks are quoted, others are not', async () => {
  const at = desk(NOON, {
    items: [
      book('I1', 'Eats, Shoots & Leaves', { author: 'Lynne Truss' }),
      book('I2', 'The "Burbs"', { author: 'Joe Dante', kind: 'film' }),
      book('I3', 'Two\nLines', { author: 'A\r\nB' }),
      book('I4', "Plain; it's fine"),
    ],
  });
  assert.equal(
    (await at.get('/items.csv')).body,
    `${HEAD}"Eats, Shoots & Leaves",Lynne Truss,book,1\r\n"The ""Burbs""",Joe Dante,film,1\r\n"Two\nLines","A\r\nB",book,1\r\nPlain; it's fine,Jane Austen,book,1\r\n`,
  );
});

test('a missing author is an empty field', async () => {
  const at = desk(NOON, {
    items: [book('I1', 'Beowulf', { author: undefined }), book('I2', 'Edda', { author: null })],
  });
  assert.equal((await at.get('/items.csv')).body, `${HEAD}Beowulf,,book,1\r\nEdda,,book,1\r\n`);
});

test('an export can be imported again', async () => {
  const items = [
    book('I1', 'Eats, Shoots & Leaves'),
    book('I2', '"Quoted"', { kind: 'film', copies: 3 }),
    book('I3', 'Two\r\nLines, "really"', { author: '' }),
    book('I4', '"'),
  ];
  const { body } = await desk(NOON, { items }).get('/items.csv');
  const other = desk(NOON);
  assert.equal((await other.post('/items/import', body)).status, 201);
  assert.deepEqual(fields((await other.state()).items), fields(items));
});

test('files saved by a spreadsheet are imported', async () => {
  const at = desk(NOON);
  const file = 'title,author,kind,copies\n"Emma","Jane Austen","book","2"\n"A ""B"", C",,film,1';
  assert.equal((await at.post('/items/import', file)).status, 201);
  assert.deepEqual(fields((await at.state()).items), [
    { title: 'Emma', author: 'Jane Austen', kind: 'book', copies: 2 },
    { title: 'A "B", C', author: '', kind: 'film', copies: 1 },
  ]);
});
