// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { line, MONDAY, office, settings, vansOf } from './check-helpers.js';

const KEY = `made-up-${process.pid}-${Date.now()}`;
/** Every place in these checks lies east of the depot by this, so that it is clear which number is which. */
const EAST = 0.001;
const day = { ...settings, depot: { ...settings.depot, lon: EAST } };
const stop = (name, north, more) => line(name, north, { lon: EAST, ...more });
const north = ([, latitude]) => Math.round(latitude * 111.195);

/** Seconds from `a` to `b`: twelve minutes and a second northwards, two minutes southwards. */
const river = (a, b) => (a === b ? 0 : b > a ? 721 : 120);

/**
 * Runs `use` with a routing service. `seconds(from, to)` gives the times between two places in minutes
 * north, `trouble(request)` may name something that goes wrong instead.
 */
async function withRoads({ seconds = river, trouble = () => null }, use) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = await json(request).catch(() => ({}));
    requests.push({ method: request.method, path: request.url, key: request.headers['x-api-key'], ...body });
    const { points = [], from = [], to = [] } = body;
    const answer = (status, content) => response.writeHead(status, { 'content-type': 'application/json' }).end(content);
    if (points.length > 25) return answer(400, '{}');
    const table = from.map((a) => to.map((b) => seconds(north(points[a]), north(points[b]))));
    const problem = await trouble({ points, table });
    if (problem === 'silent') return;
    if (problem === 'half') return response.writeHead(200).write('{ "seconds": [[');
    if (problem) return answer(problem.status ?? 200, problem.body);
    answer(200, JSON.stringify({ seconds: table }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const open = (more = {}) => office([], { settings: day, roads: { url, key: KEY, ...more } });
    await use({ url, open, requests });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const estimate = async (...lines) => {
  const at = office([], { settings: day });
  await at.book(...lines);
  return at.plan();
};

test('a plan has the times of the service, for the right direction and rounded up', async () => {
  await withRoads({}, async ({ open, requests }) => {
    const at = open();
    await at.book(stop('Near', 10), stop('Far', 20));
    const { data } = await at.done(['plan', MONDAY]);
    assert.deepEqual(data.left, []);
    // 13 minutes for any way north and 2 for any way south, so the van goes to the far one first.
    assert.deepEqual(data.rounds, [
      {
        van: 'red',
        stops: [
          { parcel: 'P2', arrive: '08:13', leave: '08:18' },
          { parcel: 'P1', arrive: '08:20', leave: '08:25' },
        ],
      },
    ]);
    assert.ok(!('warning' in data));
    assert.ok(requests.length > 0);
    for (const { method, path, key, points } of requests) {
      assert.deepEqual([method, path, key], ['POST', '/table', KEY]);
      assert.ok(points.every(([longitude]) => longitude === EAST), 'longitude comes first');
    }
    assert.ok(!JSON.stringify(at.events()).includes(KEY));
  });
});

test('the way back counts as well', async () => {
  // Out in no time, but the bridge back is closed until the evening.
  await withRoads({ seconds: (a, b) => (b < a ? 36_000 : 60) }, async ({ open }) => {
    const at = open();
    await at.book(stop('Near', 10));
    const { data } = await at.done(['plan', MONDAY]);
    assert.deepEqual([data.rounds, data.left], [[], ['P1']]);
  });
});

test('where no road leads nobody is sent', async () => {
  const island = 30;
  await withRoads({ seconds: (a, b) => (a !== b && (a === island || b === island) ? null : river(a, b)) }, async ({ open }) => {
    const at = open();
    await at.book(stop('Near', 10), stop('Island', island), stop('Far', 40));
    const { data } = await at.done(['plan', MONDAY]);
    assert.deepEqual(data.left, ['P2']);
    assert.deepEqual(vansOf(data).red.toSorted(), ['P1', 'P3']);
    assert.ok(!('warning' in data));
  });
});

test('forty stops take few requests, none of them too big', async () => {
  // Each way has a time of its own, so a mixed-up table shows.
  const own = (a, b) => (a === b ? 0 : 60 * (1 + ((a * 7 + b * 3) % 11)));
  await withRoads({ seconds: own }, async ({ open, requests }) => {
    const at = open();
    await at.book(...Array.from({ length: 40 }, (_, index) => stop(`N${index}`, index + 1)));
    const { data } = await at.done(['plan', MONDAY]);
    assert.ok(!('warning' in data));
    assert.ok(requests.length < 30, `${requests.length} requests`);
    assert.ok(requests.every(({ points }) => points.length <= 25));
    const planned = data.rounds.flatMap(({ stops }) => stops.map(({ parcel }) => parcel));
    assert.equal(new Set([...planned, ...data.left]).size, 40);
    for (const { stops } of data.rounds) {
      let time = 480;
      let place = 0;
      for (const { parcel, arrive } of stops) {
        const next = Number(parcel.slice(1));
        time += own(place, next) / 60;
        assert.equal(arrive, `${String(Math.floor(time / 60)).padStart(2, '0')}:${String(time % 60).padStart(2, '0')}`);
        time += 5;
        place = next;
      }
    }
  });
});

test('after any failure the whole day is our own estimate, with a warning', async () => {
  const lines = Array.from({ length: 30 }, (_, index) => stop(`N${index}`, index + 1));
  const own = await estimate(...lines);
  assert.ok(!('warning' in own));
  const wrong = (body) => () => ({ body });
  for (const [name, trouble] of [
    ['an error', () => ({ status: 500, body: '{}' })],
    ['a refusal', () => ({ status: 401, body: '{"seconds":[[0]]}' })],
    ['an error with a table', ({ table }) => ({ status: 500, body: JSON.stringify({ seconds: table }) })],
    ['an error for one address only', ({ points }) => points.some((point) => north(point) === 17) && { status: 500, body: '{}' }],
    ['no JSON', wrong('<h1>Sorry</h1>')],
    ['null', wrong('null')],
    ['no table', wrong('{"message":"ok"}')],
    ['a table with too few rows', ({ table }) => ({ body: JSON.stringify({ seconds: table.slice(1) }) })],
    ['a table with too short rows', ({ table }) => ({ body: JSON.stringify({ seconds: table.map((row) => row.slice(1)) }) })],
    ['a table with too many rows', ({ table }) => ({ body: JSON.stringify({ seconds: [...table, table[0]] }) })],
    ['a table with too long rows', ({ table }) => ({ body: JSON.stringify({ seconds: table.map((row) => [...row, 0]) }) })],
    ['words instead of numbers', ({ table }) => ({ body: JSON.stringify({ seconds: table.map((row) => row.map(() => 'far')) }) })],
  ]) {
    await withRoads({ trouble }, async ({ open }) => {
      const at = open();
      await at.book(...lines);
      const { data, text } = await at.done(['plan', MONDAY]);
      const { warning, ...plan } = data;
      assert.deepEqual(plan, own, name);
      assert.ok(typeof warning === 'string' && warning.length > 0, `${name}: there is a warning`);
      assert.ok(text.includes(warning), `${name}: the text has it as well`);
      assert.ok(!JSON.stringify([data, text, at.events()]).includes(KEY), `${name}: the key stays secret`);
    });
  }
});

test('a service that is not there or hangs does not stop the plan', async () => {
  const own = await estimate(stop('Near', 10));
  for (const problem of ['silent', 'half', 'gone']) {
    await withRoads({ trouble: () => problem }, async ({ open }) => {
      const at = open({ timeoutMs: 1000, ...(problem === 'gone' && { url: 'http://127.0.0.1:1' }) });
      await at.book(stop('Near', 10));
      const started = performance.now();
      const { data } = await at.done(['plan', MONDAY]);
      // Much less than the ten seconds that count without timeoutMs.
      assert.ok(performance.now() - started < 9000, problem);
      assert.deepEqual(data.rounds, own.rounds, problem);
      assert.ok(data.warning, problem);
    });
  }
});

test('the timeout is for one request, not for all of them together', async () => {
  const slow = async () => {
    await wait(2000);
    return null;
  };
  await withRoads({ trouble: slow }, async ({ open }) => {
    const at = open({ timeoutMs: 4000 });
    // 26 places need three requests or more, so one after the other they take longer than one timeout.
    await at.book(...Array.from({ length: 25 }, (_, index) => stop(`N${index}`, index + 1)));
    const { data } = await at.done(['plan', MONDAY]);
    assert.ok(!('warning' in data), 'each answer came in time');
  });
});

test('without a timeout a slow answer is good, and none at all is not waited for much longer than ten seconds', async () => {
  const slow = async () => {
    await wait(2000);
    return null;
  };
  const answered = withRoads({ trouble: slow }, async ({ open }) => {
    const at = open();
    await at.book(stop('Near', 10));
    const { data } = await at.done(['plan', MONDAY]);
    assert.equal(data.rounds[0].stops[0].arrive, '08:13');
    assert.ok(!('warning' in data));
  });
  const silent = withRoads({ trouble: () => 'silent' }, async ({ open }) => {
    const at = open();
    await at.book(stop('Near', 10));
    // Enough for a second try and a busy machine.
    const answer = await Promise.race([at.done(['plan', MONDAY]), wait(35_000, null, { ref: false })]);
    assert.ok(answer, 'there is a plan although the service is silent');
    assert.equal(answer.data.rounds[0].stops[0].arrive, '08:10');
    assert.ok(answer.data.warning);
  });
  await Promise.all([answered, silent]);
});

test('without an account everything stays as it was', async () => {
  const own = await estimate(stop('Near', 10));
  assert.equal(own.rounds[0].stops[0].arrive, '08:10');
  for (const roads of [undefined, {}, { url: undefined, key: KEY }, { url: '', key: '' }]) {
    const at = office([], { settings: day, roads });
    await at.book(stop('Near', 10));
    assert.deepEqual(await at.plan(), own);
  }
});

test('the command line takes the account from ROADS_URL and ROADS_KEY', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'round-book-'));
  try {
    await withRoads({ seconds: (a, b) => (a === b ? 0 : 1200) }, async ({ url, requests }) => {
      const env = { PATH: process.env.PATH, ROUND_BOOK: join(folder, 'book.jsonl'), ROADS_URL: url, ROADS_KEY: KEY };
      const rounds = (args, input = '') => {
        const running = promisify(execFile)(process.execPath, ['bin/rounds.js', ...args], { env });
        running.child.stdin.end(input);
        return running;
      };
      await rounds(['book'], `Near; Near House; 10.01; -30; ; 1; ${MONDAY}; 08:00-17:00;`);
      const { stdout, stderr } = await rounds(['plan', MONDAY]);
      assert.match(stdout, /08:20/);
      assert.equal(requests[0]?.key, KEY);
      assert.ok(![stdout, stderr, readFileSync(env.ROUND_BOOK, 'utf8')].some((text) => text.includes(KEY)));
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
