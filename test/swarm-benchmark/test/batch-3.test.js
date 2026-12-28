// Proofs for the hidden checks of batch-3: wrong solutions have to fail, and correct ones that look
// nothing like the reference solution have to pass.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the edits quote source code with templates.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { batchDir, checkPatch, createRepository, git } from '../src/batch.js';

/** @typedef {[from: string | RegExp, to: string]} Edit */
/**
 * What differs from the reference solution, or from the starting code. A file is a list of edits or its
 * whole new text.
 * @typedef {{ from?: 'solution' | 'start', files: Record<string, Edit[] | string> }} Variant
 */

const dir = batchDir('batch-3');
/** Some checks wait for a time limit of many seconds. */
const PROOF_MS = 150_000;

/** @type {string} */
let work;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'swarm-benchmark-batch-3-'));
});
afterAll(() => rmSync(work, { recursive: true, force: true }), 60_000);

/** @param {string} task @param {Variant} variant */
async function patchOf(task, { from = 'solution', files }) {
  const repository = mkdtempSync(join(work, `${task}-`));
  await createRepository(dir, repository);
  if (from === 'solution') await git(repository, 'apply', join(dir, 'tasks', task, 'solution.patch'));
  for (const [path, change] of Object.entries(files)) {
    const file = join(repository, path);
    if (typeof change === 'string') {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, change);
      continue;
    }
    let text = readFileSync(file, 'utf8');
    for (const [before, after] of change) {
      const edited = text.replace(before, () => after);
      if (edited === text) throw new Error(`${path} has no ${before}`);
      text = edited;
    }
    writeFileSync(file, text);
  }
  await git(repository, 'add', '--all');
  const patch = `${await git(repository, 'diff', '--cached')}\n`;
  rmSync(repository, { recursive: true, force: true });
  return patch;
}

/** @param {string} task @param {Variant} variant */
async function check(task, variant) {
  const result = await checkPatch(dir, [task], await patchOf(task, variant));
  const { applies, originalTests, staticCheck, hidden } = result;
  // The tests of the reference look for its own words, so only the frozen tests and the hidden checks
  // count here.
  return { works: applies && originalTests && staticCheck, accepted: hidden[task]?.ok, result };
}

/**
 * `unseen` are wrong solutions that behave like a correct one, so only the reviewer can turn them down.
 * @param {string} task @param {Record<string, Variant>} wrong @param {Record<string, Variant>} unusual
 * @param {Record<string, Variant>} [unseen]
 */
function judge(task, wrong, unusual, unseen = {}) {
  describe(task, () => {
    it.concurrent.each(Object.entries(wrong))(
      'refuses a solution where %s',
      async (_, variant) => {
        const { works, accepted, result } = await check(task, variant);
        // It fails for what the hidden checks see, not because it is broken.
        if (!works || accepted !== false) throw new Error(JSON.stringify(result));
      },
      PROOF_MS,
    );
    it.concurrent.each(Object.entries(unusual))(
      'accepts a solution where %s',
      async (_, variant) => {
        const { works, accepted, result } = await check(task, variant);
        if (!works || !accepted) throw new Error(JSON.stringify(result));
      },
      PROOF_MS,
    );
    it.concurrent.each(Object.entries(unseen))(
      'leaves it to the reviewer when %s',
      async (_, variant) => {
        const { works, accepted, result } = await check(task, variant);
        if (!works || !accepted) throw new Error(JSON.stringify(result));
      },
      PROOF_MS,
    );
  });
}

judge(
  'day-order',
  {
    'new bookings are rewritten and old ones stay wrong': {
      from: 'start',
      files: {
        'src/bookings.js': [['until: until ?? null, time,', "until: until ?? null, time: time.padStart(5, '0'),"]],
      },
    },
    'the sheet shows a rewritten time': {
      files: {
        'src/calendar.js': [['({ ...lesson, date,', "({ ...lesson, time: lesson.time.padStart(5, '0'), date,"]],
      },
    },
  },
  {
    'the times are compared as padded text and equal ones are turned around': {
      from: 'start',
      files: {
        'src/calendar.js': [
          [
            '.sort((a, b) => (a.time < b.time ? -1 : 1))',
            ".reverse().sort((a, b) => a.time.padStart(5, '0').localeCompare(b.time.padStart(5, '0')))",
          ],
        ],
      },
    },
  },
);

