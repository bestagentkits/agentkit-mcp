// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { booked, delivered, MONDAY, missed, office, settings, TUESDAY } from './check-helpers.js';

const EMPTY = new Set(['br', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr']);
const NAMED = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', nbsp: ' ' };
const decode = (text) =>
  text.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, decimal, hex, name) =>
    decimal || hex ? String.fromCodePoint(decimal ? Number(decimal) : Number.parseInt(hex, 16)) : (NAMED[name] ?? all),
  );

/** A small tree of a page: elements with `name`, `attributes` and `children`, texts as strings. */
function parse(html) {
  const root = { name: '', attributes: {}, children: [] };
  let open = [root];
  const source = html.replace(/<!--[^]*?-->/g, '').replace(/<(style|title)\b([^>]*)>([^]*?)<\/\1>/gi, (_, name, more, text) => {
    return `<${name}${more}>${text.replaceAll('<', '&lt;')}</${name}>`;
  });
  for (const [, end, tag, attributes = '', text] of source.matchAll(
    /<(\/?)([a-z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+|<)/gi,
  )) {
    if (text !== undefined) {
      open.at(-1).children.push(decode(text));
      continue;
    }
    const name = tag.toLowerCase();
    if (end) {
      const index = open.findLastIndex((element) => element.name === name);
      if (index > 0) open = open.slice(0, index);
      continue;
    }
    // The end of a list item may be left out.
    const item = open.findLastIndex((element) => element.name === 'li');
    if (name === 'li' && item > open.findLastIndex(({ name: list }) => list === 'ol' || list === 'ul')) {
      open = open.slice(0, item);
    }
    const element = { name, attributes: {}, children: [] };
    for (const [, key, double, single, bare] of attributes.matchAll(
      /([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g,
    )) {
      element.attributes[key.toLowerCase()] = decode(double ?? single ?? bare ?? '');
    }
    open.at(-1).children.push(element);
    if (!EMPTY.has(name) && !attributes.endsWith('/')) open.push(element);
  }
  return root;
}

const all = (element, name) =>
  element.children.flatMap((child) =>
    typeof child === 'string' ? [] : [...(child.name === name ? [child] : []), ...all(child, name)],
  );
const rawText = (element) =>
  element.children
    .map((child) => {
      if (typeof child === 'string') return child;
      return child.name === 'style' || child.name === 'title' ? '' : ` ${rawText(child)} `;
    })
    .join('');
const textOf = (element) => rawText(element).replace(/\s+/g, ' ').trim();
const titleOf = (page) => (all(page, 'title')[0]?.children.join('') ?? '').replace(/\s+/g, ' ').trim();

/** The sheet of the red van with `parcels` in the order of the plan. */
async function sheet(parcels, scans = [], day = MONDAY) {
  const stops = parcels.map(({ parcel }, index) => ({ parcel: parcel.id, arrive: `1${index}:07`, leave: `1${index}:12` }));
  const plan = { type: 'planned', at: `${day}T07:00:00`, day, rounds: [{ van: 'red', stops }], left: [] };
  const { text: html } = await office([...parcels, plan, ...scans]).done(['sheet', day, 'red']);
  const page = parse(html);
  const items = all(page, 'ol')[0]?.children.filter(({ name }) => name === 'li') ?? [];
  if (parcels.length > 0) assert.equal(items.length, parcels.length, 'the numbered list has every stop');
  return { html, page, text: textOf(page), items, texts: items.map(textOf) };
}

const three = [
  booked('P1', 'Ines', 10, { from: '09:15', until: '10:45', kilos: 12.5, phone: '+1 (555) 01-00' }),
  booked('P2', 'Otto', 20, { from: '10:30', until: '12:00', kilos: 3, phone: '', note: 'ring twice' }),
  booked('P3', 'Uma', 30, { phone: '555-0103' }),
];
const at = (time, day = MONDAY) => `${day}T${time}`;

test('the stops are a numbered list with everything a driver needs', async () => {
  const { texts } = await sheet([three[1], three[0], three[2]]);
  for (const [index, parts] of [
    ['10:07', '10:30', '12:00', 'Otto', 'Otto House'],
    ['11:07', '09:15', '10:45', 'Ines', 'Ines House', '+1 (555) 01-00'],
    ['12:07', '08:00', '17:00', 'Uma', 'Uma House', '555-0103'],
  ].entries()) {
    for (const part of parts) assert.ok(texts[index].includes(part), `stop ${index + 1} has ${part}`);
  }
  assert.match(texts[0], /\b3(\.0)? ?kg/);
  assert.match(texts[1], /\b12\.5 ?kg/);
});

test('a tap on the phone number calls it', async () => {
  const { items } = await sheet(three);
  const calls = items.map((item) =>
    all(item, 'a')
      .map(({ attributes }) => attributes.href ?? '')
      .filter((href) => /^tel:/i.test(href)),
  );
  assert.deepEqual(
    calls.map((links) => links.map((link) => link.replace(/^tel:|[-.()]/gi, ''))),
    [['+15550100'], [], ['5550103']],
  );
});

test('a note is called a note, and only where there is one', async () => {
  const { texts } = await sheet(three);
  assert.match(texts[1], /\bnote\b.*ring twice/i);
  assert.doesNotMatch(texts[0], /\bnote\b/i);
  assert.doesNotMatch(texts[2], /\bnote\b/i);
});

test('words say what is done, what is next and how far the driver is', async () => {
  const start = await sheet(three);
  assert.match(start.text, /\b0 of 3 done\b/i);
  assert.deepEqual(
    start.texts.map((text) => /next stop/i.test(text)),
    [true, false, false],
  );
  assert.ok(start.texts.every((text) => !/\b(delivered|missed)\b[^a-z]*\d\d:\d\d/i.test(text)));

  const scans = [missed('P1', at('09:20:40'), 'gate locked'), delivered('P3', at('11:42:05'))];
  const middle = await sheet(three, scans);
  assert.match(middle.text, /\b2 of 3 done\b/i);
  assert.match(middle.texts[0], /\bmissed\b/i);
  assert.ok(middle.texts[0].includes('09:20') && middle.texts[0].includes('gate locked'));
  assert.doesNotMatch(middle.texts[0], /\bdelivered\b/i);
  assert.match(middle.texts[2], /\bdelivered\b/i);
  assert.ok(middle.texts[2].includes('11:42'));
  assert.doesNotMatch(middle.texts[2], /\bmissed\b/i);
  assert.deepEqual(
    middle.texts.map((text) => /next stop/i.test(text)),
    [false, true, false],
  );

  const end = await sheet(three, [...scans, delivered('P2', at('11:00:00'))]);
  assert.match(end.text, /\b3 of 3 done\b/i);
  assert.ok(end.texts.every((text) => !/next stop/i.test(text)));
});

test('how far the driver is stands above the list', async () => {
  const { html } = await sheet(three);
  const before = parse(html.slice(0, html.search(/<ol\b/i)));
  assert.match(textOf(before), /\b0 of 3 done\b/i);
});

test('the third visit without success today is missed as well', async () => {
  const scans = ['09:00:00', '10:00:00', '11:00:00'].map((time) => missed('P1', at(time), 'gate locked'));
  const { text, texts } = await sheet(three, scans);
  assert.match(text, /\b1 of 3 done\b/i);
  assert.match(texts[0], /\bmissed\b/i);
});

test('a parcel that was missed on an earlier day is still to be done', async () => {
  const { text, texts } = await sheet(three, [missed('P1', at('09:20:00'))], TUESDAY);
  assert.match(text, /\b0 of 3 done\b/i);
  assert.match(texts[0], /next stop/i);

  // Today nobody was home again, so now it is done for today.
  const again = await sheet(three, [missed('P1', at('09:20:00')), missed('P1', at('09:40:00', TUESDAY))], TUESDAY);
  assert.match(again.text, /\b1 of 3 done\b/i);
  assert.match(again.texts[0], /\bmissed\b/i);
  assert.ok(again.texts[0].includes('09:40'));
  assert.doesNotMatch(again.texts[0], /next stop/i);
});

test('a parcel that was delivered on another day is done', async () => {
  const { text, texts } = await sheet(three, [delivered('P1', at('17:00:00'))], TUESDAY);
  assert.match(text, /\b1 of 3 done\b/i);
  assert.match(texts[0], /\bdelivered\b/i);
  assert.deepEqual(
    texts.map((stop) => /next stop/i.test(stop)),
    [false, true, false],
  );
});

test('a van without stops has a page that says so', async () => {
  const { text } = await sheet([]);
  assert.match(text, /no stops/i);
});

test('what people typed shows up as they typed it', async () => {
  const typed = booked('P1', 'Ines <i>Orr</i>', 10, {
    address: '4 "Mill" & Co',
    phone: '555 0100 <u>bell</u>',
    note: "<b>dog</b> & cat's",
  });
  const { texts, page } = await sheet([typed], [missed('P1', at('09:00:00'), '<u>gate</u>')]);
  for (const part of ['Ines <i>Orr</i>', '4 "Mill" & Co', '555 0100 <u>bell</u>', "<b>dog</b> & cat's", '<u>gate</u>']) {
    assert.ok(texts[0].includes(part), part);
  }
  assert.equal(all(page, 'u').length, 0);
});

test('the names of the van and the company show up as they were typed', async () => {
  const van = '<red> &lt; tan & co';
  const name = 'North &lt; <couriers> & sons';
  const typed = { ...settings, name, vans: [{ name: van, kilos: 100 }] };
  const plan = { type: 'planned', at: at('07:00:00'), day: MONDAY, left: [] };
  const rounds = [{ van, stops: [{ parcel: 'P3', arrive: '09:00', leave: '09:05' }] }];
  const { text: html } = await office([three[2], { ...plan, rounds }], { settings: typed }).done(['sheet', MONDAY, van]);
  const page = parse(html);
  const title = titleOf(page);
  assert.ok(title.includes(van), 'the title has the van');
  assert.ok(title.includes(name) || textOf(page).includes(name), 'the title or the text has the company');
  for (const element of ['red', 'couriers']) assert.equal(all(page, element).length, 0, `<${element}> is text`);
});

test('it is a proper page for phone and paper that needs no signal', async () => {
  const { html, page } = await sheet(three);
  assert.ok(all(page, 'html')[0]?.attributes.lang);
  const title = titleOf(page);
  assert.ok(/red/i.test(title) && title.includes(MONDAY), 'the title names the van and the day');
  assert.ok(html.includes('North Couriers'), 'the name of the company is still there');
  const viewport = all(page, 'meta').find(({ attributes }) => /^viewport$/i.test(attributes.name));
  assert.match(viewport?.attributes.content ?? '', /width=device-width/);
  assert.match(html, /break-inside\s*:\s*avoid/, 'a stop stays on one sheet of paper');
  assert.equal(all(page, 'script').length, 0);
  assert.doesNotMatch(html, /@import|url\(\s*["']?(https?:)?\/\//i);
  for (const name of ['link', 'img', 'iframe', 'source']) {
    for (const { attributes } of all(page, name)) {
      assert.match(attributes.href ?? attributes.src ?? 'data:', /^data:/, `${name} loads nothing`);
    }
  }
});
