// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { booked, issued, joined, openOffice } from './check-helpers.js';

const SECRET = ['only', 'for', 'tests'].join(' ');
const NOON = Date.parse('2026-09-10T12:00:00Z') / 1000;
const entries = [
  joined('F1', 'Reed', { S1: 'Mia' }),
  booked('L1'),
  issued(12, '2026-09', ['2026-09-07', '2026-09-14', '2026-09-21', '2026-09-28']),
];

/** A payment service that knows `payments` by id, or answers what the function `answer` writes. */
async function startService(t, { payments = {}, answer } = {}) {
  const asked = [];
  const service = createServer((request, response) => {
    asked.push(`${request.method} ${request.url}`);
    if (answer?.(response, asked.length)) return;
    const id = decodeURIComponent(request.url.split('/').slice(2).join('?'));
    const payment = payments[id];
    response.writeHead(payment ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payment ? { payment: id, ...payment } : {}));
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    service.close();
    service.closeAllConnections();
  });
  return { asked, payments, url: `http://127.0.0.1:${service.address().port}` };
}

const sign = (body, time, secret = SECRET) => createHmac('sha256', secret).update(`${time}.${body}`).digest('hex');

/** Sends a message like the service does. `headers` replace the correct ones; undefined leaves one out. */
function notify(office, payment, { time = NOON, headers = {}, body } = {}) {
  // Not what JSON.stringify would write, so that a signature over a rewritten body does not match.
  const raw = body ?? `{ "payment" : ${JSON.stringify(payment)},\n  "status": "paid",  "note": "Gebühr \\u20ac" }\n`;
  const all = { 'Payment-Time': String(time), 'Payment-Signature': sign(raw, time), ...headers };
  return office.ask('/payments/callback', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined)),
    },
    body: raw,
  });
}

const start = (t, service, more = {}) =>
  openOffice(t, {
    entries,
    today: '2026-09-10',
    payments: { url: service.url, secret: SECRET, timeoutMs: 8000 },
    ...more,
  });
const paid = async (office, number = 12) => (await office.get(`/invoices/${number}`)).body.paidCents;
const euros = (amountCents, more = {}) => ({ invoice: 12, amountCents, status: 'paid', ...more });

test('a paid payment ends up on its invoice, whatever the message says', async (t) => {
  const service = await startService(t, { payments: { 'pay-2026/7': euros(5000) } });
  const office = await start(t, service);
  assert.equal((await notify(office, 'pay-2026/7')).status, 200);
  assert.deepEqual(service.asked, ['GET /payments/pay-2026%2F7']);
  const { body } = await office.get('/invoices/12');
  assert.equal(body.paidCents, 5000);
  assert.equal(body.openCents, 7800);
  const old = '{"payment":"pay-2026/8","status":"pending"}';
  service.payments['pay-2026/8'] = euros(800);
  assert.equal((await notify(office, 'pay-2026/8', { body: old })).status, 200);
  assert.equal(await paid(office), 5800);
});

test('a message that is not theirs is refused before anything happens', async (t) => {
  const service = await startService(t, { payments: { p1: euros(5000) } });
  const office = await start(t, service);
  const body = '{"payment":"p1"}';
  const signature = sign(body, NOON);
  const forged = { 'Payment-Signature': sign(body, NOON, 'guessed') };
  for (const [name, options] of Object.entries({
    'another secret': { headers: forged },
    'another secret and no JSON': { headers: forged, body: 'payment=p1' },
    'another secret and no body': { headers: forged, body: '' },
    'no signature': { headers: { 'Payment-Signature': undefined } },
    'no time': { headers: { 'Payment-Time': undefined } },
    'a short signature': { headers: { 'Payment-Signature': signature.slice(0, 10) } },
    'a signature that is no hex': { headers: { 'Payment-Signature': 'z'.repeat(64) } },
    'a signature of another time': { headers: { 'Payment-Time': String(NOON + 1) } },
    'a signature of the body alone': {
      headers: { 'Payment-Signature': createHmac('sha256', SECRET).update(body).digest('hex') },
    },
    'an old message': { time: NOON - 360 },
    'a message from the future': { time: NOON + 360 },
    'a time that is no number': { time: 'now' },
  })) {
    const answer = await notify(office, 'p1', { body, ...options });
    assert.equal(answer.status, 401, name);
    assert.ok(answer.body.error, name);
  }
  assert.deepEqual(service.asked, []);
  assert.equal(await paid(office), 0);
  assert.equal((await notify(office, 'p1', { body, time: NOON - 240 })).status, 200);
  assert.equal(await paid(office), 5000);
  service.payments.p2 = euros(100);
  assert.equal((await notify(office, 'p2', { time: NOON + 240 })).status, 200);
  assert.equal(await paid(office), 5100);
});