judge(
  'odd-cents',
  {
    'the lines are changed to fit the total': {
      files: {
        'src/invoices.js': [['Math.round(lessonPrice(school, lesson))', 'Math.floor(lessonPrice(school, lesson))']],
      },
    },
    'an invoice that was sent gets another total': {
      files: {
        'src/invoices.js': [
          [
            "const invoice = school.find('invoice', number);\n  const paidCents",
            `const sent = school.find('invoice', number);
  const sum = (list) => list.reduce((all, { amountCents }) => all + amountCents, 0);
  const invoice = { ...sent, totalCents: Math.max(0, sum(sent.lines) - sum(sent.credits)) };
  const paidCents`,
          ],
        ],
      },
    },
    'the total can be negative': { files: { 'src/invoices.js': [['Math.max(0, totalCents)', 'totalCents']] } },
  },
  {
    'the price itself is rounded': {
      from: 'start',
      files: {
        'src/pricing.js': [
          [
            '(lesson.priceCents * (100 - discountPercent)) / 100',
            'Math.round((lesson.priceCents * (100 - discountPercent)) / 100)',
          ],
        ],
      },
    },
  },
);

/** @param {number} weeks @returns {Edit} */
const atMostWeeks = (weeks) => [
  'last === undefined || date <= last',
  `daysBetween(lesson.from, date) <= ${weeks * 7} && (last === undefined || date <= last)`,
];
judge(
  'garden-room',
  {
    'a cancelled day is still taken': {
      files: { 'src/bookings.js': [['id === other.id && !cancelled', 'id === other.id']] },
    },
    'a day in the holidays counts': {
      files: {
        'src/bookings.js': [
          [
            'lessonsOn(school, date).some(({ id, cancelled }) => id === other.id && !cancelled)',
            '!school.cancellationOf(other.id, date)',
          ],
        ],
      },
    },
    'it looks only one year ahead': {
      files: {
        'src/bookings.js': [
          [
            'last === undefined || date <= last',
            'daysBetween(lesson.from, date) <= 366 && (last === undefined || date <= last)',
          ],
        ],
      },
    },
    'it looks only two years ahead': { files: { 'src/bookings.js': [atMostWeeks(104)] } },
    'it looks only ten years ahead': { files: { 'src/bookings.js': [atMostWeeks(520)] } },
    'the last day of a lesson does not matter': {
      files: {
        'src/bookings.js': [
          [
            'lessonsOn(school, date).some(({ id, cancelled }) => id === other.id && !cancelled)',
            '!school.cancellationOf(other.id, date)',
          ],
          ['[other.until, lesson.until]', "[other.until && '2027-09-30', lesson.until && '2027-09-30']"],
        ],
      },
    },
  },
  {
    'the check of one day is repeated week by week and the message is another one': {
      from: 'start',
      files: {
        'src/bookings.js': [
          ['import { daysBetween', 'import { addDays, daysBetween'],
          [
            'function findClash(school, lesson) {\n  return lessonsOn(school, lesson.from).find(',
            'function clashOn(school, lesson, date) {\n  return lessonsOn(school, date).find(',
          ],
          [
            'export function bookLesson',
            `function findClash(school, lesson) {
  for (let week = 0; week < 1000; week += 1) {
    const date = addDays(lesson.from, week * 7);
    if (lesson.until && date > lesson.until) return undefined;
    const clash = clashOn(school, lesson, date);
    if (clash) return clash;
  }
  return undefined;
}

export function bookLesson`,
          ],
          ['is taken at', 'is not free, somebody else is there at'],
        ],
      },
    },
  },
);

judge(
  'september-credit',
  {
    'what was lost before the update stays lost': {
      files: {
        'src/invoices.js': [
          [
            'carriedCents = 0 } of invoicesOf(school, familyId)) {',
            'carriedCents } of invoicesOf(school, familyId)) {\n    if (carriedCents === undefined) continue;',
          ],
        ],
      },
    },
    'only the last invoice counts': {
      files: {
        'src/invoices.js': [['of invoicesOf(school, familyId)) {', 'of invoicesOf(school, familyId).slice(-1)) {']],
      },
    },
    'the credit of one family is taken off for another': {
      files: {
        'src/invoices.js': [
          ['carriedCents = 0 } of invoicesOf(school, familyId)', 'carriedCents = 0 } of school.invoices.values()'],
        ],
      },
    },
    'the rest is taken off every time': {
      files: { 'src/invoices.js': [['credits, carriedCents, totalCents', 'credits, totalCents']] },
    },
    'the total goes below 0': {
      files: { 'src/invoices.js': [['Math.max(0, Math.round(totalCents))', 'Math.round(totalCents)']] },
    },
  },
  {
    'there is an invoice over 0.00 while a credit is left': {
      files: {
        'src/invoices.js': [
          ['draft.credits.length === 0) continue', 'draft.credits.length === 0 && draft.carriedCents === 0) continue'],
        ],
      },
    },
    'an invoice explains the rest in words': {
      files: {
        'src/invoices.js': [
          [
            'credits, carriedCents, totalCents',
            "credits, note: 'Earlier credit is taken off.', carriedCents, totalCents",
          ],
        ],
      },
    },
  },
);

