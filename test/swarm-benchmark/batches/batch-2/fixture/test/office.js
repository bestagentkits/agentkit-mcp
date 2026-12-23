import { execute } from '../src/commands.js';

/** One kilometre is one minute here. */
export const settings = {
  name: 'Test Couriers',
  depot: { lat: 0, lon: 0, opens: '08:00', closes: '18:00' },
  vans: [
    { name: 'red', kilos: 100 },
    { name: 'tan', kilos: 50 },
  ],
  speedKmh: 60,
  detour: 1,
  minutesPerStop: 5,
};

/** A booking for an address that is `minutes` north of the depot. */
export const booking = (name, minutes, { kilos = '1', day = '2026-03-02', window = '08:00-17:00', note = '' } = {}) =>
  `${name}; ${minutes} North Road; ${minutes / 111.195}; 0; 555 0101; ${kilos}; ${day}; ${window}; ${note}`;

/** An office with an empty journal in memory. */
export function openOffice(options = {}) {
  const events = [];
  const journal = {
    read: async () => structuredClone(events),
    append: async (more) => {
      events.push(...structuredClone(more));
    },
  };
  const run = (command, input = '') =>
    execute(command.split(' '), { journal, input, settings, now: () => '2026-03-02T07:30:00', ...options });
  return { events, run, book: (...lines) => run('book', lines.join('\n')) };
}
