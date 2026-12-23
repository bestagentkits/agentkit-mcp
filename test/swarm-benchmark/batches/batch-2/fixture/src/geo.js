import { setting } from './settings.js';

const EARTH_KM = 6371;
const radians = (degrees) => (degrees * Math.PI) / 180;

/** Kilometres between two places, as the crow flies. */
export function kilometres(a, b) {
  const north = Math.sin(radians(b.lat - a.lat) / 2) ** 2;
  const east = Math.sin(radians(b.lon - a.lon) / 2) ** 2;
  const chord = north + Math.cos(radians(a.lat)) * Math.cos(radians(b.lat)) * east;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(chord));
}

/** Our estimate for the drive from `a` to `b`, in whole minutes. */
export function driveMinutes(a, b) {
  return Math.round(((kilometres(a, b) * setting('detour')) / setting('speedKmh')) * 60);
}
