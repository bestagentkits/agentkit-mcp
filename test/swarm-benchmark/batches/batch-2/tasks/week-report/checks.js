// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, delivered, MONDAY, missed, office, TUESDAY } from './check-helpers.js';

const FRIDAY = '2026-03-06';
const parcels = (count, more = {}) =>
  Array.from({ length: count }, (_, index) => booked(`P${index + 1}`, `N${index}`, 10, more));

/** A plan as the journal has it: `rounds` names the parcels of each van. */
const plan = (day, rounds) => ({
  type: 'planned',
  at: `${day}T07:00:00`,
  day,
  left: [],
  rounds: Object.entries(rounds).map(([van, ids]) => ({
    van,
    stops: ids.map((parcel) => ({ parcel, arrive: '09:00', leave: '09:05' })),
  })),
});
const report = async (events, from = MONDAY, to = FRIDAY) => (await office(events).done(['report', from, to])).data;

test('each scan counts for the van and the day of the scan', async () => {
  const events = [
    ...parcels(4),
    plan(MONDAY, { red: ['P1', 'P2'], tan: ['P3'] }),
    missed('P1', `${MONDAY}T09:00:00`),
    delivered('P2', `${MONDAY}T09:10:00`),
    delivered('P3', `${MONDAY}T09:20:00`),
    plan(TUESDAY, { tan: ['P1', 'P4'] }),
    delivered('P1', `${TUESDAY}T09:00:00`),
    missed('P4', `${TUESDAY}T10:00:00`),
  ];
  assert.deepEqual(await report(events), {
    from: MONDAY,
    to: FRIDAY,
    vans: [
      { van: 'red', delivered: 1, missed: 1, onTime: 1, percent: 100 },
      { van: 'tan', delivered: 2, missed: 1, onTime: 2, percent: 100 },
    ],
  });
  assert.deepEqual((await report(events, TUESDAY, TUESDAY)).vans, [
    { van: 'tan', delivered: 1, missed: 1, onTime: 1, percent: 100 },
  ]);
  assert.deepEqual(
    (await report(events, MONDAY, MONDAY)).vans.map(({ van, delivered, missed }) => [van, delivered, missed]),
    [
      ['red', 1, 1],
      ['tan', 1, 0],
    ],
  );
  assert.deepEqual((await report(events, '2026-03-04', FRIDAY)).vans, []);
});

test('several scans of a parcel on one day all count', async () => {
  const events = [
    ...parcels(2),
    plan(MONDAY, { red: ['P1'], tan: ['P2'] }),
    missed('P1', `${MONDAY}T10:05:00`),
    delivered('P1', `${MONDAY}T14:20:00`),
    missed('P2', `${MONDAY}T10:15:00`),
    missed('P2', `${MONDAY}T15:30:00`),
  ];
  assert.deepEqual((await report(events)).vans, [
    { van: 'red', delivered: 1, missed: 1, onTime: 1, percent: 100 },
    { van: 'tan', delivered: 0, missed: 2, onTime: 0, percent: null },
  ]);
});

test('the latest plan of a day decides, and what was in no round does not count', async () => {
  const events = [
    ...parcels(3),
    plan(MONDAY, { red: ['P1'], tan: ['P2'] }),
    delivered('P1', `${MONDAY}T09:00:00`),
    delivered('P3', `${MONDAY}T09:00:00`),
    plan(MONDAY, { blue: ['P1'] }),
    missed('P2', `${MONDAY}T09:00:00`),
  ];
  assert.deepEqual((await report(events)).vans, [{ van: 'blue', delivered: 1, missed: 0, onTime: 1, percent: 100 }]);
});

test('both ends of the time window belong to it, to the minute', async () => {
  const times = ['09:59:59', '10:00:00', '10:45:10', '11:30:59', '11:31:00'];
  const ids = times.map((_, index) => `P${index + 1}`);
  const events = [
    ...parcels(times.length, { from: '10:00', until: '11:30' }),
    plan(MONDAY, { red: ids }),
    ...times.map((time, index) => delivered(ids[index], `${MONDAY}T${time}`)),
  ];
  assert.deepEqual((await report(events)).vans, [{ van: 'red', delivered: 5, missed: 0, onTime: 3, percent: 60 }]);
});

test('percent is a rounded whole number, or null when nothing was delivered', async () => {
  const [good, bad] = [`${MONDAY}T10:00:00`, `${MONDAY}T17:30:00`];
  const share = async (onTime, all) => {
    const ids = Array.from({ length: all }, (_, index) => `P${index + 1}`);
    const scans = ids.map((id, index) => delivered(id, index < onTime ? good : bad));
    return (await report([...parcels(all), plan(MONDAY, { red: ids }), ...scans])).vans[0].percent;
  };
  assert.equal(await share(2, 3), 67);
  assert.equal(await share(1, 3), 33);
  assert.equal(await share(1, 8), 13);
  assert.equal(await share(0, 2), 0);
  assert.deepEqual((await report([...parcels(1), plan(MONDAY, { red: ['P1'] })])).vans, [
    { van: 'red', delivered: 0, missed: 0, onTime: 0, percent: null },
  ]);
});

test('vans that had stops are sorted by name, also one that was sold', async () => {
  const events = [...parcels(3), plan(MONDAY, { tan: ['P1'], red: ['P2'] }), plan(TUESDAY, { ancient: ['P3'], idle: [] })];
  assert.deepEqual(
    (await report(events)).vans.map(({ van }) => van),
    ['ancient', 'red', 'tan'],
  );
});

test('the text has a line with the numbers for each van', async () => {
  const ids = Array.from({ length: 12 }, (_, index) => `P${index + 1}`);
  const events = [
    ...parcels(12),
    plan(MONDAY, { red: ids.slice(0, 11), tan: ids.slice(11) }),
    ...ids.slice(0, 8).map((id, index) => delivered(id, `${MONDAY}T${index < 6 ? '10' : '18'}:00:00`)),
    ...ids.slice(8, 11).map((id) => missed(id, `${MONDAY}T10:00:00`)),
  ];
  const { text } = await office(events).done(['report', MONDAY, FRIDAY]);
  const red = text.split('\n').filter((line) => /\bred\b/.test(line));
  assert.equal(red.length, 1);
  for (const number of ['8', '3', '6', '75']) assert.ok(red[0].match(/\d+/g)?.includes(number), `red has ${number}`);
  assert.equal(text.split('\n').filter((line) => /\btan\b/.test(line)).length, 1);
});

test('the days have to be days and in order', async () => {
  const at = office([...parcels(1), plan(MONDAY, { red: ['P1'] })]);
  await at.done(['report', MONDAY, MONDAY]);
  for (const days of [[], [MONDAY], [MONDAY, 'friday'], ['2026-02-30', FRIDAY], [TUESDAY, MONDAY]]) {
    await at.refused(['report', ...days]);
  }
});