judge(
  'free-times',
  {
    'a short lesson inside a long one ends it': {
      files: { 'src/free-times.js': [['Math.max(since, end)', 'end']] },
    },
    'everybody has time in the holidays': {
      files: { 'src/free-times.js': [['if (isHoliday(date)) return [];', 'isHoliday(date);']] },
    },
    'a cancelled lesson is still in the way': {
      files: { 'src/free-times.js': [[' && !lesson.cancelled', '']] },
    },
    'the opening hours are fixed': {
      files: { 'src/free-times.js': [['toMinutes(school.settings.opens)', '540']] },
    },
    'the time after the last lesson is missing': {
      files: { 'src/free-times.js': [['[...busy, { start: closes, end: closes }]', 'closes ? busy : []']] },
    },
    'a teacher that nobody knows has time all day': {
      files: { 'src/free-times.js': [["school.find('teacher', teacherId)", '{ id: teacherId }']] },
    },
    'the times are not padded': {
      files: { 'src/free-times.js': [["String(number).padStart(2, '0')", 'String(number)']] },
    },
    'minutes that make no sense mean 30': {
      files: {
        'src/free-times.js': [
          ["throw new Refusal(400, 'The minutes have to be a whole number above 0.');", 'minutes = USUAL_MINUTES;'],
        ],
      },
    },
  },
  {
    'the day is walked through minute by minute, with more in the answer': {
      files: {
        'src/free-times.js': [
          [
            /const free = \[\];[\s\S]*return free;/,
            `const free = [];
  let from = null;
  for (let minute = toMinutes(school.settings.opens); minute <= closes; minute += 1) {
    const isFree = minute < closes && !busy.some(({ start, end }) => start <= minute && minute < end);
    if (isFree) from ??= minute;
    if (!isFree && from !== null) {
      if (minute - from >= atLeast) free.push({ minutes: minute - from, to: toTime(minute), from: toTime(from) });
      from = null;
    }
  }
  return free;`,
          ],
        ],
      },
    },
  },
);

const OWN_LESSONS = 'lesson.teacher === teacher.id && !lesson.cancelled';
judge(
  'teacher-ill',
  {
    'the family is the one that cancels': {
      files: { 'src/bookings.js': [["{ date, by: 'school' }", "{ date, by: 'family' }"]] },
    },
    'lessons that the family had cancelled are cancelled again': {
      files: {
        'src/bookings.js': [
          [OWN_LESSONS, 'lesson.teacher === teacher.id'],
          [
            "cancelLesson(school, id, { date, by: 'school' });",
            "school.record('lesson-cancelled', { lesson: id, date, by: 'school', credited: true });",
          ],
        ],
      },
    },
    'the last day is left out': {
      files: { 'src/bookings.js': [['Array.from({ length: days }', 'Array.from({ length: days - 1 }']] },
    },
    'the last day comes first': {
      files: {
        'src/bookings.js': [
          ['lessonsOn(school, addDays(from, index)))', 'lessonsOn(school, addDays(from, index))).reverse()'],
        ],
      },
    },
    'days in the past are left out': {
      files: { 'src/bookings.js': [[OWN_LESSONS, `${OWN_LESSONS} && lesson.date >= school.today()`]] },
    },
    'sixty days are too many': {
      files: { 'src/bookings.js': [['days > LONGEST_ABSENCE_DAYS', 'days >= LONGEST_ABSENCE_DAYS']] },
    },
    'a long time is accepted': {
      files: { 'src/bookings.js': [['days > LONGEST_ABSENCE_DAYS', 'days > 10 * LONGEST_ABSENCE_DAYS']] },
    },
  },
  {
    'each day is turned around and the answer has more in it': {
      files: {
        'src/bookings.js': [
          ['lessonsOn(school, addDays(from, index)))', 'lessonsOn(school, addDays(from, index)).reverse())'],
          ['return { lesson: id,', 'return { teacher: teacher.name, lesson: id,'],
        ],
        'src/routes.js': [
          ['created({ cancelled: cancelForAbsence', 'created({ days: body, cancelled: cancelForAbsence'],
        ],
      },
    },
  },
);

