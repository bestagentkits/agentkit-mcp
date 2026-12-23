import { addItem } from './catalog.js';

export function toCsv(columns, rows) {
  return [columns, ...rows].map((row) => `${row.join(',')}\r\n`).join('');
}

export function parseCsv(text) {
  return text
    .split('\r\n')
    .filter((line) => line !== '')
    .map((line) => line.split(','));
}

const ITEM_COLUMNS = ['title', 'author', 'kind', 'copies'];

export function exportItems(state) {
  return toCsv(
    ITEM_COLUMNS,
    state.items.map((item) => ITEM_COLUMNS.map((column) => item[column])),
  );
}

/** Adds every row as a new item. The first row names the columns, in any order. */
export function importItems(state, text, policy) {
  const [columns = [], ...rows] = parseCsv(text);
  return rows.map((row) => {
    const item = Object.fromEntries(columns.map((column, index) => [column, row[index]]));
    return addItem(state, { ...item, copies: Number(item.copies) }, policy);
  });
}
