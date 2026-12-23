import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booking, openOffice } from './office.js';

const scan = (type, at, more) => JSON.stringify({ type, at, parcel: 'P1', ...more });

test('a scan says what became of a parcel', async () => {
  const office = openOffice();
  await office.book(booking('Ines', 10));
  await office.run('plan 2026-03-02');
  await office.run('scan', scan('missed', '2026-03-02T08:12:00', { reason: 'nobody home' }));
  assert.equal((await office.run('show 2026-03-02')).data.rounds[0].stops[0].status, 'missed');
  assert.equal((await office.run('status P1')).data.visits, 1);
  assert.deepEqual((await office.run('plan 2026-03-03')).data.rounds[0].stops, [
    { parcel: 'P1', arrive: '08:10', leave: '08:15' },
  ]);
  await office.run('scan', scan('delivered', '2026-03-03T08:12:00', { signedBy: 'I. Orr' }));
  const { data } = await office.run('status P1');
  assert.equal(data.status, 'delivered');
  assert.equal(data.signedBy, 'I. Orr');
  assert.deepEqual((await office.run('plan 2026-03-04')).data.rounds, []);
});

test('the third visit without success sends a parcel back', async () => {
  const office = openOffice();
  await office.book(booking('Ines', 10));
  for (const day of ['02', '03', '04']) await office.run('scan', scan('missed', `2026-03-${day}T08:12:00`));
  assert.equal((await office.run('status P1')).data.status, 'returned');
});

test('the sheet has the stops of one van', async () => {
  const office = openOffice();
  await office.book(booking('Ines <Orr>', 10));
  await office.run('plan 2026-03-02');
  const { text } = await office.run('sheet 2026-03-02 red');
  assert.match(text, /08:10/);
  assert.match(text, /Ines &lt;Orr&gt;/);
  assert.doesNotMatch((await office.run('sheet 2026-03-02 tan')).text, /Ines/);
});

test('what makes no sense is refused with a message', async () => {
  const office = openOffice();
  await office.book(booking('Ines', 10));
  await office.run('plan 2026-03-02');
  for (const [command, input] of [
    ['dance'],
    ['plan someday'],
    ['show 2026-03-09'],
    ['sheet 2026-03-02 pink'],
    ['status P9'],
    ['scan', 'hello'],
    ['scan', scan('lost', '2026-03-02T08:12:00')],
    ['scan', scan('missed', 'noon')],
  ]) {
    const answer = await office.run(command, input);
    assert.equal(answer.ok, false, command);
    assert.ok(answer.error, command);
  }
  assert.equal(office.events.length, 2);
});
