// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, cancelled, issued, joined, openOffice, REED } from './check-helpers.js';

const SEPTEMBER = ['2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28'];
const single = (id, date, more = {}) => booked(id, { from: date, until: date, ...more });

/** Total of the invoice of family F1 for the month, or null when there is none. */
async function total(office, month, family = 'F1') {
  const { status, body } = await office.post('/invoices', { month });
  assert.equal(status, 201);
  return body.invoices.find((invoice) => invoice.family === family)?.totalCents ?? null;
}

const lessons = [
  booked('L1', { until: '2026-09-28' }),
  single('L2', '2026-10-05'),
  ...['2026-11-02', '2026-11-09'].map((date, index) => single(`L${index + 3}`, date)),
  ...['2027-01-04', '2027-01-11'].map((date, index) => single(`L${index + 5}`, date)),
  ...['2027-02-01', '2027-02-08'].map((date, index) => single(`L${index + 7}`, date)),
];

test('a credit is used up over several invoices, also after a restart', async (t) => {
  let office = await openOffice(t, { entries: [REED, ...lessons] });
  assert.equal(await total(office, '2026-09'), 12800);
  for (const date of SEPTEMBER) await office.post('/lessons/L1/cancellations', { date, by: 'family' });
  assert.equal(await total(office, '2026-10'), 0, '128.00 of credit and 32.00 to pay, 96.00 left');
  office = await office.restart();
  assert.equal(await total(office, '2026-11'), 0, '64.00 to pay, 32.00 left');
  assert.ok([0, null].includes(await total(office, '2026-12')), 'no lessons in December');
  office = await office.restart();
  assert.equal(await total(office, '2027-01'), 3200, '64.00 to pay and 32.00 of credit');
  assert.equal(await total(office, '2027-02'), 6400, 'nothing is left');
});

test('a month without lessons right after the cancellation does not lose the credit', async (t) => {
  const office = await openOffice(t, { entries: [REED, booked('L1', { until: '2026-09-28' }), single('L2', '2027-01-04')] });
  await total(office, '2026-09');
  await office.post('/lessons/L1/cancellations', { date: '2026-09-07', by: 'family' });
  assert.ok([0, null].includes(await total(office, '2026-10')));
  assert.ok([0, null].includes(await total(office, '2026-11')));
  assert.equal(await total(office, '2027-01'), 0);
});

test('a new credit is added to what is left, and each counts once', async (t) => {
  const office = await openOffice(t, { entries: [REED, ...lessons] });
  await total(office, '2026-09');
  await office.post('/lessons/L1/cancellations', { date: '2026-09-07', by: 'family' });
  await office.post('/lessons/L1/cancellations', { date: '2026-09-14', by: 'family' });
  assert.equal(await total(office, '2026-10'), 0, '32.00 left');
  await office.post('/lessons/L2/cancellations', { date: '2026-10-05', by: 'family' });
  assert.equal(await total(office, '2026-11'), 0, 'again 32.00 and 32.00 of 64.00');
  assert.equal(await total(office, '2027-01'), 6400);
});

const lost = [
  issued(1, '2026-09', SEPTEMBER),
  ...SEPTEMBER.map((date) => cancelled('L1', date)),
  issued(2, '2026-10', ['2026-10-05'], {
    lines: [{ lesson: 'L2', date: '2026-10-05', text: 'Mia, piano', amountCents: 3200 }],
    credits: SEPTEMBER.map((date) => ({ lesson: 'L1', date, amountCents: 3200 })),
    totalCents: 0,
  }),
];

test('what was lost on an invoice that was sent comes off the next one', async (t) => {
  const office = await openOffice(t, { entries: [REED, ...lessons, ...lost] });
  assert.equal(await total(office, '2026-11'), 0);
  assert.equal(await total(office, '2027-01'), 3200);
  assert.equal(await total(office, '2027-02'), 6400);
  assert.equal((await office.get('/invoices/2')).body.totalCents, 0, 'what was sent stays');
});

test('it also comes back when a full invoice was sent in between', async (t) => {
  const november = issued(3, '2026-11', [], {
    lines: [
      { lesson: 'L3', date: '2026-11-02', text: 'Mia, piano', amountCents: 3200 },
      { lesson: 'L4', date: '2026-11-09', text: 'Mia, piano', amountCents: 3200 },
    ],
    totalCents: 6400,
  });
  let office = await openOffice(t, { entries: [REED, ...lessons, ...lost, november] });
  assert.equal(await total(office, '2027-01'), 0, '96.00 of credit and 64.00 to pay');
  office = await office.restart();
  assert.equal(await total(office, '2027-02'), 3200);
  assert.equal((await office.get('/invoices/3')).body.totalCents, 6400, 'what was sent stays');
  assert.equal((await office.get('/invoices/3')).body.openCents, 6400);
});

test('it stays with the family', async (t) => {
  const other = joined('F2', 'Hale', { S3: 'Kit' });
  const kit = single('L9', '2026-11-03', { student: 'S3', teacher: 'T2', room: 'R2' });
  const office = await openOffice(t, { entries: [REED, other, ...lessons, kit, ...lost] });
  assert.equal(await total(office, '2026-11', 'F2'), 3200);
});
