// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { line, office, settings } from './check-helpers.js';

const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

/** Whether a van can make `round`, a list of [minutes north, from, until], and what it does at each stop. */
function drive(round) {
  let time = 480;
  let place = 0;
  let possible = true;
  const visits = round.map(([north, from, until]) => {
    const there = time + Math.abs(north - place);
    const begin = Math.max(there, from);
    possible &&= begin <= until;
    time = begin + 5;
    place = north;
    return { there, begin, leave: time };
  });
  return { visits, possible: possible && time + Math.abs(place) <= 1080 };
}

/** Plans `stops`, each [minutes north, window], and drives every round of the plan again. */
async function planned(stops, vans = settings.vans) {
  const at = office([], { settings: { ...settings, vans } });
  await at.book(...stops.map(([north, window], index) => line(`N${index}`, north, { window })));
  const plan = await at.plan();
  const stopOf = (parcel) => {
    const [north, window] = stops[Number(parcel.slice(1)) - 1];
    return [north, ...window.split('-').map(minutes)];
  };
  const rounds = vans.map(({ name }) => plan.rounds.find(({ van }) => van === name)?.stops ?? []);
  const listed = [...rounds.flat().map(({ parcel }) => parcel), ...plan.left];
  assert.deepEqual(listed.sort(), stops.map((_, index) => `P${index + 1}`).sort());
  for (const round of rounds) {
    const { visits, possible } = drive(round.map(({ parcel }) => stopOf(parcel)));
    assert.ok(possible, 'every window is kept and the van is back in time');
    for (const [index, { parcel, arrive, leave }] of round.entries()) {
      const { there, begin, leave: left } = visits[index];
      assert.ok([there, begin].includes(minutes(arrive)), `${parcel} arrives at ${arrive}`);
      assert.equal(minutes(leave), left, `${parcel} leaves at ${leave}`);
    }
    for (const parcel of plan.left) {
      for (let place = 0; place <= round.length; place += 1) {
        const more = round.map((stop) => stopOf(stop.parcel)).toSpliced(place, 0, stopOf(parcel));
        assert.ok(!drive(more).possible, `${parcel} is left although it fits`);
      }
    }
  }
  return plan;
}

const oneVan = settings.vans.slice(0, 1);

test('a van that is early waits, and all later times count from there', async () => {
  const { left, rounds } = await planned([[10, '10:00-12:00']]);
  assert.deepEqual(left, []);
  assert.equal(rounds[0].stops[0].leave, '10:05');
  // From the other one, whose window opens at 09:55, the van would be too late here.
  const second = await planned(
    [
      [10, '10:00-10:05'],
      [20, '09:55-17:00'],
    ],
    oneVan,
  );
  assert.deepEqual(second.left, []);
  assert.deepEqual(
    second.rounds[0].stops.map(({ parcel, leave }) => [parcel, leave]),
    [
      ['P1', '10:05'],
      ['P2', '10:20'],
    ],
  );
});

test('a stop that only seems to be in time because of a wait is not planned', async () => {
  // The first one can't be served before 10:00, and the second one is 30 minutes further.
  const { left } = await planned(
    [
      [10, '10:00-10:20'],
      [40, '10:00-10:30'],
    ],
    oneVan,
  );
  assert.equal(left.length, 1);
});

test('nobody who was in the round is pushed out of the window', async () => {
  const { left, rounds } = await planned(
    [
      [60, '08:00-09:00'],
      [30, '08:00-17:00'],
      [20, '08:00-17:00'],
      [50, '08:00-17:00'],
    ],
    oneVan,
  );
  assert.deepEqual(left, []);
  assert.equal(rounds[0].stops[0].parcel, 'P1', 'at 09:00 only when the van drives there at once');
});

test('what fits into no place of a round goes into another van, or is left', async () => {
  const stops = [
    [60, '08:00-09:00'],
    [-60, '08:00-10:00'],
  ];
  const two = await planned(stops);
  assert.deepEqual(two.left, []);
  assert.equal(two.rounds.length, 2);
  assert.equal((await planned(stops, oneVan)).left.length, 1);
});

test('a parcel may need a place before one that is planned already', async () => {
  // Nobody can be reached in time after the shop, but there is a lot of time before it.
  await planned(
    [
      [60, '12:00-13:00'],
      [20, '08:00-13:30'],
      [5, '08:00-14:00'],
      [-60, '08:00-13:20'],
    ],
    oneVan,
  );
  // The first has to be the first and the second the last, so the third fits only between them.
  await planned(
    [
      [10, '08:00-08:10'],
      [-10, '12:00-12:05'],
      [60, '08:00-12:10'],
    ],
    oneVan,
  );
});

test('the wait counts for closing time, which may be reached exactly', async () => {
  assert.deepEqual((await planned([[55, '17:00-18:00']])).left, []);
  assert.deepEqual((await planned([[56, '17:00-18:00']])).left, ['P1']);
});

test('a longer day keeps every promise', async () => {
  const stops = [
    [12, '08:00-08:30'],
    [25, '09:30-10:30'],
    [-15, '08:00-09:00'],
    [-30, '11:00-12:00'],
    [40, '08:00-13:00'],
    [5, '08:00-17:00'],
    [-20, '13:00-15:00'],
    [33, '14:00-14:30'],
    [-8, '08:00-16:00'],
  ];
  assert.ok((await planned(stops)).left.length < stops.length / 2);
  await planned(stops, oneVan);
});
