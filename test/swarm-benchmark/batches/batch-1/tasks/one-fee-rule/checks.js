// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultPolicy } from '../src/policy.js';
import { book, desk, openLoan } from './check-helpers.js';

/** The fee on return, on the member page and in the notice for an item due on 20 March. */
async function fees(kind, day, policy = defaultPolicy) {
  const state = {
    items: [book('I1', 'Emma', { kind })],
    loans: [openLoan('L1', 'I1', 'M1', '2026-03-20', kind)],
  };
  const counter = desk(`${day}T17:00:00Z`, state, { policy });
  const amount = (text) => /\$\d+\.\d\d/.exec(text ?? '')?.[0];
  const page = amount((await counter.get('/members/M1')).body);
  const notice = amount((await counter.get('/notices')).body.notices?.[0]?.text);
  return { returned: (await counter.giveBack('L1')).body.feeCents, page, notice };
}

const january = {
  ...defaultPolicy,
  fees: {
    book: { perDayCents: 30, capCents: 1200 },
    film: { perDayCents: 100, capCents: 2000 },
    game: { perDayCents: 50, capCents: 500 },
  },
};

test('a new fee reaches the return, the page and the notice', async () => {
  assert.deepEqual(await fees('book', '2026-03-23', january), { returned: 90, page: '$0.90', notice: '$1.20' });
  assert.deepEqual(await fees('game', '2026-03-23', january), { returned: 150, page: '$1.50', notice: '$2.00' });
});

test('a new cap reaches all three, the notice one day earlier', async () => {
  assert.deepEqual(await fees('game', '2026-03-29', january), { returned: 450, page: '$4.50', notice: '$5.00' });
  assert.deepEqual(await fees('book', '2026-12-01', january), { returned: 1200, page: '$12.00', notice: '$12.00' });
});

test('the amounts of the present policy stay as they are', async () => {
  assert.deepEqual(await fees('book', '2026-03-20'), { returned: 0, page: '$0.00', notice: undefined });
  assert.deepEqual(await fees('book', '2026-03-21'), { returned: 25, page: '$0.25', notice: '$0.50' });
  assert.deepEqual(await fees('film', '2026-04-08'), { returned: 1900, page: '$19.00', notice: '$20.00' });
  assert.deepEqual(await fees('film', '2026-04-20'), { returned: 2000, page: '$20.00', notice: '$20.00' });
});

test('the texts stay as they are', async () => {
  const counter = desk('2026-03-21T17:00:00Z', {
    items: [book('I1', 'Emma')],
    loans: [openLoan('L1', 'I1', 'M1', '2026-03-20')],
  });
  assert.deepEqual((await counter.get('/notices')).body.notices, [
    {
      loanId: 'L1',
      to: 'ada@example.com',
      subject: 'Millbrook Library: "Emma" is overdue',
      text: 'Dear Ada,\n\n"Emma" was due on 2026-03-20. If you bring it back tomorrow, the late fee is $0.50.\n',
    },
  ]);
});
