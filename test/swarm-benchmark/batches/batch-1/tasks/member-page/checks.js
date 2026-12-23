// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { book, desk, members, openLoan } from './check-helpers.js';

const state = {
  items: [book('I1', 'Emma'), book('I2', 'Fish & "Chips" <i>'), book('I3', 'Metropolis', { kind: 'film' })],
  members: [...members, { id: 'M5', name: 'Bobby <b>Tables</b>', email: 'bobby@example.com' }],
  loans: [
    openLoan('L1', 'I1', 'M1', '2026-03-18'),
    openLoan('L2', 'I2', 'M5', '2026-03-30'),
    openLoan('L3', 'I3', 'M1', '2026-03-19', 'film'),
    { ...openLoan('L4', 'I2', 'M2', '2026-03-10'), returnedAt: '2026-03-09T17:00:00.000Z' },
  ],
};

async function open(url) {
  const answer = await desk('2026-03-20T17:00:00Z', state).get(url);
  assert.equal(answer.type, 'text/html', `${url} is a page`);
  return { status: answer.status, html: answer.body };
}

const decode = (text) =>
  text
    .replace(/<[^>]*>/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;|&#34;|&#x22;/gi, '"')
    .replace(/&#0?39;|&#x27;|&apos;/gi, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
const elements = (html, name) =>
  [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)</${name}>`, 'gi'))].map(([, attributes, inner]) => ({
    attributes,
    inner,
    text: decode(inner),
  }));
const attribute = (attributes, name) =>
  new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
    .exec(attributes)
    ?.slice(1)
    .find((value) => value !== undefined);

function assertLookupForm(html) {
  const form = elements(html, 'form').find((candidate) => attribute(candidate.attributes, 'action') === '/members');
  assert.ok(form, 'a form goes to /members');
  assert.match(attribute(form.attributes, 'method') ?? 'get', /^get$/i);
  const input = /<input\b([^>]*\bname\s*=\s*["']?id\b[^>]*)>/i.exec(form.inner);
  assert.ok(input, 'the form has the field id');
  const label = elements(form.inner, 'label').find(
    ({ attributes, inner }) =>
      inner.includes(input[0]) ||
      (attribute(attributes, 'for') && attribute(attributes, 'for') === attribute(input[1], 'id')),
  );
  assert.ok(label?.text, 'the field has a label');
}

test('open loans are a table with a caption, headers, a row each and a total', async () => {
  const { status, html } = await open('/members/M1');
  assert.equal(status, 200);
  const [table] = elements(html, 'table');
  assert.ok(table, 'there is a table');
  assert.ok(elements(table.inner, 'caption')[0]?.text);
  // Without a scope, a header cell in the first row is a column header as well.
  const headers = elements(elements(table.inner, 'tr')[0]?.inner ?? '', 'th');
  assert.equal(headers.length, 3);
  assert.ok(headers.every(({ attributes }) => /^(col)?$/i.test(attribute(attributes, 'scope') ?? '')));
  const rows = elements(table.inner, 'tr').map((row) => row.text);
  const emma = rows.filter((row) => row.includes('Emma'));
  assert.equal(emma.length, 1);
  assert.match(emma[0], /2026-03-18.*\$0\.50/);
  assert.match(rows.find((row) => row.includes('Metropolis')) ?? '', /2026-03-19.*\$1\.00/);
  assert.match(decode(html), /Total late fees\s*: \$1\.50/);
  assertLookupForm(html);
});

test('a member without open loans gets a sentence and no table', async () => {
  const { html } = await open('/members/M2');
  assert.match(decode(html), /No books on loan/);
  assert.equal(elements(html, 'table').length, 0);
});

test('names and titles show up as typed', async () => {
  const { html } = await open('/members/M5');
  assert.ok(!/<b>Tables|Chips\S* <i>/i.test(html), 'typed markup is not markup');
  assert.ok(elements(html, 'h1')[0].text.includes('Bobby <b>Tables</b>'));
  assert.ok(decode(html).includes('Fish & "Chips" <i>'));
  assert.ok(elements(html, 'title')[0].text.includes('Bobby <b>Tables</b>'));
});

test('the form shows the page of the number that was typed', async () => {
  const { status, html } = await open('/members?id=M2');
  assert.equal(status, 200);
  assert.ok(elements(html, 'h1')[0].text.includes('Ben'));
  const empty = await open('/members');
  assert.equal(empty.status, 200);
  assertLookupForm(empty.html);
  assert.doesNotMatch(empty.html, /role=["']?alert/);
});

test('an unknown number is a page that says so and lets the desk try again', async () => {
  for (const url of ['/members/M9%3Ci%3E', '/members?id=M9%3Ci%3E']) {
    const { status, html } = await open(url);
    assert.equal(status, 404);
    const alert = [...html.matchAll(/<(\w+)\b([^>]*)>/g)].find(([, , attributes]) =>
      /^(alert|status|assertive|polite)$/.test(
        attribute(attributes, 'role') ?? attribute(attributes, 'aria-live') ?? '',
      ),
    );
    assert.ok(alert, 'the message is announced');
    assert.ok(decode(html).includes('M9<i>'));
    assert.ok(!html.includes('M9<i>'));
    assertLookupForm(html);
  }
});

test('it is a proper page that loads nothing from elsewhere', async () => {
  const { html } = await open('/members/M1');
  assert.match(html, /<html\b[^>]*\blang=/i);
  assert.match(html, /<meta\b[^>]*name=["']?viewport/i);
  assert.doesNotMatch(html, /https?:\/\/|<script/i);
});
