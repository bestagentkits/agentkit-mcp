// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { book, desk, members, openLoan } from './check-helpers.js';

/** Three late loans, of Ada, Ben and Cleo. */
const late = {
  items: [book('I1', 'Emma', { copies: 3 })],
  loans: ['M1', 'M2', 'M3'].map((member, index) => openLoan(`L${index + 1}`, 'I1', member, '2026-03-18')),
};
const [ADA, BEN, CLEO] = members.map((member) => member.email);
const FORENOON = '2026-03-20T15:00:00Z';

/** The issue asks for no order, so notices may also go out side by side. */
const byAddress = (messages) => messages.toSorted((a, b) => a.body.to.localeCompare(b.body.to));

/** Runs `use` with a desk whose mail service answers what `answer(request, attempt)` returns. */
async function withMail(answer, use, state = late) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const body = await json(request);
    const received = { path: request.url, method: request.method, key: request.headers['idempotency-key'], body };
    requests.push({ ...received, at: performance.now() });
    const attempt = requests.filter((other) => other.body.to === body.to).length;
    const { status = 202, headers = {} } = answer(received, attempt) ?? {};
    if (status === 'silent') return;
    if (status === 'broken') return request.socket.destroy();
    response.writeHead(status, headers).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    // Shorter than the wait that the busy service asks for, so that the two cannot be confused.
    const mail = { url: `http://127.0.0.1:${server.address().port}`, timeoutMs: 1000 };
    const counter = desk(FORENOON, state, { mail });
    const send = async () => {
      const { status, body } = await counter.post('/notices/send');
      assert.equal(status, 200);
      return { ...body, sent: body.sent.toSorted(), failed: body.failed.toSorted() };
    };
    await use({ counter, send, requests, to: (address) => requests.filter(({ body }) => body.to === address) });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test('each late loan is sent once a day, with a new key on the next day', async () => {
  await withMail(
    () => {},
    async ({ counter, send, requests }) => {
      const { notices } = (await counter.get('/notices')).body;
      assert.deepEqual(await send(), { sent: ['L1', 'L2', 'L3'], failed: [] });
      assert.deepEqual(
        byAddress(requests).map(({ method, path, body }) => ({ method, path, body })),
        byAddress(
          notices.map(({ to, subject, text }) => ({ method: 'POST', path: '/messages', body: { to, subject, text } })),
        ),
      );
      assert.deepEqual(await send(), { sent: [], failed: [] });
      assert.equal(requests.length, 3);
      counter.moveTo('2026-03-21T15:00:00Z');
      assert.equal((await send()).sent.length, 3);
      const keys = requests.map(({ key }) => key);
      assert.ok(keys.every(Boolean));
      assert.equal(new Set(keys).size, 6);
    },
  );
});

test('a lost answer is repeated with the same key, also by a later press', async () => {
  let down = true;
  await withMail(
    ({ body }, attempt) => {
      if (body.to === ADA && attempt === 1) return { status: 'broken' };
      if (body.to === BEN && down) return { status: 'silent' };
    },
    async ({ send, to }) => {
      assert.deepEqual(await send(), { sent: ['L1', 'L3'], failed: ['L2'] });
      assert.equal(to(ADA).length, 2);
      assert.equal(to(BEN).length, 3, 'three attempts, not more');
      down = false;
      assert.deepEqual(await send(), { sent: ['L2'], failed: [] });
      for (const address of [ADA, BEN]) assert.equal(new Set(to(address).map(({ key }) => key)).size, 1);
    },
  );
});

test('a busy service is given the time it asks for, up to a minute', async () => {
  await withMail(
    ({ body }, attempt) => {
      if (body.to === ADA && attempt === 1) return { status: 429, headers: { 'retry-after': '2' } };
      if (body.to === BEN) return { status: 429, headers: { 'retry-after': '3600' } };
    },
    async ({ send, to }) => {
      const started = performance.now();
      assert.deepEqual(await send(), { sent: ['L1', 'L3'], failed: ['L2'] });
      assert.ok(performance.now() - started < 20_000);
      assert.ok(to(ADA)[1].at - to(ADA)[0].at >= 1990, 'waited for as long as asked');
      assert.equal(to(BEN).length, 1);
    },
  );
});

test('a refused notice is not repeated and does not stop the others', async () => {
  await withMail(
    ({ body }) => (body.to === ADA ? { status: 400 } : undefined),
    async ({ send, to }) => {
      assert.deepEqual(await send(), { sent: ['L2', 'L3'], failed: ['L1'] });
      assert.equal(to(ADA).length, 1);
      assert.equal(to(CLEO).length, 1);
    },
  );
});

test('without a mail service it says so and the texts still work', async () => {
  const counter = desk(FORENOON, late);
  const answer = await counter.post('/notices/send');
  assert.equal(answer.status, 503);
  assert.ok(answer.body.error.message);
  assert.equal((await counter.get('/notices')).body.notices.length, 3);
});
