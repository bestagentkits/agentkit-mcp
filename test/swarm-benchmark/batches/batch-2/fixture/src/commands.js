import { readBookings } from './bookings.js';
import { clockNow, isDay } from './clock.js';
import { DayBook } from './day-book.js';
import { RoundError } from './errors.js';
import { planRounds } from './planner.js';
import { configure, defaultSettings } from './settings.js';
import { driverSheet } from './sheet.js';

function needDay(day) {
  if (!isDay(day)) throw new RoundError(`"${day ?? ''}" is not a day like 2026-03-02.`);
  return day;
}

/** A plan as text. `note` gives the words after a stop. */
function describe({ day, rounds, left }, book, note = () => '') {
  const lines = [`Rounds of ${day}`];
  for (const { van, stops } of rounds) {
    lines.push('', van);
    for (const stop of stops) {
      const { name, address } = book.parcel(stop.parcel);
      lines.push(`  ${stop.arrive}  ${stop.parcel}  ${name}, ${address}${note(stop)}`);
    }
  }
  if (left.length > 0) lines.push('', `Not planned: ${left.join(', ')}`);
  return lines.join('\n');
}

function readScan(line, number, book) {
  const refuse = (reason) => {
    throw new RoundError(`Scan ${number}: ${reason} No scan was entered.`);
  };
  let scan;
  try {
    scan = JSON.parse(line);
  } catch {
    refuse('this is not JSON.');
  }
  const { type, at, parcel, signedBy, reason } = scan ?? {};
  if (type !== 'delivered' && type !== 'missed') refuse('the type is neither delivered nor missed.');
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(at)) refuse('"at" is not a moment like 2026-03-02T10:42:05.');
  book.parcel(parcel);
  return type === 'delivered' ? { type, at, parcel, signedBy } : { type, at, parcel, reason };
}

async function book({ input, book, journal, now }) {
  const parcels = readBookings(input).map((parcel, index) => ({ id: `P${book.nextNumber + index}`, ...parcel }));
  await journal.append(parcels.map((parcel) => ({ type: 'booked', at: now(), parcel })));
  const booked = parcels.map(({ id }) => id);
  return { data: { booked }, text: `Booked: ${booked.join(', ') || 'nothing'}` };
}

async function plan({ args, book, journal, settings, now }) {
  const day = needDay(args[0]);
  const { rounds, left } = planRounds(book.parcelsFor(day), settings);
  await journal.append([{ type: 'planned', at: now(), day, rounds, left }]);
  const data = { day, rounds, left };
  return { data, text: describe(data, book) };
}

async function scan({ input, book, journal }) {
  const lines = input.split(/\r?\n/).filter((line) => line.trim() !== '');
  const scans = lines.map((line, index) => readScan(line, index + 1, book));
  await journal.append(scans);
  return { data: { entered: scans.length }, text: `Scans entered: ${scans.length}` };
}

async function show({ args, book }) {
  const { day, rounds, left } = book.plan(needDay(args[0]));
  const withStatus = rounds.map(({ van, stops }) => ({
    van,
    stops: stops.map((stop) => ({ ...stop, status: book.parcel(stop.parcel).status })),
  }));
  const data = { day, rounds: withStatus, left };
  return { data, text: describe(data, book, ({ status }) => ` (${status})`) };
}

async function sheet({ args, book, settings }) {
  const [day, van] = args;
  const { rounds } = book.plan(needDay(day));
  if (!settings.vans.some(({ name }) => name === van)) throw new RoundError(`There is no van ${van ?? ''}.`);
  const stops = rounds.find((round) => round.van === van)?.stops ?? [];
  return { data: { day, van, stops }, text: driverSheet({ day, van, stops, book }) };
}

async function status({ args, book }) {
  const data = book.parcel(args[0]);
  const lines = Object.entries(data).map(([field, value]) => `${field}: ${value ?? ''}`);
  return { data, text: lines.join('\n') };
}

const COMMANDS = {
  book,
  plan,
  scan,
  show,
  sheet,
  status,
};

/**
 * Runs one command. `args` are the words after the program name, `input` is the text that some
 * commands read. The README describes the answer.
 */
export async function execute(args, { journal, input = '', settings = defaultSettings, now = clockNow }) {
  const [name, ...rest] = args;
  try {
    const command = Object.hasOwn(COMMANDS, name) && COMMANDS[name];
    if (!command) throw new RoundError(`Known commands: ${Object.keys(COMMANDS).join(', ')}.`);
    configure(settings);
    const book = new DayBook(await journal.read());
    return { ok: true, ...(await command({ args: rest, input, book, journal, settings, now })) };
  } catch (error) {
    if (error instanceof RoundError) return { ok: false, error: error.message };
    return { ok: false, error: `Something went wrong: ${error.message}` };
  }
}
