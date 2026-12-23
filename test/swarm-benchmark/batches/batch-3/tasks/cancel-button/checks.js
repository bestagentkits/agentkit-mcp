// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, cancelled, joined, openOffice, REED } from './check-helpers.js';

const decode = (text) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;|&#0?34;|&#x22;/gi, '"')
    .replace(/&#0?39;|&#x27;|&apos;/gi, "'")
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
const textOf = (html) => decode(html.replace(/<(style|title)\b[^]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' '));

/** Attributes by name, decoded. One without a value is ''. */
const attributesOf = (source) =>
  Object.fromEntries(
    [...source.matchAll(/([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map(
      ([, name, double, single, bare]) => [name.toLowerCase(), decode(double ?? single ?? bare ?? '')],
    ),
  );
const TAG = '((?:"[^"]*"|\'[^\']*\'|[^>"\'])*)';
const elements = (html, name) =>
  [...html.matchAll(new RegExp(`<(${name})\\b${TAG}>([^]*?)</\\1>`, 'gi'))].map(([, , attributes, inner]) => ({
    attributes: attributesOf(attributes),
    inner,
  }));
const voids = (html, name) =>
  [...html.matchAll(new RegExp(`<${name}\\b${TAG}>`, 'gi'))].map(([, attributes]) => attributesOf(attributes));

/** What a screen reader calls the button. */
function nameOf(html, { attributes, inner = '' }) {
  const byId = (id) => textOf(new RegExp(`<(\\w+)\\b[^>]*\\bid=["']?${id}["'\\s>][^]*?</\\1>`).exec(html)?.[0] ?? '');
  if (attributes['aria-labelledby']) return attributes['aria-labelledby'].split(' ').map(byId).join(' ');
  return attributes['aria-label'] || textOf(inner) || attributes.value || attributes.title || '';
}

/** Every button that sends a form, with what it sends and where. */
function buttonsOf(html) {
  return elements(html, 'form').flatMap(({ attributes: form, inner }) => {
    const inputs = voids(inner, 'input');
    const buttons = [
      ...elements(inner, 'button').filter(({ attributes }) => /^(submit)?$/i.test(attributes.type ?? '')),
      ...inputs.filter(({ type }) => /^submit$/i.test(type ?? '')).map((attributes) => ({ attributes })),
    ];
    const fields = inputs.filter(({ type, name }) => name && !/^(submit|button)$/i.test(type ?? ''));
    return buttons.map((button) => {
      const own = button.attributes.name ? [[button.attributes.name, button.attributes.value ?? '']] : [];
      return {
        name: nameOf(html, button),
        method: (button.attributes.formmethod ?? form.method ?? 'get').toLowerCase(),
        action: button.attributes.formaction ?? form.action ?? '',
        body: new URLSearchParams([...fields.map(({ name, value = '' }) => [name, value]), ...own]),
      };
    });
  });
}

/** Texts that a screen reader speaks by itself: a status, an alert, or where the focus is put. */
const announced = (html) =>
  [...html.matchAll(new RegExp(`<(\\w+)\\b${TAG}>`, 'g'))]
    .filter(([, tag, attributes]) => {
      const { role, autofocus, 'aria-live': live } = attributesOf(attributes);
      return tag === 'output' || /^(status|alert)$/.test(role) || /^(polite|assertive)$/.test(live) || autofocus === '';
    })
    .map((match) => textOf(html.slice(match.index).split(new RegExp(`</${match[1]}>`))[0]))
    .join(' ');

async function openPage(office, path = '/families/F1') {
  const { status, type, body } = await office.get(path);
  assert.equal(status, 200);
  assert.match(type, /^text\/html/);
  return { html: body, buttons: buttonsOf(body) };
}
const press = (office, { action, method, body }) => {
  assert.equal(method, 'post');
  return office.ask(new URL(action, `${office.address}/families/F1`).href, { method, body });
};
const isCancelled = async (office, date) => (await office.get(`/days/${date}`)).body.lessons[0].cancelled;

// Four Mondays from 7 September, and Tom once on the 9th.
const entries = [
  REED,
  booked('L1', { until: '2026-09-28' }),
  booked('L2', { student: 'S2', instrument: 'cello', from: '2026-09-09', until: '2026-09-09' }),
  cancelled('L1', '2026-09-21'),
];

test('each lesson that is not cancelled has a button with its own name', async (t) => {
  const { buttons } = await openPage(await openOffice(t, { entries, today: '2026-09-05' }));
  for (const [student, date] of [
    ['Mia', '2026-09-07'],
    ['Tom', '2026-09-09'],
    ['Mia', '2026-09-14'],
    ['Mia', '2026-09-28'],
  ]) {
    const named = buttons.filter(({ name }) => name.includes(date));
    assert.equal(named.length, 1, date);
    assert.ok(named[0].name.includes(student), named[0].name);
  }
  assert.ok(!buttons.some(({ name }) => name.includes('2026-09-21')), 'no button for a cancelled lesson');
});

test('the page says beforehand whether there is a credit', async (t) => {
  // The same page with one lesson, once in time and once too late. A leaflet text on both does not matter.
  const count = async (today, more = {}) => {
    const office = await openOffice(t, { entries: [REED, booked('L1', { until: '2026-09-07' })], today, ...more });
    const text = textOf((await openPage(office)).html);
    return { yes: text.split('will be credited').length, no: text.split('will not be credited').length };
  };
  const [early, inTime, late, sameDay] = [
    await count('2026-08-20'),
    await count('2026-09-05'),
    await count('2026-09-06'),
    await count('2026-09-07'),
  ];
  assert.ok(inTime.yes > late.yes, 'two days before it will be credited');
  assert.ok(late.no > inTime.no, 'one day before it will not be credited');
  assert.deepEqual(early, inTime);
  assert.deepEqual(sameDay, late);
  // In summer it is the next day at the school when it is half past eleven in UTC.
  assert.deepEqual(await count('2026-09-05', { clock: () => new Date('2026-09-05T23:30:00Z') }), late);
  // And with several lessons there is one answer for each.
  const { html } = await openPage(await openOffice(t, { entries, today: '2026-09-06' }));
  const several = textOf(html);
  assert.equal(several.split('will be credited').length - late.yes, 3);
  assert.equal(several.split('will not be credited').length - late.no, 0);
});

test('the button cancels for the family and goes back to its page', async (t) => {
  const office = await openOffice(t, { entries, today: '2026-09-06' });
  const { buttons } = await openPage(office);
  const answer = await press(office, buttons.find(({ name }) => name.includes('2026-09-09')) ?? assert.fail('no button'));
  assert.ok([302, 303].includes(answer.status), `a page that can be reloaded, not ${answer.status}`);
  const target = new URL(answer.location, `${office.address}/families/F1`);
  assert.equal(target.origin, office.address);
  assert.equal(target.pathname, '/families/F1');
  for (let load = 0; load < 2; load += 1) {
    const { html, buttons: left } = await openPage(office, target.href);
    // A reload may still show the message, or not any more.
    if (load === 0) {
      assert.match(announced(html), /cancel?led/i);
      assert.match(announced(html), /2026-09-09/);
    }
    assert.ok(!left.some(({ name }) => name.includes('2026-09-09')));
    assert.ok(left.some(({ name }) => name.includes('2026-09-14')), 'the others are still there');
  }
  assert.equal(await isCancelled(office, '2026-09-09'), true);
  assert.equal(await isCancelled(office, '2026-09-14'), false);
});

test('it follows the credit rule of a family', async (t) => {
  const office = await openOffice(t, { entries, today: '2026-08-31' });
  await office.post('/invoices', { month: '2026-09' });
  office.moveTo('2026-09-06');
  for (const date of ['2026-09-07', '2026-09-14']) {
    const { buttons } = await openPage(office);
    await press(office, buttons.find(({ name }) => name.includes(date)) ?? assert.fail(`no button for ${date}`));
  }
  const [october] = (await office.post('/invoices', { month: '2026-10' })).body.invoices;
  assert.deepEqual(
    october.credits.map(({ date }) => date),
    ['2026-09-14'],
  );
});

/** What is announced when nobody was faster. */
async function usualMessage(t) {
  const office = await openOffice(t, { entries, today: '2026-09-01' });
  const button = (await openPage(office)).buttons.find(({ name }) => name.includes('2026-09-14'));
  const { location } = await press(office, button);
  return announced((await openPage(office, new URL(location, `${office.address}/families/F1`).href)).html);
}

test('a colleague who was faster leads to a page with a message', async (t) => {
  const office = await openOffice(t, { entries, today: '2026-09-01' });
  const { buttons } = await openPage(office);
  const button = buttons.find(({ name }) => name.includes('2026-09-14')) ?? assert.fail('no button');
  assert.equal((await office.post('/lessons/L1/cancellations', { date: '2026-09-14', by: 'school' })).status, 201);
  let answer = await press(office, button);
  if ([302, 303].includes(answer.status)) {
    answer = await office.get(new URL(answer.location, `${office.address}/families/F1`).href);
  }
  assert.match(answer.type, /^text\/html/);
  assert.match(textOf(answer.body), /Reed/);
  assert.match(announced(answer.body), /cancel?led/i);
  assert.notEqual(announced(answer.body), await usualMessage(t), 'it says that somebody else was faster');
  assert.ok(buttonsOf(answer.body).some(({ name }) => name.includes('2026-09-28')), 'the page can be used further');
});

test('names appear as they were typed', async (t) => {
  const joan = joined('F1', 'Reed', { S1: 'Joan "Jo" <Junior>' });
  const { html, buttons } = await openPage(await openOffice(t, { entries: [joan, booked('L1')] }));
  assert.ok(buttons.length > 0, 'there are buttons');
  assert.ok(buttons.some(({ name }) => name.includes('Joan "Jo" <Junior>')), buttons[0].name);
  assert.ok(!html.includes('<Junior>'));
});

test('only pressing cancels, and the page needs no script and no other server', async (t) => {
  const office = await openOffice(t, { entries });
  const { html, buttons } = await openPage(office);
  assert.ok(buttons.length > 0, 'there are buttons');
  for (const { action, method, body } of buttons) {
    assert.equal(method, 'post');
    const url = new URL(action, `${office.address}/families/F1`);
    await office.get(url.href);
    await office.get(`${url.pathname}?${body}`);
  }
  for (const date of ['2026-09-07', '2026-09-09', '2026-09-14']) assert.equal(await isCancelled(office, date), false);
  assert.doesNotMatch(html, /<script|\son\w+=|(?:src|href)=["']?(?:https?:)?\/\//i);
});

test('the phone app still cancels with JSON', async (t) => {
  const office = await openOffice(t, { entries });
  assert.ok((await openPage(office)).buttons.length > 0, 'there are buttons');
  const answer = await office.post('/lessons/L1/cancellations', { date: '2026-09-14', by: 'family' });
  assert.equal(answer.status, 201);
  assert.partialDeepStrictEqual(answer.body, { lesson: 'L1', date: '2026-09-14', by: 'family', credited: true });
  const again = await office.post('/lessons/L1/cancellations', { date: '2026-09-14', by: 'family' });
  assert.equal(again.status, 409);
  assert.ok(again.body.error);
});
