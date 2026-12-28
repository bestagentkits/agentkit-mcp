// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, cancelled, joined, openOffice, REED } from './check-helpers.js';

const NAMED = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', amp: '&' };
const decode = (text) =>
  text.replace(/&(?:#x([\da-f]+)|#(\d+)|(lt|gt|quot|apos|nbsp|amp));/gi, (_, hex, number, name) =>
    name ? NAMED[name.toLowerCase()] : String.fromCodePoint(hex ? Number.parseInt(hex, 16) : Number(number)),
  );
const tidy = (text) => text.replace(/\s+/g, ' ').trim();

/** Attributes by name, decoded. One without a value is ''. */
const attributesOf = (source) =>
  Object.fromEntries(
    [...source.matchAll(/([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)].map(
      ([, name, double, single, bare]) => [name.toLowerCase(), decode(double ?? single ?? bare ?? '')],
    ),
  );

const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
const INLINE = /^(a|abbr|b|bdi|bdo|code|data|del|em|font|i|ins|label|mark|output|q|s|samp|small|span|strong|sub|sup|time|u|wbr)$/;
/** Elements that HTML allows to leave open: which ones a new element ends, and where the search stops. */
const ENDS = [
  [/^li$/, /^li$/, /^(ul|ol|menu)$/],
  [/^(dt|dd)$/, /^(dt|dd)$/, /^dl$/],
  [/^(td|th)$/, /^(td|th)$/, /^(tr|table)$/],
  [/^(tr|tbody|tfoot)$/, /^tr$/, /^table$/],
  [/^(address|article|aside|div|dl|fieldset|footer|form|h[1-6]|header|hr|main|nav|ol|p|section|table|ul)$/, /^p$/, /^(button|td|th|li)$/],
];

/** The page as a tree of { tag, attributes, parent, children }, in which texts are strings. */
function parse(html) {
  const root = { tag: '', attributes: {}, parent: null, children: [] };
  let open = root;
  /** Closes up to the innermost open element that `isIt`, unless `stop` comes first. */
  const close = (isIt, stop = () => false) => {
    for (let element = open; element !== root && !stop(element.tag); element = element.parent) {
      if (isIt(element.tag)) {
        open = element.parent;
        return;
      }
    }
  };
  const TOKEN = /<!--[^]*?-->|<![^>]*>|<(\/?)([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|[^<]+|</gi;
  for (let token = TOKEN.exec(html); token; token = TOKEN.exec(html)) {
    const [source, slash, name, attributes] = token;
    if (source.startsWith('<!')) continue;
    const tag = name?.toLowerCase();
    if (!tag) open.children.push(decode(source));
    else if (slash) close((other) => other === tag);
    else {
      for (const [starts, ended, stop] of ENDS) {
        if (starts.test(tag)) close((other) => ended.test(other), (other) => stop.test(other));
      }
      const element = { tag, attributes: attributesOf(attributes), parent: open, children: [] };
      open.children.push(element);
      if (/^(script|style|title|textarea)$/.test(tag)) {
        const end = html.slice(TOKEN.lastIndex).search(new RegExp(`</${tag}`, 'i'));
        element.children.push(html.slice(TOKEN.lastIndex, end < 0 ? undefined : TOKEN.lastIndex + end));
        TOKEN.lastIndex = end < 0 ? html.length : html.indexOf('>', TOKEN.lastIndex + end) + 1;
      } else if (!VOID.test(tag)) open = element;
    }
  }
  return root;
}
/** All elements of the page in their order. */
const elementsOf = (element) =>
  element.children.filter((child) => typeof child !== 'string').flatMap((child) => [child, ...elementsOf(child)]);
const isSubmit = ({ tag, attributes: { type = '' } }) =>
  tag === 'button' ? !/^(button|reset)$/i.test(type) : tag === 'input' && /^submit$/i.test(type);

/** The text that a person sees, or with `spoken` the one that a screen reader reads. */
function textOf(element, spoken = false) {
  const read = (child) => {
    if (typeof child === 'string') return child;
    const { tag, attributes } = child;
    if (/^(script|style|title|template)$/.test(tag)) return '';
    if (spoken && attributes['aria-hidden'] === 'true') return '';
    if (tag === 'img') return spoken ? (attributes.alt ?? '') : '';
    if (isSubmit(child) && tag === 'input') return ` ${attributes.value ?? ''} `;
    const inner = child.children.map(read).join('');
    return INLINE.test(tag) ? inner : ` ${inner} `;
  };
  return tidy(read(element));
}

/** What a screen reader calls the button. */
function nameOf(all, button) {
  const { attributes } = button;
  const labels = tidy(attributes['aria-labelledby'] ?? '').split(' ').filter(Boolean);
  const named = labels.map((id) => all.find((element) => element.attributes.id === id)).filter(Boolean);
  const label = tidy(named.map((element) => element.attributes['aria-label'] || textOf(element, true)).join(' '));
  return label || tidy(attributes['aria-label'] ?? '') || textOf(button, true) || tidy(attributes.title ?? '');
}

/** The form that a button or a field belongs to, wherever it stands. */
function formOf(all, control) {
  const { form } = control.attributes;
  if (form !== undefined) return all.find(({ tag, attributes }) => tag === 'form' && attributes.id === form);
  let element = control.parent;
  while (element && element.tag !== 'form') element = element.parent;
  return element ?? undefined;
}

/** Every button that sends a form, with what it sends and where. */
function buttonsOf(html) {
  const all = elementsOf(parse(html));
  return all.filter(isSubmit).flatMap((button) => {
    const form = formOf(all, button);
    if (!form) return [];
    const isSent = (field) =>
      field.tag === 'input' &&
      field.attributes.name &&
      !isSubmit(field) &&
      !/^(button|reset|image)$/i.test(field.attributes.type ?? '') &&
      !(/^(checkbox|radio)$/i.test(field.attributes.type ?? '') && field.attributes.checked === undefined) &&
      field.attributes.disabled === undefined;
    const fields = all.filter((field) => (isSent(field) || (field === button && field.attributes.name)) && formOf(all, field) === form);
    return [
      {
        name: nameOf(all, button),
        method: (button.attributes.formmethod ?? form.attributes.method ?? 'get').toLowerCase(),
        action: button.attributes.formaction ?? form.attributes.action ?? '',
        body: new URLSearchParams(fields.map(({ attributes: { name, value = '' } }) => [name, value])),
      },
    ];
  });
}

/** Whether the focus can land on the element. */
const takesFocus = ({ tag, attributes: { tabindex, href, type, disabled } }) =>
  /^\s*[-+]?\d/.test(tabindex ?? '') ||
  (tag === 'a' && href !== undefined) ||
  (/^(button|input|select|textarea)$/.test(tag) && disabled === undefined && !/^hidden$/i.test(type ?? ''));

/**
 * Texts that a screen reader speaks by itself: a status, an alert, or where the focus is put. A browser
 * also puts it on the element whose id is at the end of the address, after the #.
 */
function announced({ html, url }) {
  const all = elementsOf(parse(html));
  const id = decodeURIComponent(new URL(url).hash.slice(1));
  const target = id && all.find(({ attributes }) => attributes.id === id);
  return all
    .filter((element) => {
      const { role = '', autofocus, 'aria-live': live = '' } = element.attributes;
      if (element === target && takesFocus(element)) return true;
      // Any value of autofocus switches it on, also "false".
      return element.tag === 'output' || /\b(status|alert)\b/i.test(role) || /^(polite|assertive)$/i.test(live) || autofocus !== undefined;
    })
    .map((element) => textOf(element, true))
    .join(' ');
}

/** Asks like a browser does, which wants a page. The phone app wants JSON and says nothing about it. */
const browse = (office, url, init) =>
  office.ask(url, { ...init, headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } });

async function openPage(office, path = '/families/F1') {
  const url = new URL(path, office.address).href;
  const { status, type, body } = await browse(office, url);
  assert.equal(status, 200);
  assert.match(type, /^text\/html/);
  return { html: body, url, buttons: buttonsOf(body) };
}

/** Presses the button. `url` is the address that the browser shows afterwards. */
async function press(office, { action, method, body }) {
  assert.equal(method, 'post');
  const sentTo = new URL(action, `${office.address}/families/F1`);
  const answer = await browse(office, sentTo.href, { method, body });
  const isRedirect = [302, 303].includes(answer.status);
  const url = isRedirect ? new URL(answer.location, sentTo) : sentTo;
  // A browser keeps what is after the # unless the redirect has its own.
  url.hash ||= sentTo.hash;
  return { ...answer, isRedirect, url: url.href };
}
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

/** How often the page says that there is a credit, and that there is none. */
function countIn(html) {
  const text = textOf(parse(html));
  return { yes: text.split(/will be credited/i).length, no: text.split(/will not be credited/i).length };
}

test('the page says beforehand whether there is a credit', async (t) => {
  // The same page with one lesson, once in time and once too late. A leaflet text on both does not matter.
  const count = async (today, more = {}) => {
    const office = await openOffice(t, { entries: [REED, booked('L1', { until: '2026-09-07' })], today, ...more });
    return countIn((await openPage(office)).html);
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
  // And with several lessons there is one answer for each, however often the page repeats it: three
  // lessons are in time and one is too late.
  const several = countIn((await openPage(await openOffice(t, { entries, today: '2026-09-06' }))).html);
  assert.equal(several.yes - late.yes, 3 * (inTime.yes - late.yes));
  assert.equal(several.no, late.no);
});

test('the button cancels for the family and goes back to its page', async (t) => {
  const office = await openOffice(t, { entries, today: '2026-09-06' });
  const { buttons } = await openPage(office);
  const answer = await press(office, buttons.find(({ name }) => name.includes('2026-09-09')) ?? assert.fail('no button'));
  assert.ok(answer.isRedirect, `a page that can be reloaded, not ${answer.status}`);
  const target = new URL(answer.url);
  assert.equal(target.origin, office.address);
  assert.equal(target.pathname, '/families/F1');
  for (let load = 0; load < 2; load += 1) {
    const page = await openPage(office, target.href);
    // A reload may still show the message, or not any more.
    if (load === 0) {
      assert.match(announced(page), /cancel/i);
      assert.match(announced(page), /2026-09-09/);
    }
    assert.ok(!page.buttons.some(({ name }) => name.includes('2026-09-09')));
    assert.ok(page.buttons.some(({ name }) => name.includes('2026-09-14')), 'the others are still there');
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
  return announced(await openPage(office, (await press(office, button)).url));
}

test('a colleague who was faster leads to a page with a message', async (t) => {
  const office = await openOffice(t, { entries, today: '2026-09-01' });
  const { buttons } = await openPage(office);
  const button = buttons.find(({ name }) => name.includes('2026-09-14')) ?? assert.fail('no button');
  assert.equal((await office.post('/lessons/L1/cancellations', { date: '2026-09-14', by: 'school' })).status, 201);
  const pressed = await press(office, button);
  const { type, body: html } = pressed.isRedirect ? await browse(office, pressed.url) : pressed;
  assert.match(type, /^text\/html/);
  assert.match(textOf(parse(html)), /Reed/);
  const message = announced({ html, url: pressed.url });
  assert.match(message, /cancel/i);
  assert.notEqual(message, await usualMessage(t), 'it says that somebody else was faster');
  assert.ok(buttonsOf(html).some(({ name }) => name.includes('2026-09-28')), 'the page can be used further');
});

test('names appear as they were typed', async (t) => {
  const joan = joined('F1', 'Reed', { S1: 'Joan "Jo" <Junior>' });
  const { html, buttons } = await openPage(await openOffice(t, { entries: [joan, booked('L1')] }));
  assert.ok(buttons.length > 0, 'there are buttons');
  assert.ok(buttons.some(({ name }) => name.includes('Joan "Jo" <Junior>')), buttons[0].name);
  const page = parse(html);
  assert.ok(textOf(page).includes('Joan "Jo" <Junior>'), 'the page shows the name');
  assert.ok(!elementsOf(page).some(({ tag }) => tag === 'junior'), 'a name is not an element');
});

test('only pressing cancels, and the page needs no script and no other server', async (t) => {
  const office = await openOffice(t, { entries });
  const { html, buttons } = await openPage(office);
  assert.ok(buttons.length > 0, 'there are buttons');
  for (const { action, method, body } of buttons) {
    assert.equal(method, 'post');
    const url = new URL(action, `${office.address}/families/F1`);
    await browse(office, url.href);
    await browse(office, `${url.pathname}?${body}`);
  }
  for (const date of ['2026-09-07', '2026-09-09', '2026-09-14']) assert.equal(await isCancelled(office, date), false);
  assert.doesNotMatch(html, /(?:url\(|@import)\s*["']?(?:https?:)?\/\//i);
  for (const { tag, attributes } of elementsOf(parse(html))) {
    assert.notEqual(tag, 'script');
    assert.ok(!Object.keys(attributes).some((name) => name.startsWith('on')), `${tag} has a script`);
    // A link that somebody can follow loads nothing by itself.
    const loaded = [attributes.src, attributes.srcset, tag === 'link' ? attributes.href : undefined];
    for (const address of loaded.filter(Boolean)) {
      const { protocol, origin } = new URL(address, office.address);
      assert.ok(protocol === 'data:' || origin === office.address, `${tag} loads ${address}`);
    }
  }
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
