import { toMinutes } from './clock.js';
import { driveMinutes } from './geo.js';
import { setting } from './settings.js';

/**
 * Follows a van that makes `stops` in this order: when it arrives at and leaves each of them, and
 * when it is back at the depot. All in minutes since midnight.
 */
export function timetable(stops, depot) {
  let time = toMinutes(depot.opens);
  let place = depot;
  const visits = [];
  for (const stop of stops) {
    const arrive = time + driveMinutes(place, stop);
    const leave = arrive + setting('minutesPerStop');
    visits.push({ parcel: stop.id, arrive, leave });
    time = leave;
    place = stop;
  }
  return { visits, back: time + driveMinutes(place, depot) };
}
