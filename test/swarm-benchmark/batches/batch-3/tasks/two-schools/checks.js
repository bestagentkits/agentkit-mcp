// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { defaultSettings } from '../src/settings.js';
import { booked, issued, openOffice, REED } from './check-helpers.js';

const other = {
  ...defaultSettings,
  name: 'Harbour Music School',
  holidays: [{ from: '2026-09-14', to: '2026-09-14' }],
  familyDiscountPercent: 50,
};
const tom = { student: 'S2', instrument: 'cello' };
const entries = [REED, booked('L1', tom)];
const lessonsOn = async (office, date) => (await office.get(`/days/${date}`)).body.lessons.length;
const issue = async (office, month) => (await office.post('/invoices', { month })).body.invoices[0];

test('each school keeps its holidays, whichever starts first', async (t) => {
  for (const names of [
    ['ours', 'theirs'],
    ['theirs', 'ours'],
  ]) {
    const offices = {};
    for (const name of names) {
      offices[name] = await openOffice(t, { entries, ...(name === 'theirs' && { settings: other }) });
    }
    for (let round = 0; round < 2; round += 1) {
      assert.equal(await lessonsOn(offices.ours, '2026-09-14'), 1);
      assert.equal(await lessonsOn(offices.theirs, '2026-09-14'), 0);
      assert.equal(await lessonsOn(offices.ours, '2026-10-26'), 0);
      assert.equal(await lessonsOn(offices.theirs, '2026-10-26'), 1);
    }
  }
});

test('each school has its own discount', async (t) => {
  const ours = await openOffice(t, { entries });
  const theirs = await openOffice(t, { entries, settings: other });
  assert.equal((await issue(ours, '2026-09')).totalCents, 4 * 2880);
  assert.equal((await issue(theirs, '2026-09')).totalCents, 3 * 1600);
  assert.equal((await issue(ours, '2026-11')).totalCents, 5 * 2880);
});

test('each school counts its own invoices, also after a restart', async (t) => {
  const sent = issued(41, '2026-08', []);
  let ours = await openOffice(t, { entries: [...entries, sent] });
  const theirs = await openOffice(t, { entries, settings: other });
  const numbers = { ours: [], theirs: [] };
  for (const month of ['2026-09', '2026-10', '2026-11']) {
    numbers.theirs.push((await issue(theirs, month)).number);
    numbers.ours.push((await issue(ours, month)).number);
  }
  ours = await ours.restart();
  numbers.theirs.push((await issue(theirs, '2027-01')).number);
  numbers.ours.push((await issue(ours, '2027-01')).number);
  assert.deepEqual(numbers, { ours: [42, 43, 44, 45], theirs: [1, 2, 3, 4] });
  assert.equal((await ours.get('/invoices/42')).body.month, '2026-09');
  assert.equal((await ours.get('/invoices/1')).status, 404);
});

test('requests to several schools at the same moment do not mix', async (t) => {
  const schools = [];
  for (const [familyDiscountPercent, closedFrom] of [
    [0, '2026-09-07'],
    [10, '2026-09-14'],
    [25, '2026-09-21'],
    [50, '2026-09-28'],
    [75, '2026-09-01'],
  ]) {
    const holidays = [{ from: closedFrom, to: '2026-09-30' }];
    const settings = { ...defaultSettings, familyDiscountPercent, holidays };
    schools.push(await openOffice(t, { entries, settings }));
  }
  const totals = await Promise.all(schools.map(async (office) => (await issue(office, '2026-11')).totalCents));
  assert.deepEqual(totals, [16000, 14400, 12000, 8000, 4000]);
  const days = await Promise.all(schools.map((office) => lessonsOn(office, '2026-09-14')));
  assert.deepEqual(days, [0, 0, 1, 1, 0]);
});

test('a request that arrives slowly keeps to its own school', async (t) => {
  const ours = await openOffice(t, { entries: [...entries, issued(41, '2026-08', [])] });
  const theirs = await openOffice(t, { entries: [...entries, issued(7, '2026-08', [])], settings: other });
  const body = JSON.stringify({ month: '2026-09' });
  const slow = request(`${ours.address}/invoices`, {
    method: 'POST',
    // The server says when it is ready for the body, so it has certainly begun with this request.
    headers: { 'content-type': 'application/json', 'content-length': body.length, expect: '100-continue' },
  });
  const answered = once(slow, 'response');
  slow.flushHeaders();
  await once(slow, 'continue');
  slow.write(body.slice(0, 8));
  assert.equal(await lessonsOn(theirs, '2026-09-21'), 1);
  const { number, totalCents } = await issue(theirs, '2026-09');
  assert.deepEqual({ number, totalCents }, { number: 8, totalCents: 3 * 1600 });
  slow.end(body.slice(8));
  const [response] = await answered;
  const [invoice] = JSON.parse(await text(response)).invoices;
  assert.deepEqual([invoice.number, invoice.lines.length, invoice.totalCents], [42, 4, 4 * 2880]);
});

test('one school alone answers as before', async (t) => {
  const office = await openOffice(t, { entries });
  const invoice = await issue(office, '2026-10');
  assert.partialDeepStrictEqual(invoice, {
    number: 1,
    family: 'F1',
    month: '2026-10',
    lines: ['2026-10-05', '2026-10-12', '2026-10-19'].map((date) => ({
      ...{ lesson: 'L1', date, text: 'Tom, cello', amountCents: 2880 },
    })),
    credits: [],
    totalCents: 8640,
    paidCents: 0,
    openCents: 8640,
  });
  assert.equal(await lessonsOn(office, '2026-12-21'), 0);
  assert.match((await office.get('/families/F1')).body, /Quaver Lane Music School/);
});