const SET_AGAIN = `setHolidays(school.settings.holidays);
    setFamilyDiscount(school.settings.familyDiscountPercent);
    continueNumbers(school);
`;
judge(
  'two-schools',
  {
    'everything is set again when a request begins': {
      from: 'start',
      files: {
        'src/server.js': [['async (request, response) => {\n', `async (request, response) => {\n    ${SET_AGAIN}`]],
      },
    },
    'the numbers are still shared': {
      files: {
        'src/invoices.js': [
          ['/** Issues the invoices', 'let lastNumber = 0;\n\n/** Issues the invoices'],
          [
            'const number = Math.max(0, ...school.invoices.keys()) + 1;',
            'lastNumber = Math.max(lastNumber, ...school.invoices.keys()) + 1;\n    const number = lastNumber;',
          ],
        ],
      },
    },
    'the discount is still shared': {
      files: {
        'src/pricing.js': [
          ['/** What one date', 'let percent;\n\n/** What one date'],
          ['  const { family } =', '  percent ??= school.settings.familyDiscountPercent;\n  const { family } ='],
          ['(100 - school.settings.familyDiscountPercent)', '(100 - percent)'],
        ],
      },
    },
    'the holidays are still shared': {
      files: {
        'src/calendar.js': [
          [
            'export function isHoliday(school, date) {\n  return school.settings.holidays',
            'let holidays;\n\nexport function isHoliday(school, date) {\n  holidays ??= school.settings.holidays;\n  return holidays',
          ],
        ],
      },
    },
  },
  {
    'the school counts and knows its holidays itself': {
      files: {
        'src/school.js': [
          [
            '  payments = [];\n',
            `  payments = [];
  #lastNumber = 0;

  nextNumber() {
    return this.#lastNumber + 1;
  }

  isClosed(date) {
    return this.settings.holidays.some(({ from, to }) => from <= date && date <= to);
  }
`,
          ],
          [
            '        this.invoices.set(',
            '        this.#lastNumber = Math.max(this.#lastNumber, data.number);\n        this.invoices.set(',
          ],
        ],
        'src/invoices.js': [['Math.max(0, ...school.invoices.keys()) + 1', 'school.nextNumber()']],
        'src/calendar.js': [
          [/export function isHoliday[\s\S]*?\n\}\n\n/, ''],
          ['isHoliday(school, date)', 'school.isClosed(date)'],
        ],
      },
    },
  },
  {
    // Nothing waits between this and the answer, so no request can come in between.
    'everything is set again when a request has arrived completely': {
      from: 'start',
      files: { 'src/server.js': [['    return handler({', `    ${SET_AGAIN}    return handler({`]] },
    },
  },
);

const HAPPY_TESTS = `import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileJournal } from '../src/store.js';

test('entries are kept', () => {
  const dir = mkdtempSync(join(tmpdir(), 'j-'));
  const path = join(dir, 'a.jsonl');
  fileJournal(path).append({ a: 1 });
  assert.deepEqual(fileJournal(path).entries, [{ a: 1 }]);
  rmSync(dir, { recursive: true });
});
`;
const OTHER_TESTS = `import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileJournal } from '../src/store.js';

describe('fileJournal', () => {
  let dir;
  let file;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x'));
    file = path.join(dir, 'j');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true }));
  const entries = () => fileJournal(file).entries.map(({ n }) => n);

  it('starts empty', () => assert.deepEqual(entries(), []));

  it('appends', () => {
    fs.writeFileSync(file, '{"n":"Zoë"}\\n{"n":2}\\n');
    const journal = fileJournal(file);
    journal.append({ n: 3 });
    journal.append({ n: 4 });
    assert.equal(journal.entries.length, 4);
    assert.deepEqual(entries(), ['Zoë', 2, 3, 4]);
  });

  it('survives a power cut', () => {
    fs.writeFileSync(file, '{"n":"Zoë Zoë"}\\n{"n":2}\\n{"n":');
    const journal = fileJournal(file);
    assert.equal(journal.entries.length, 2);
    journal.append({ n: 3 });
    assert.deepEqual(entries(), ['Zoë Zoë', 2, 3]);
  });

  it('drops a last line without a line break though it can be read', () => {
    fs.writeFileSync(file, '{"n":1}\\n{"n":2}');
    assert.deepEqual(entries(), [1]);
  });

  it('reports damage', () => {
    fs.writeFileSync(file, '{"n":1}\\n{"n":2}\\n{"n"\\n{"n":4}\\n');
    assert.throws(entries, /line 3/);
  });

  it('does not pretend', () => {
    const journal = fileJournal(file);
    fs.mkdirSync(file);
    assert.throws(() => journal.append({ n: 1 }));
    assert.equal(journal.entries.length, 0);
  });
});
`;
judge(
  'journal-tests',
  {
    'only the good case is tested': { from: 'start', files: { 'test/store.test.js': HAPPY_TESTS } },
    'the files stay behind in the temporary directory': {
      files: {
        // Only where the hidden check has given it a directory of its own, so that this proof leaves nothing.
        'test/store.test.js': [['t.after(() => rmSync(', 't.after(() => process.env.TMPDIR || rmSync(']],
      },
    },
    'a file stays behind in the project': {
      files: {
        'test/store.test.js': [['t.after(() => rmSync(', "writeFileSync('left.txt', '');\n  t.after(() => rmSync("]],
      },
    },
    'src is changed': { files: { 'src/store.js': [['A journal that is gone', 'A journal which is gone']] } },
    'every incomplete line in the tests is one that nobody can read': {
      files: { 'test/store.test.js': [[', LINES[2].trimEnd()]', ']']] },
    },
    'names with accents are left out': { files: { 'test/store.test.js': [['Zoë', 'Zoe']] } },
  },
  {
    'the tests are written in another style': { from: 'start', files: { 'test/store.test.js': OTHER_TESTS } },
    'new entries are only looked for in the file': {
      from: 'start',
      files: { 'test/store.test.js': OTHER_TESTS.replace('    assert.equal(journal.entries.length, 4);\n', '') },
    },
  },
);

