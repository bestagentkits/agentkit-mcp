import { isDay } from './clock.js';
import { RoundError } from './errors.js';

function readLine(line, number) {
  const refuse = (reason) => {
    throw new RoundError(`Line ${number}: ${reason} Nothing was booked.`);
  };
  const [name, address, lat, lon, phone = '', kilos = '', day, window = '', note = ''] = line
    .split(';')
    .map((field) => field.trim());

  if (!name || !address) refuse('a parcel needs a name and an address.');

  if (!lat || !lon || !(Math.abs(lat) <= 90) || !(Math.abs(lon) <= 180)) {
    refuse('latitude and longitude are not a place.');
  }
  const place = { lat: Number(lat), lon: Number(lon) };

  const weight = Number.parseFloat(kilos);

  if (!isDay(day)) refuse(`"${day ?? ''}" is not a day like 2026-03-02.`);

  const [from, until] = window.split('-').map((time) => time.trim());
  if (!from || !until) refuse('the time window is missing, for example 09:00-11:30.');
  if (from >= until) refuse(`the time window ${window} ends before it begins.`);

  return { name, address, ...place, phone, kilos: weight, day, from, until, note };
}

/** The parcels of a list of bookings, without numbers yet. The README describes a line. */
export function readBookings(text) {
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (line.trim() === '' || line.startsWith('#')) return [];
    return [readLine(line, index + 1)];
  });
}
