import { createServer } from '../src/server.js';
import { memoryJournal } from '../src/store.js';

/** Two students of one family. Mia has piano on Mondays at 16:30 from 7 September 2026. */
export const mia = {
  student: 'S1',
  teacher: 'T1',
  room: 'R1',
  instrument: 'piano',
  from: '2026-09-07',
  time: '16:30',
  minutes: 45,
  priceCents: 3200,
};

/**
 * Runs the office for one test, with the Reed family. It is noon on `today`. With `entries` it starts
 * from that journal instead. The other options go to createServer.
 */
export async function openOffice(t, today = '2026-09-01', { entries = [], ...options } = {}) {
  let now = new Date(`${today}T12:00:00Z`);
  const server = createServer({ journal: memoryJournal(entries), clock: () => now, ...options });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  const address = `http://127.0.0.1:${server.address().port}`;

  async function ask(method, path, body) {
    const response = await fetch(address + path, {
      method,
      ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const isJson = response.headers.get('content-type').startsWith('application/json');
    return { status: response.status, body: isJson ? await response.json() : await response.text() };
  }

  const office = {
    address,
    get: (path) => ask('GET', path),
    post: (path, body) => ask('POST', path, body),
    moveTo: (day) => {
      now = new Date(`${day}T12:00:00Z`);
    },
  };
  if (entries.length === 0) {
    await office.post('/families', { name: 'Reed', email: 'reed@example.com', students: ['Mia', 'Tom'] });
  }
  return office;
}