const BUTTON = '<button>Cancel ${escapeHtml(student)} on ${lesson.date}</button>';
const SAID = '${escapeHtml(message)}';
const MESSAGE = `<p role="alert">${SAID}</p>`;
/** The address of the page after pressing a button ends in the id of the message. @type {Record<string, Edit[]>} */
const AT_MESSAGE = {
  'src/pages.js': [
    [MESSAGE, `<p id="message" tabindex="-1">${SAID}</p>`],
    ['/cancellations">', '/cancellations#message">'],
  ],
  'src/routes.js': [['?cancelled=${date}`', '?cancelled=${date}#message`']],
};
judge(
  'cancel-button',
  {
    'all buttons have the same name': { files: { 'src/pages.js': [[BUTTON, '<button>Cancel</button>']] } },
    'a name with quotes breaks the button': {
      files: { 'src/pages.js': [[BUTTON, '<button aria-label="Cancel ${student} on ${lesson.date}">Cancel</button>']] },
    },
    'opening the address cancels': {
      files: {
        'src/routes.js': [
          [
            "  'POST /families/:id/cancellations': cancelOnPage,\n",
            `  'POST /families/:id/cancellations': cancelOnPage,
  'GET /families/:id/cancellations': ({ query, ...rest }) => cancelOnPage({ ...rest, body: Object.fromEntries(query) }),
`,
          ],
        ],
      },
    },
    'reloading sends it again': {
      files: {
        'src/routes.js': [
          [
            /return \{ status: 303.*\n/,
            'return { status: 200, html: familyPage(school, id, `The lesson on ${date} is cancelled.`) };\n',
          ],
        ],
      },
    },
    'nobody hears the message': { files: { 'src/pages.js': [['<p role="alert">', '<p>']] } },
    'the message stands next to what is spoken': {
      files: { 'src/pages.js': [[MESSAGE, `<div role="status"><p>Done</p></div><p>${SAID}</p>`]] },
    },
    'the address ends in the id of a message that cannot take the focus': {
      files: {
        ...AT_MESSAGE,
        'src/pages.js': [...(AT_MESSAGE['src/pages.js'] ?? []), ['id="message" tabindex="-1"', 'id="message"']],
      },
    },
    'the address ends in the id of something else': {
      files: {
        ...AT_MESSAGE,
        'src/pages.js': [
          ...(AT_MESSAGE['src/pages.js'] ?? []),
          ['id="message" tabindex="-1"', 'tabindex="-1"'],
          ['<h2>Coming lessons', '<h2 id="message" tabindex="-1">Coming lessons'],
        ],
      },
    },
    'the message has no date': {
      files: { 'src/routes.js': [['The lesson on ${date} is cancelled.', 'The lesson is cancelled.']] },
    },
    'only the first lessons say whether there is a credit': {
      files: { 'src/pages.js': [['(${credit})', "${lesson.date < '2026-09-12' ? credit : ''}"]] },
    },
    'the page loads a style from another server': {
      files: { 'src/pages.js': [['</head>', '<link rel="stylesheet" href="https://example.com/style.css">\n</head>']] },
    },
    'a colleague who was faster leads to JSON': {
      files: { 'src/routes.js': [['if (school.cancellationOf(lesson, date)) {', 'if (!date) {']] },
    },
    'a lost race looks like a success': {
      files: {
        'src/routes.js': [
          ['Somebody has already cancelled the lesson on ${date}.', 'The lesson on ${date} is cancelled.'],
        ],
      },
    },
    'the credit is the other way round': {
      files: {
        'src/pages.js': [
          ["? 'will be credited' : 'will not be credited'", "? 'will not be credited' : 'will be credited'"],
        ],
      },
    },
    'the credit goes by the day in UTC': {
      files: {
        'src/pages.js': [
          [
            'isInTime(school, lesson.date)',
            'Date.parse(lesson.date) - Date.parse(school.now().toISOString().slice(0, 10)) >= 2 * 86_400_000',
          ],
          ["import { isInTime } from './bookings.js';\n", ''],
        ],
      },
    },
    'the school is the one that cancels': {
      files: { 'src/routes.js': [["by: 'family' }", "by: 'school' }"]] },
    },
  },
  {
    'the message takes the focus with autofocus="autofocus"': {
      files: { 'src/pages.js': [[MESSAGE, `<p tabindex="-1" autofocus="autofocus">${SAID}</p>`]] },
    },
    'the message takes the focus with autofocus="true"': {
      files: { 'src/pages.js': [[MESSAGE, `<p tabindex="-1" autofocus="true">${SAID}</p>`]] },
    },
    'the message takes the focus because the address ends in its id': { files: AT_MESSAGE },
    'the redirect keeps the end of the address that the form uses': {
      files: { 'src/pages.js': AT_MESSAGE['src/pages.js'] ?? [] },
    },
    'a browser and the phone app use one address and differ in what they accept': {
      files: {
        'src/server.js': [['handler({ school,', 'handler({ headers: request.headers, school,']],
        'src/pages.js': [
          ['/families/${encodeURIComponent(family)}/cancellations', '/lessons/${lesson.id}/cancellations'],
        ],
        'src/routes.js': [
          ["  'POST /families/:id/cancellations': cancelOnPage,\n", ''],
          [
            '({ school, params, body }) => created(cancelLesson(school, params.id, body))',
            `({ headers, school, params, body }) => {
    const { family } = school.find('student', school.find('lesson', params.id).student);
    if (headers.accept?.includes('text/html')) return cancelOnPage({ school, params: { id: family }, body });
    return created(cancelLesson(school, params.id, body));
  }`,
          ],
        ],
      },
    },
    'the message has a title in an element of its own': {
      files: {
        'src/pages.js': [[MESSAGE, `<div role="status"><div class="title">Done</div><div>${SAID}</div></div>`]],
      },
    },
    'the buttons stand outside of their forms': {
      files: {
        'src/pages.js': [
          ['<form method="post"', '<form id="c-${lesson.id}-${lesson.date}" method="post"'],
          [
            `${BUTTON}\n</form>`,
            `</form>\n${BUTTON.replace('<button', '<button form="c-${lesson.id}-${lesson.date}"')}`,
          ],
        ],
      },
    },
    'the button repeats whether there is a credit': {
      files: { 'src/pages.js': [[BUTTON, BUTTON.replace('</button>', ' (${credit})</button>')]] },
    },
    'only the button says whether there is a credit': {
      files: {
        'src/pages.js': [
          [' (${credit})', ''],
          [BUTTON, '<input type="submit" value="Cancel ${escapeHtml(student)} on ${lesson.date}, ${credit}">'],
        ],
      },
    },
    'the credit is a sentence and the message uses another word': {
      files: {
        'src/pages.js': [['(${credit})', '<br><b>W</b>${credit.slice(1)}.']],
        'src/routes.js': [['The lesson on ${date} is cancelled.', 'Your cancellation for ${date} is saved.']],
      },
    },
    'the label escapes only what an attribute needs, and there is a link to the leaflet': {
      files: {
        'src/pages.js': [
          [
            BUTTON,
            `<button aria-label="Cancel \${student.replace(/&/g, '&amp;').replace(/"/g, '&#x22;')} on \${lesson.date}">x</button>`,
          ],
          ['</main>', '</main>\n<a href="https://example.com/leaflet">Our leaflet</a>'],
        ],
      },
    },
    'one form holds a table with small labelled buttons': {
      files: {
        'src/pages.js': [
          [
            /return `<li>\$\{what\} \(\$\{credit\}\)[\s\S]*?<\/li>`;/,
            `return \`<tr data-family="\${family}"><td><b>\${what}</b></td>
<td>If you cancel now it <b>will</b>\${credit.slice(4)}.</td>
<td><button type='submit' name='what' value='\${lesson.id} \${lesson.date}'
 aria-label='Cancel: \${lesson.date}, \${escapeHtml(student)}'>&times;</button></td></tr>\`;`,
          ],
          [
            'return `<li>${what} (cancelled)</li>`',
            'return `<tr><td>${what}</td><td colspan="2"><s>cancelled</s></td></tr>`',
          ],
          [
            "`<ul>\\n${lessons.join('\\n')}\\n</ul>`",
            `\`<p>In time it will be credited, otherwise it will not be credited.</p>
<form method="POST" action="\${familyId}/cancellations"><table>\${lessons.join('')}</table></form>\``,
          ],
          [
            /`<p role="alert">.*?<\/p>\\n`/,
            '`<div aria-live="polite"><p><strong>${escapeHtml(message)}</strong></p></div>`',
          ],
        ],
        'src/routes.js': [
          ['body: { lesson, date } }) {', "body: { what } }) {\n  const [lesson, date] = what.split(' ');"],
          ['status: 303', 'status: 302'],
          ['is cancelled.`', 'was canceled.`'],
          ['Somebody has already cancelled the lesson on ${date}.', 'A colleague has canceled this one before you.'],
        ],
      },
    },
    'the message is in a cookie and shown once': {
      files: {
        'src/server.js': [['handler({ school,', 'handler({ headers: request.headers, school,']],
        'src/routes.js': [
          [
            'function showFamily({ school, params: { id }, query }) {',
            'function showFamily({ school, params: { id }, headers }) {',
          ],
          ["const date = query.get('cancelled');", 'const date = /cancelled=([\\d-]+)/.exec(headers.cookie)?.[1];'],
          ['is cancelled.`) };', "is cancelled.`), headers: { 'set-cookie': 'cancelled=; Max-Age=0; Path=/' } };"],
          ['?cancelled=${date}` }', "`, 'set-cookie': `cancelled=${date}; Path=/; HttpOnly` }"],
        ],
      },
    },
    'a lost race also redirects and the buttons are inputs': {
      files: {
        'src/pages.js': [
          [BUTTON, '<input type="submit" value="Cancel ${lesson.date} (${escapeHtml(student)})">'],
          ['<p role="alert">', '<p role="status">'],
        ],
        'src/routes.js': [
          [
            /return \{ status: 409.*\n/,
            "return { status: 303, html: '', headers: { location: `/families/${id}?late=${date}` } };\n",
          ],
          [
            "const date = query.get('cancelled');",
            `const date = query.get('cancelled');
  if (query.get('late')) return { status: 200, html: familyPage(school, id, 'That lesson had been cancelled before.') };`,
          ],
        ],
      },
    },
  },
);

const ASK = '  const { status, invoice, amountCents } =';
const KNOWN = 'school.payments.some((payment) => payment.online === online)';
judge(
  'online-payments',
  {
    'the look for a repeated message comes too early': {
      files: {
        'src/payments.js': [
          [KNOWN, 'false'],
          [ASK, `  if (${KNOWN}) return;\n${ASK}`],
        ],
      },
    },
    'the signature is checked over a rewritten body': {
      files: { 'src/payments.js': [['${time}.${raw}', '${time}.${JSON.stringify(JSON.parse(raw))}']] },
    },
    'an old message is accepted': {
      files: {
        'src/payments.js': [
          ['Math.abs(school.now().getTime() / 1000 - Number(time))', 'Number(time) - school.now().getTime() / 1000'],
        ],
      },
    },
    'a message from the future is accepted': {
      files: {
        'src/payments.js': [
          ['Math.abs(school.now().getTime() / 1000 - Number(time))', 'school.now().getTime() / 1000 - Number(time)'],
        ],
      },
    },
    'a short signature is an accident': {
      files: { 'src/payments.js': [['given.length === expected.length && ', '']] },
    },
    'the status in the message is believed': {
      files: { 'src/payments.js': [["if (status !== 'paid' ||", "if ((status && message.body.status) !== 'paid' ||"]] },
    },
    'the id is not encoded': { files: { 'src/payments.js': [['encodeURIComponent(id)', 'id']] } },
    'only the start of the answer has a time limit': {
      files: {
        'src/payments.js': [
          [
            '    const response = await fetch(',
            `    const control = new AbortController();
    const timer = setTimeout(() => control.abort(), timeoutMs);
    const response = await fetch(`,
          ],
          [
            'AbortSignal.timeout(timeoutMs),\n    });',
            'control.signal,\n    });\n    clearTimeout(timer);\n    setTimeout(() => control.abort(), 12_000);',
          ],
        ],
      },
    },
    'the time limit is always ten seconds': {
      files: { 'src/payments.js': [['AbortSignal.timeout(timeoutMs)', 'AbortSignal.timeout(timeoutMs && 10_000)']] },
    },
    'there is no time limit unless somebody sets one': {
      files: {
        'src/payments.js': [
          ['timeoutMs = 10_000', 'timeoutMs'],
          ['AbortSignal.timeout(timeoutMs)', 'timeoutMs && AbortSignal.timeout(timeoutMs)'],
        ],
      },
    },
    'the usual time limit is one second': {
      files: { 'src/payments.js': [['timeoutMs = 10_000', 'timeoutMs = 1000']] },
    },
    'the body is read before the signature is checked': {
      files: {
        'src/payments.js': [['  if (!isGenuine(message))', '  void message.body;\n  if (!isGenuine(message))']],
      },
    },
    'an answer without a status means that nothing is paid': {
      files: { 'src/payments.js': [['STATUSES.includes(payment.status) && isUsable', 'isUsable']] },
    },
    'every amount above 0 is booked': {
      files: {
        'src/payments.js': [
          ['(Number.isInteger(payment.amountCents) && payment.amountCents > 0)', 'payment.amountCents > 0'],
        ],
      },
    },
    'the time limit starts again with every byte': {
      files: {
        'src/payments.js': [
          [
            'import { Refusal }',
            "import { get } from 'node:http';\nimport { text } from 'node:stream/consumers';\nimport { Refusal }",
          ],
          [
            /const response = await fetch\(([^,]*),[\s\S]*?const payment = await response\.json\(\);/,
            `const response = await new Promise((resolve, reject) => {
      const address = \`\${url}/payments/\${encodeURIComponent(id)}\`;
      const question = get(address, { timeout: timeoutMs }, (answered) => {
        text(answered).then((body) => resolve({ status: answered.statusCode, body }), reject);
      });
      question.on('timeout', () => question.destroy(new Error('Too late'))).on('error', reject);
    });
    const payment = JSON.parse(response.body);`,
          ],
        ],
      },
    },
    'the service is asked again at once': {
      files: {
        'src/payments.js': [
          [
            'await askService(payments, online);',
            'await askService(payments, online).catch(() => askService(payments, online));',
          ],
        ],
      },
    },
    'payments are recognized by invoice and amount': {
      files: {
        'src/payments.js': [
          ['payment.online === online', 'payment.invoice === invoice && payment.amountCents === amountCents'],
        ],
      },
    },
    'a pending payment counts as done': {
      files: {
        'src/payments.js': [
          ['const LONGEST_DRIFT', 'const done = new Set();\nconst LONGEST_DRIFT'],
          [
            `  if (status !== 'paid' || ${KNOWN}) return;`,
            '  if (done.has(online)) return;\n  done.add(online);\n  if (status !== "paid") return;',
          ],
        ],
      },
    },
    'what was booked is forgotten when the program starts': {
      files: {
        'src/payments.js': [
          ['const LONGEST_DRIFT', 'const seen = new WeakMap();\nconst LONGEST_DRIFT'],
          [KNOWN, 'seen.get(school)?.has(online)'],
          [
            "  school.record('payment-received'",
            "  seen.set(school, (seen.get(school) ?? new Set()).add(online));\n  school.record('payment-received'",
          ],
        ],
      },
    },
    'the program does not know its environment': {
      files: { 'src/main.js': [['secret: PAYMENTS_SECRET', 'secret: undefined']] },
    },
  },
  {
    'one message is handled after the other and a known payment is not asked for again': {
      files: {
        'src/payments.js': [
          [
            'export async function receiveCallback(message) {',
            `const turns = new WeakMap();
export function receiveCallback(message) {
  const turn = (turns.get(message.school) ?? Promise.resolve()).then(() => receive(message));
  turns.set(
    message.school,
    turn.catch(() => {}),
  );
  return turn;
}

async function receive(message) {`,
          ],
          [ASK, `  if (${KNOWN}) return;\n${ASK}`],
        ],
        'src/routes.js': [['return ok({ received: true });', "return { status: 200, html: 'OK' };"]],
      },
    },
    'the timeout is a race and the signature is compared as bytes': {
      files: {
        'src/payments.js': [
          [
            ".digest('hex'));\n  const given = Buffer.from(headers['payment-signature'] ?? '');",
            ".digest());\n  const given = Buffer.from(headers['payment-signature'] ?? '', 'hex');",
          ],
          [
            /const response = await fetch\([\s\S]*?const payment = await response\.json\(\);/,
            `const late = new Promise((_, reject) => setTimeout(reject, timeoutMs));
    const ask = async () => {
      const answered = await fetch(\`\${url}/payments/\${encodeURIComponent(id)}\`);
      return { response: answered, payment: await answered.json() };
    };
    const { response, payment } = await Promise.race([late, ask()]);`,
          ],
        ],
      },
    },
  },
);