test('a payment is booked once, however often they tell us', async (t) => {
  let waiting = [];
  const service = await startService(t, {
    payments: { p1: euros(5000), p2: euros(5000), p3: euros(300) },
    // Holds the first two questions back until both are there, or for a second if only one comes.
    answer: (response, count) => {
      if (count > 2) return false;
      const reply = () => response.writeHead(200).end(JSON.stringify({ payment: 'p1', ...euros(5000) }));
      waiting.push(reply);
      const release = () => {
        for (const each of waiting) each();
        waiting = [];
      };
      if (count === 2) release();
      else setTimeout(release, 1000);
      return true;
    },
  });
  let office = await start(t, service);
  const both = await Promise.all([notify(office, 'p1'), notify(office, 'p1', { time: NOON + 1 })]);
  assert.deepEqual(
    both.map(({ status }) => status),
    [200, 200],
  );
  assert.equal(await paid(office), 5000);
  assert.equal((await notify(office, 'p1', { time: NOON + 2 })).status, 200);
  assert.equal(await paid(office), 5000);

  office = await office.restart();
  assert.equal((await notify(office, 'p1')).status, 200);
  assert.equal(await paid(office), 5000, 'also after a restart');
  // Another payment and one by hand of the same amount are money of their own.
  assert.equal((await notify(office, 'p2')).status, 200);
  assert.equal((await office.post('/invoices/12/payments', { amountCents: 5000 })).status, 201);
  assert.equal(await paid(office), 15000);
});

test('a payment that is not paid is not booked, but it can still become paid', async (t) => {
  const service = await startService(t, { payments: { p1: euros(5000, { status: 'pending' }) } });
  const office = await start(t, service);
  for (const status of ['pending', 'failed']) {
    service.payments.p1.status = status;
    assert.equal((await notify(office, 'p1')).status, 200, status);
    assert.equal(await paid(office), 0, status);
  }
  service.payments.p1.status = 'paid';
  assert.equal((await notify(office, 'p1')).status, 200);
  assert.equal(await paid(office), 5000);
});

