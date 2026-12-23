/** What a courier decides. A van carries at most its `kilos`; the speed is an average in town. */
export const defaultSettings = {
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
};

let current = defaultSettings;

/** Sets the settings for everything that happens from now on. */
export function configure(settings) {
  current = settings;
}

export function setting(name) {
  return current[name];
}
