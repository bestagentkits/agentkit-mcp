import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, dayOf, weekday } from '../src/dates.js';

test('days are counted across months and leap days', () => {
  assert.equal(addDays('2026-01-31', 1), '2026-02-01');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
});

test('an instant at noon belongs to its day', () => {
  assert.equal(dayOf('2026-03-02T17:00:00Z'), '2026-03-02');
  assert.equal(weekday('2026-03-01'), 0);
});
