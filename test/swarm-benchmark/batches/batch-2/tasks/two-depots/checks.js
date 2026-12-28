// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { execute } from '../src/commands.js';
import * as settingsModule from '../src/settings.js';
import { booked, MONDAY, office, settings } from './check-helpers.js';

const harbour = {
  name: 'Harbour & Sons',
  depot: { lat: 0, lon: 0, opens: '09:00', closes: '16:00' },
  vans: [
    { name: 'gull', kilos: 3 },
    { name: 'tern', kilos: 3 },
  ],
  speedKmh: 30,
  detour: 1.5,
  minutesPerStop: 11,
};
const events = [10, 20, 30, 40].map((north, index) => booked(`P${index + 1}`, `N${index}`, north));

/** An office whose journal takes a moment, like a real one. */
function slowOffice(own) {
  const { journal } = office(events);
  const slow = {
    read: async () => {
      await wait(5);
      return journal.read();
    },
    append: async (more) => {
      await wait(5);
      return journal.append(more);
    },
  };
  return (...args) => execute(args, { journal: slow, settings: own, now: () => `${MONDAY}T07:30:00` });
}

/** What both depots answer, one after the other or at the same time. */
async function day(together) {
  const offices = [slowOffice(settings), slowOffice(harbour)];
  const answers = [];
  for (const commands of [
    ['red', 'gull'].map(() => ['plan', MONDAY]),
    ['red', 'gull'].map((van) => ['sheet', MONDAY, van]),
    ['red', 'gull'].map(() => ['show', MONDAY]),
  ]) {
    const calls = offices.map((run, index) => () => run(...commands[index]));
    if (together) answers.push(...(await Promise.all(calls.map((call) => call()))));
    else for (const call of calls) answers.push(await call());
  }
  for (const { ok, error } of answers) assert.equal(ok, true, error);
  return answers;
}

test('two depots at the same moment get what each gets alone', async () => {
  const alone = await day(false);
  assert.notDeepEqual(alone[0].data, alone[1].data);
  assert.deepEqual(await day(true), alone);
});

test('the shared variable and its two functions are gone', () => {
  assert.equal(settingsModule.configure, undefined);
  assert.equal(settingsModule.setting, undefined);
});

test('plans, times and names are what they were', async () => {
  const [plan, , , , shown] = await day(false);
  const text = (note) =>
    [
      `Rounds of ${MONDAY}`,
      '',
      'red',
      ...['08:40  P4  N3', '08:55  P3  N2', '09:10  P2  N1', '09:25  P1  N0'].map(
        (stop) => `  ${stop}, ${stop.slice(-2)} House${note}`,
      ),
    ].join('\n');
  assert.deepEqual([plan.text, shown.text], [text(''), text(' (booked)')]);
  assert.deepEqual(plan.data, {
    day: MONDAY,
    rounds: [
      {
        van: 'red',
        stops: [
          { parcel: 'P4', arrive: '08:40', leave: '08:45' },
          { parcel: 'P3', arrive: '08:55', leave: '09:00' },
          { parcel: 'P2', arrive: '09:10', leave: '09:15' },
          { parcel: 'P1', arrive: '09:25', leave: '09:30' },
        ],
      },
    ],
    left: [],
  });
  const other = slowOffice(harbour);
  assert.deepEqual((await other('plan', MONDAY)).data.rounds, [
    {
      van: 'gull',
      stops: [
        { parcel: 'P3', arrive: '10:30', leave: '10:41' },
        { parcel: 'P2', arrive: '11:11', leave: '11:22' },
        { parcel: 'P1', arrive: '11:52', leave: '12:03' },
      ],
    },
    { van: 'tern', stops: [{ parcel: 'P4', arrive: '11:00', leave: '11:11' }] },
  ]);
  const sheet = await other('sheet', MONDAY, 'gull');
  assert.match(sheet.text, /Harbour &amp; Sons/);
  assert.doesNotMatch(sheet.text, /North Couriers/);
});

test('a call without settings gets the default ones, also after another call', async () => {
  assert.deepEqual(settingsModule.defaultSettings, {
    name: 'Fennel Street Couriers',
    depot: { lat: 10, lon: -30, opens: '08:00', closes: '18:00' },
    vans: [
      { name: 'blue', kilos: 600 },
      { name: 'green', kilos: 600 },
      { name: 'bike', kilos: 40 },
    ],
    speedKmh: 30,
    detour: 1.3,
    minutesPerStop: 6,
  });
  const at = slowOffice(undefined);
  await slowOffice(harbour)('plan', MONDAY);
  await at('plan', MONDAY);
  const answer = await at('sheet', MONDAY, 'blue');
  assert.equal(answer.ok, true, answer.error);
  assert.match(answer.text, /Fennel Street Couriers/);
});
