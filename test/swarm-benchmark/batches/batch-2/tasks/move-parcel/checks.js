// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, delivered, line, MONDAY, missed, office, TUESDAY, vansOf } from './check-helpers.js';

const move = (parcel, van, day = MONDAY) => ['move', day, parcel, van];
const stopsOf = ({ rounds }, van) => rounds.find((round) => round.van === van)?.stops ?? [];

/** P1 to P4, 10 to 40 minutes north and 20 kilos each: all in the red van, in some order. */
async function monday(more = {}) {
  const at = office();
  await at.book(
    ...[10, 20, 30, 40].map((north, index) => line(`N${index}`, north, { kilos: '20', ...more[`P${index + 1}`] })),
  );
  const plan = await at.plan();
  assert.deepEqual(Object.keys(vansOf(plan)), ['red']);
  return { at, order: vansOf(plan).red };
}

/** The stops of a round without waiting, for vans that drive one minute for each minute north. */
function timesOf(parcels) {
  let time = 480;
  let place = 0;
  const two = (number) => String(number).padStart(2, '0');
  const clock = (minutes) => `${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
  return parcels.map((parcel) => {
    const north = Number(parcel.slice(1)) * 10;
    const arrive = time + Math.abs(north - place);
    time = arrive + 5;
    place = north;
    return { parcel, arrive: clock(arrive), leave: clock(time) };
  });
}

test('a moved parcel is the last stop of the other van, with new times for both', async () => {
  const { at, order } = await monday();
  const [first, second, third, fourth] = order;
  // The first stop of the red van leaves it, then one in the middle, then the last one.
  for (const [parcel, red, tan] of [
    [first, [second, third, fourth], [first]],
    [third, [second, fourth], [first, third]],
    [fourth, [second], [first, third, fourth]],
  ]) {
    const { data } = await at.done(move(parcel, 'tan'));
    assert.equal(data.day, MONDAY);
    assert.deepEqual(data.left, []);
    assert.deepEqual(stopsOf(data, 'red'), timesOf(red), `the red van without ${parcel}`);
    assert.deepEqual(stopsOf(data, 'tan'), timesOf(tan), `the tan van with ${parcel}`);

    const shown = (await at.done(['show', MONDAY])).data;
    assert.deepEqual(vansOf(shown), { red, tan });
    const house = new RegExp(`N${Number(parcel.slice(1)) - 1} House`);
    assert.match((await at.done(['sheet', MONDAY, 'tan'])).text, house);
    assert.doesNotMatch((await at.done(['sheet', MONDAY, 'red'])).text, house);
  }
});

test('the last stop can leave a van, and a parcel that was not planned can get one', async () => {
  const at = office();
  const tooLate = { window: '08:00-08:10' };
  await at.book(line('A', 10), line('B', 20, tooLate), line('C', 30, tooLate));
  assert.deepEqual((await at.plan()).left.toSorted(), ['P2', 'P3']);
  const { data } = await at.done(move('P2', 'tan'));
  assert.deepEqual(vansOf(data), { red: ['P1'], tan: ['P2'] }, 'the time window does not matter');
  assert.deepEqual(data.left, ['P3'], 'only the moved parcel is planned now');
  assert.deepEqual((await at.done(['show', MONDAY])).data.left, ['P3']);
  assert.deepEqual(vansOf((await at.done(move('P1', 'tan'))).data), { tan: ['P2', 'P1'] });
});

test('a van may become exactly full and not fuller', async () => {
  const at = office([
    booked('P1', 'A', 10, { kilos: 60 }),
    booked('P2', 'B', 20, { kilos: 40 }),
    booked('P3', 'C', 30, { kilos: 40 }),
    booked('P4', 'D', 40, { kilos: 0.5 }),
  ]);
  const plan = { type: 'planned', at: `${MONDAY}T07:00:00`, day: MONDAY, left: [] };
  await at.journal.append([
    { ...plan, rounds: [{ van: 'red', stops: timesOf(['P2', 'P3', 'P4']) }, { van: 'tan', stops: timesOf(['P1']) }] },
  ]);
  await at.done(move('P2', 'tan'));
  await at.refused(move('P4', 'tan'));
  await at.scan(delivered('P1', `${MONDAY}T08:12:00`));
  await at.refused(move('P3', 'tan'));
});

test('planning the day again leaves a moved parcel in its van, and the others make room', async () => {
  const { at } = await monday();
  await at.done(move('P3', 'tan'));
  assert.ok(vansOf(await at.plan()).tan.includes('P3'));
  // Their windows end first, but only one of them finds a van: the other one has P3 in it.
  await at.book(...['Big', 'Huge'].map((name) => line(name, 5, { kilos: '90', window: '08:00-08:30' })));
  const plan = await at.plan();
  assert.ok(vansOf(plan).tan.includes('P3'));
  assert.ok(!vansOf(plan).tan.includes('P5') && !vansOf(plan).tan.includes('P6'));
});

test('the last of several moves counts', async () => {
  const { at } = await monday();
  await at.done(move('P1', 'tan'));
  await at.done(move('P2', 'tan'));
  await at.done(move('P1', 'red'));
  const plan = await at.plan();
  assert.ok(vansOf(plan).red.includes('P1'));
  assert.ok(vansOf(plan).tan.includes('P2'));
});

test('a moved parcel that no longer fits its van is left, not put into another', async () => {
  const at = office([booked('P1', 'North', 200), booked('P2', 'South', -200)]);
  assert.deepEqual((await at.plan()).left, []);
  // One is in each van, as the way to both is longer than the day. In the end somebody has put both into the tan one.
  const { red, tan } = vansOf((await at.done(['show', MONDAY])).data);
  await at.done(move(tan[0], 'red'));
  await at.done(move(red[0], 'tan'));
  const { data } = await at.done(move(tan[0], 'tan'));
  assert.deepEqual(vansOf(data), { tan: [red[0], tan[0]] });
  // The move still counts when the day is planned once more after that.
  for (const time of ['first', 'second']) {
    const plan = await at.plan();
    assert.equal(vansOf(plan).tan?.length, 1, `the ${time} plan`);
    assert.equal(vansOf(plan).red, undefined, `the ${time} plan`);
    assert.equal(plan.left.length, 1, `the ${time} plan`);
  }
});

test('when the day is planned again, the time window of a moved parcel counts again', async () => {
  const at = office();
  await at.book(line('A', 10), line('B', 20, { window: '08:00-08:10' }));
  await at.plan();
  assert.deepEqual(vansOf((await at.done(move('P2', 'tan'))).data), { red: ['P1'], tan: ['P2'] });
  const plan = await at.plan();
  assert.deepEqual([vansOf(plan), plan.left], [{ red: ['P1'] }, ['P2']]);
});

test('on another day the program is free again', async () => {
  const { at } = await monday();
  await at.done(move('P1', 'tan'));
  await at.scan(...['P2', 'P3', 'P4'].map((parcel) => delivered(parcel, `${MONDAY}T09:00:00`)));
  await at.scan(missed('P1', `${MONDAY}T10:00:00`));
  const alone = office([booked('P1', 'N0', 10, { kilos: 20 })]);
  assert.deepEqual(vansOf(await at.plan(TUESDAY)), vansOf(await alone.plan(TUESDAY)));
});

test('a missed parcel can be moved, others that make no sense are refused', async () => {
  const { at } = await monday();
  await at.book(line('Tomorrow', 10, { day: TUESDAY }), line('New', 10));
  await at.refused(move('P5', 'tan', TUESDAY));
  await at.refused(move('P5', 'tan'));
  await at.refused(move('P6', 'tan'));
  await at.refused(move('P9', 'tan'));
  await at.refused(move('P1', 'pink'));
  await at.refused(['move', MONDAY, 'P1']);
  await at.refused(move('P1', 'red'));
  await at.scan(missed('P1', `${MONDAY}T08:10:00`), delivered('P2', `${MONDAY}T08:20:00`));
  await at.scan(...['09', '10', '11'].map((hour) => missed('P3', `${MONDAY}T${hour}:00:00`)));
  await at.refused(move('P2', 'tan'));
  await at.refused(move('P3', 'tan'));
  await at.done(move('P1', 'tan'));
});
