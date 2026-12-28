import { toMinutes, toTime } from './clock.js';
import { timetable } from './timetable.js';

const loadOf = (stops) => stops.reduce((sum, stop) => sum + stop.kilos, 0);

/** The van and the position where `parcel` costs the least time, or null when it fits nowhere. */
function findPlace(rounds, parcel, depot) {
  let best = null;
  for (const round of rounds) {
    if (loadOf(round.stops) + parcel.kilos > round.van.kilos) continue;
    const before = timetable(round.stops, depot).back;
    for (let position = 0; position <= round.stops.length; position += 1) {
      const { visits, back } = timetable(round.stops.toSpliced(position, 0, parcel), depot);
      if (back > toMinutes(depot.closes)) continue;
      if (visits[position].arrive > toMinutes(parcel.until)) continue;
      const extra = back - before;
      if (!best || extra < best.extra) best = { round, position, extra };
    }
  }
  return best;
}

/** The stops of a round as they are written into the journal. */
export function writeStops(stops, depot) {
  return timetable(stops, depot).visits.map(({ parcel, arrive, leave }) => ({
    parcel,
    arrive: toTime(arrive),
    leave: toTime(leave),
  }));
}

/**
 * Spreads parcels over the vans. The parcel whose time window ends first is placed first. What fits
 * into no van is `left`.
 */
export function planRounds(parcels, { depot, vans }) {
  const rounds = vans.map((van) => ({ van, stops: [] }));
  const left = [];
  const queue = parcels.toSorted((a, b) => (a.until < b.until ? -1 : a.until > b.until ? 1 : 0));
  for (const parcel of queue) {
    const place = findPlace(rounds, parcel, depot);
    if (place) place.round.stops.splice(place.position, 0, parcel);
    else left.push(parcel.id);
  }
  return {
    rounds: rounds
      .filter(({ stops }) => stops.length > 0)
      .map(({ van, stops }) => ({ van: van.name, stops: writeStops(stops, depot) })),
    left,
  };
}
