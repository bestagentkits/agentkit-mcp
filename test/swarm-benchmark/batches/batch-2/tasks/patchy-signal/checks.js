// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, delivered, MONDAY, missed, office, TUESDAY, vansOf } from './check-helpers.js';

const at = (time, day = MONDAY) => `${day}T${time}`;
const parcel = booked('P1', 'Ines', 10);

/** The same scans in both ways they can be there: in the journal already, and sent one by one. */
async function both(scans, look, parcels = [parcel]) {
  await look(office([...parcels, ...scans]), 'in the journal already');
  const sent = office(parcels);
  for (const scan of scans) await sent.scan(scan);
  await look(sent, 'sent one by one');
}

test('a handover stays whatever arrives before or after it', async () => {
  const handover = delivered('P1', at('14:20:00'), 'Ines');
  for (const scans of [
    [handover, missed('P1', at('10:05:00'))],
    [missed('P1', at('10:05:00')), handover],
    [handover, missed('P1', at('16:00:00'))],
    [missed('P1', at('16:00:00')), handover],
    [handover, missed('P1', at('09:00:00')), missed('P1', at('10:00:00')), missed('P1', at('11:00:00'))],
    [missed('P1', at('09:00:00')), missed('P1', at('10:00:00')), missed('P1', at('11:00:00')), handover],
  ]) {
    await both(scans, async (book, how) => {
      const { status, scannedAt, signedBy } = await book.status('P1');
      assert.deepEqual([status, scannedAt, signedBy], ['delivered', at('14:20:00'), 'Ines'], how);
      const plan = await book.plan(TUESDAY);
      assert.deepEqual([vansOf(plan), plan.left], [{}, []], how);
    });
  }
});

test('of several handovers the earliest counts', async () => {
  const [first, second] = [delivered('P1', at('14:05:00'), 'Ines'), delivered('P1', at('14:20:00'), 'Otto')];
  for (const scans of [
    [first, second],
    [second, first],
    [second, missed('P1', at('10:00:00')), first],
  ]) {
    await both(scans, async (book, how) => {
      const { status, scannedAt, signedBy } = await book.status('P1');
      assert.deepEqual([status, scannedAt, signedBy], ['delivered', at('14:05:00'), 'Ines'], how);
    });
  }
});

test('the latest visit is shown by the time of its scan', async () => {
  const [early, late] = [missed('P1', at('10:05:00'), 'nobody home'), missed('P1', at('15:00:00'), 'dog')];
  for (const scans of [
    [early, late],
    [late, early],
  ]) {
    await both(scans, async (book, how) => {
      const { status, scannedAt, reason, visits } = await book.status('P1');
      assert.deepEqual([status, scannedAt, reason, visits], ['missed', at('15:00:00'), 'dog', 2], how);
    });
  }
});

test('a repeated scan is accepted and is not another visit', async () => {
  const [first, second] = [missed('P1', at('10:05:00')), missed('P1', at('10:05:00', TUESDAY), 'dog')];
  await both([first, first, second, first, second], async (book, how) => {
    const { status, visits, reason } = await book.status('P1');
    assert.deepEqual([status, visits, reason], ['missed', 2, 'dog'], how);
    assert.deepEqual(vansOf(await book.plan(TUESDAY)), { red: ['P1'] }, how);
  });
});

test('scans of the same second are different ones when the parcel or the type differs', async () => {
  const time = at('10:05:00');
  const parcels = ['P1', 'P2', 'P3', 'P4'].map((id) => booked(id, 'Ines', 10));
  const scans = [
    ...[missed('P1', time), missed('P2', time)],
    ...[missed('P3', time), delivered('P3', time)],
    ...[delivered('P4', time), missed('P4', time)],
  ];
  await both(
    scans,
    async (book, how) => {
      const found = [];
      for (const { parcel: { id } } of parcels) found.push((await book.status(id)).status);
      assert.deepEqual(found, ['missed', 'missed', 'delivered', 'delivered'], how);
    },
    parcels,
  );
});

test('three different visits send a parcel back, in any order', async () => {
  const visits = ['12:00:00', '09:00:00', '10:00:00'].map((time) => missed('P1', at(time), time));
  await both(visits, async (book, how) => {
    const { status, scannedAt, reason } = await book.status('P1');
    assert.deepEqual([status, scannedAt, reason], ['returned', at('12:00:00'), '12:00:00'], how);
    assert.deepEqual(vansOf(await book.plan(TUESDAY)), {}, how);
  });
});

test('no line of the journal is changed', async () => {
  const events = [parcel, delivered('P1', at('14:20:00')), missed('P1', at('10:05:00')), missed('P1', at('10:05:00'))];
  const book = office(events);
  await book.scan(events[2]);
  await book.status('P1');
  await book.plan();
  assert.deepEqual(book.events().slice(0, events.length), events);
});