test('when the service has trouble nothing is booked and the next message works', async (t) => {
  let trouble;
  const service = await startService(t, {
    payments: { p1: euros(5000) },
    answer: (response) => trouble?.(response),
  });
  const office = await start(t, service);
  const full = JSON.stringify({ payment: 'p1', ...euros(5000) });
  for (const [name, answer] of Object.entries({
    'an error': (response) => response.writeHead(500).end(full),
    'not found': (response) => response.writeHead(404).end('{}'),
    'a page': (response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Maintenance</h1>'),
    'no status': (response) => response.writeHead(200).end(JSON.stringify({ ...euros(5000), status: undefined })),
    'an unknown status': (response) => response.writeHead(200).end(JSON.stringify(euros(5000, { status: 'moved' }))),
    'no amount': (response) => response.writeHead(200).end(JSON.stringify(euros(undefined))),
    'an amount of 0': (response) => response.writeHead(200).end(JSON.stringify(euros(0))),
    'an amount below 0': (response) => response.writeHead(200).end(JSON.stringify(euros(-5000))),
    'half a cent': (response) => response.writeHead(200).end(JSON.stringify(euros(3200.5))),
    'an amount in a text': (response) => response.writeHead(200).end(JSON.stringify(euros('5000'))),
    'a broken connection': (response) => response.destroy() ?? true,
  })) {
    trouble = answer;
    const asked = service.asked.length;
    const reply = await notify(office, 'p1');
    assert.equal(reply.status, 503, name);
    assert.ok(reply.body.error, name);
    assert.equal(service.asked.length, asked + 1, `${name}: one question only`);
    assert.equal(await paid(office), 0, name);
  }
  trouble = undefined;
  assert.equal((await notify(office, 'p1')).status, 200);
  assert.equal(await paid(office), 5000);
});

test('it waits for a slow answer, but only as long as it should', async (t) => {
  let answer = (response) => void setTimeout(() => response.end(JSON.stringify({ payment: 'p1', ...euros(5000) })), 2000);
  const service = await startService(t, { answer: (response) => answer(response) ?? true });
  const patient = await start(t, service);
  assert.equal((await notify(patient, 'p1')).status, 200);
  assert.equal(await paid(patient), 5000);

  const hasty = await start(t, service, { payments: { url: service.url, secret: SECRET, timeoutMs: 2000 } });
  for (const [name, hang] of Object.entries({
    silence: () => undefined,
    'half an answer': (response) => void response.writeHead(200).write('{ "payment": "p1", '),
    'an answer that comes in small pieces and never ends': (response) => {
      response.writeHead(200).write('{ "payment": "p1", ');
      const pieces = setInterval(() => response.write(' '), 300);
      response.on('close', () => clearInterval(pieces));
    },
  })) {
    answer = hang;
    // Less than the usual ten seconds, so it can only be the timeout that ended it.
    let timer;
    const tooLong = new Promise((resolve) => {
      timer = setTimeout(resolve, 8000, { status: 'no answer after 8 seconds' });
    });
    const { status } = await Promise.race([notify(hasty, 'p1'), tooLong]);
    clearTimeout(timer);
    assert.equal(status, 503, name);
    assert.equal(await paid(hasty), 0, name);
  }
});

test('without a time limit of our own it waits ten seconds', async (t) => {
  const slow = await startService(t, {
    answer: (response) => void setTimeout(() => response.end(JSON.stringify({ payment: 'p1', ...euros(5000) })), 5000) ?? true,
  });
  const silent = await startService(t, { answer: () => true });
  const usual = ({ url }) => start(t, { url }, { payments: { url, secret: SECRET } });
  const [patient, waiting] = [await usual(slow), await usual(silent)];
  const started = performance.now();
  let timer;
  const tooLong = new Promise((resolve) => {
    timer = setTimeout(resolve, 30_000, { status: 'no answer after 30 seconds' });
  });
  const [answered, gaveUp] = await Promise.all([
    notify(patient, 'p1'),
    Promise.race([notify(waiting, 'p1').then((reply) => ({ ...reply, after: performance.now() - started })), tooLong]),
  ]);
  clearTimeout(timer);
  assert.equal(answered.status, 200, 'an answer after five seconds is in time');
  assert.equal(await paid(patient), 5000);
  assert.equal(gaveUp.status, 503);
  assert.ok(gaveUp.after > 9000, `gave up after ${gaveUp.after} ms`);
  assert.equal(await paid(waiting), 0);
});

test('an invoice that we do not have is a 404', async (t) => {
  const service = await startService(t, { payments: { p1: euros(5000, { invoice: 99 }) } });
  const office = await start(t, service);
  const { status, body } = await notify(office, 'p1');
  assert.equal(status, 404);
  assert.ok(body.error);
  assert.equal(await paid(office), 0);
  service.payments.p1.invoice = 12;
  assert.equal((await notify(office, 'p1')).status, 200);
  assert.equal(await paid(office), 5000);
});

test('without a url or a secret only the new address is off', async (t) => {
  for (const payments of [undefined, { url: 'http://127.0.0.1:9' }, { secret: SECRET }]) {
    const office = await openOffice(t, { entries, today: '2026-09-10', payments });
    const { status, body } = await notify(office, 'p1');
    assert.equal(status, 503);
    assert.ok(body.error);
    assert.equal((await office.post('/invoices/12/payments', { amountCents: 100 })).status, 201);
  }
});

test('the program takes the url and the secret from its environment', async (t) => {
  const service = await startService(t, { payments: { p1: euros(5000) } });
  const dir = mkdtempSync(join(tmpdir(), 'music-school-'));
  const journal = join(dir, 'school.jsonl');
  writeFileSync(journal, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
  const env = { PATH: process.env.PATH, JOURNAL: journal, PORT: '0', PAYMENTS_URL: service.url, PAYMENTS_SECRET: SECRET };
  const program = spawn(process.execPath, ['src/main.js'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(async () => {
    const ended = program.exitCode === null ? once(program, 'exit') : undefined;
    program.kill('SIGKILL');
    await ended;
    rmSync(dir, { recursive: true, force: true });
  });
  let output = '';
  for await (const chunk of program.stdout) {
    output += chunk;
    if (/port \d+/.test(output)) break;
  }
  const address = `http://127.0.0.1:${/port (\d+)/.exec(output)?.[1]}`;
  const ask = async (path, init) => ({ status: (await fetch(address + path, init)).status });
  assert.equal((await notify({ ask }, 'p1', { time: Math.floor(Date.now() / 1000) })).status, 200);
  const invoice = await (await fetch(`${address}/invoices/12`)).json();
  assert.equal(invoice.paidCents, 5000);
});
