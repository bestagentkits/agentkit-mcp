// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, openOffice, REED } from './check-helpers.js';

const cello = (id, more = {}) => booked(id, { student: 'S2', instrument: 'cello', priceCents: 1995, ...more });
const amounts = ({ lines }) => lines.map(({ amountCents }) => amountCents);

async function september(office) {
  const { status, body } = await office.post('/invoices', { month: '2026-09' });
  assert.equal(status, 201);
  return body.invoices[0];
}

test('the total is the sum of the lines and the lines stay as they are', async (t) => {
  const office = await openOffice(t, { entries: [REED, cello('L1')] });
  const invoice = await september(office);
  assert.deepEqual(amounts(invoice), [1796, 1796, 1796, 1796]);
  assert.equal(invoice.totalCents, 7184);
  const shown = (await office.get(`/invoices/${invoice.number}`)).body;
  assert.equal(shown.totalCents, 7184);
  assert.equal(shown.openCents, 7184);
});

test('it adds up for other prices and discounts, up and down', async (t) => {
  for (const [priceCents, familyDiscountPercent, line] of [
    [1999, 10, 1799],
    [2001, 10, 1801],
    [1111, 33, 744],
    [3333, 15, 2833],
    [3200, 10, 2880],
  ]) {
    const { defaultSettings } = await import('../src/settings.js');
    const settings = { ...defaultSettings, familyDiscountPercent };
    const entries = [REED, cello('L1', { priceCents }), booked('L2', { time: '10:00' })];
    const invoice = await september(await openOffice(t, { entries, settings }));
    assert.deepEqual(amounts(invoice).toSorted(), [...Array(4).fill(line), ...Array(4).fill(3200)].toSorted());
    assert.equal(invoice.totalCents, 4 * line + 4 * 3200, `${priceCents} with ${familyDiscountPercent}% off`);
  }
});

test('credits come off to the cent, and never below 0', async (t) => {
  const office = await openOffice(t, { entries: [REED, cello('L1')] });
  await september(office);
  for (const date of ['2026-09-07', '2026-09-14']) {
    assert.equal((await office.post('/lessons/L1/cancellations', { date, by: 'family' })).status, 201);
  }
  // Three lessons, on 5, 12 and 19 October; the 26th is in the holidays.
  const [october] = (await office.post('/invoices', { month: '2026-10' })).body.invoices;
  assert.deepEqual(amounts(october), [1796, 1796, 1796]);
  assert.equal(october.totalCents, 1796);

  await office.post('/lessons', {
    ...{ student: 'S1', teacher: 'T2', room: 'R2', instrument: 'flute', time: '10:00', minutes: 30 },
    ...{ from: '2027-02-02', until: '2027-02-02', priceCents: 100 },
  });
  for (const date of ['2026-10-05', '2026-10-12', '2026-10-19']) {
    await office.post('/lessons/L1/cancellations', { date, by: 'school' });
  }
  for (const date of ['2027-02-01', '2027-02-08', '2027-02-15', '2027-02-22']) {
    await office.post('/lessons/L1/cancellations', { date, by: 'school' });
  }
  const [february] = (await office.post('/invoices', { month: '2027-02' })).body.invoices;
  assert.deepEqual(amounts(february), [100]);
  assert.equal(february.totalCents, 0);
});

test('an invoice that was sent keeps its total', async (t) => {
  const lines = ['2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28'].map((date) => ({
    ...{ lesson: 'L1', date, text: 'Tom, cello', amountCents: 1796 },
  }));
  const sent = {
    ...{ type: 'invoice-issued', at: '2026-09-01T11:00:00.000Z', number: 7, family: 'F1', month: '2026-09' },
    ...{ lines, credits: [], totalCents: 7182 },
  };
  const office = await openOffice(t, { entries: [REED, cello('L1'), sent] });
  assert.equal((await office.get('/invoices/7')).body.totalCents, 7182);
  assert.equal((await office.get('/invoices')).body.invoices[0].totalCents, 7182);
  assert.equal((await office.get('/invoices/7')).body.openCents, 7182);
  assert.deepEqual((await office.post('/invoices', { month: '2026-09' })).body.invoices, []);
  assert.equal((await office.post('/invoices', { month: '2026-11' })).body.invoices[0].totalCents, 5 * 1796);
});
