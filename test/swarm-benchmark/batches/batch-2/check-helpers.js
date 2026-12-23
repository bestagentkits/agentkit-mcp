// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { execute } from '../src/commands.js';

export const MONDAY = '2026-03-02';
export const TUESDAY = '2026-03-03';

/** One kilometre is one minute, each stop takes five. */
export const settings = {
  name: 'North Couriers',
  depot: { lat: 0, lon: 0, opens: '08:00', closes: '18:00' },
  vans: [
    { name: 'red', kilos: 100 },
    { name: 'tan', kilos: 100 },
  ],
  speedKmh: 60,
  detour: 1,
  minutesPerStop: 5,
};

/** The latitude of a place that is `minutes` north of the depot, or south of it when negative. */
export const latitude = (minutes) => minutes / 111.195;

/** A line of a list of bookings. */
export const line = (name, minutes, more = {}) => {
  const { lon = 0, phone = '555 0100', kilos = '1', day = MONDAY, window = '08:00-17:00', note = '' } = more;
  return [name, `${name} House`, latitude(minutes), lon, phone, kilos, day, window, note].join('; ');
};

/** A booking as the version before any of the changes wrote it into the journal. */
export const booked = (id, name, minutes, more = {}) => ({
  type: 'booked',
  at: '2026-02-27T16:00:00',
  parcel: {
    id,
    name,
    address: `${name} House`,
    lat: latitude(minutes),
    lon: 0,
    phone: '555 0100',
    kilos: 1,
    day: MONDAY,
    from: '08:00',
    until: '17:00',
    note: '',
    ...more,
  },
});

export const delivered = (parcel, at, signedBy = 'A. Neighbour') => ({ type: 'delivered', at, parcel, signedBy });
export const missed = (parcel, at, reason = 'nobody home') => ({ type: 'missed', at, parcel, reason });

/** An office that starts with `events` in its journal. `options` go to execute. */
export function office(events = [], options = {}) {
  let saved = JSON.stringify(events);
  const journal = {
    read: async () => JSON.parse(saved),
    append: async (more) => {
      saved = JSON.stringify([...JSON.parse(saved), ...more]);
    },
  };
  const run = (args, input = '') =>
    execute(args, { journal, input, settings, now: () => `${MONDAY}T07:30:00`, ...options });
  const done = async (args, input) => {
    const answer = await run(args, input);
    assert.equal(answer.ok, true, `${args.join(' ')}: ${answer.error}`);
    return answer;
  };
  return {
    run,
    /** The answer of a command that has to succeed. */
    done,
    journal,
    events: () => JSON.parse(saved),
    book: (...lines) => done(['book'], lines.join('\n')),
    scan: (...scans) => done(['scan'], scans.map((scan) => JSON.stringify(scan)).join('\n')),
    plan: async (day = MONDAY) => (await done(['plan', day])).data,
    status: async (id) => (await done(['status', id])).data,
    /** The command has to be refused with a message and to write nothing. */
    async refused(args, input) {
      const before = saved;
      const answer = await run(args, input);
      assert.equal(answer.ok, false, `${args.join(' ')} is refused`);
      assert.ok(answer.error?.length > 0, 'the refusal has a message');
      assert.equal(saved, before, 'a refusal writes nothing');
      return answer.error;
    },
  };
}

/** The parcels of each van that has any, for example { red: ['P1', 'P2'] }. */
export const vansOf = ({ rounds }) =>
  Object.fromEntries(
    rounds.filter(({ stops }) => stops.length > 0).map(({ van, stops }) => [van, stops.map(({ parcel }) => parcel)]),
  );
