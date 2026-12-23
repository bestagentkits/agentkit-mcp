// Proves that the hidden checks of batch-2 judge what its issues ask for: they refuse solutions that
// break one rule, and accept correct ones that look different from the reference.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the steps are source code of the solutions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { batchDir, checkPatch } from '../src/batch.js';

const dir = batchDir('batch-2');

/**
 * The hidden checks for the reference solution of `task` with some steps replaced. The tests of the
 * reference may look for its own wording, so only the hidden checks count here.
 * @param {string} task
 * @param {[string, string][]} steps
 */
async function judge(task, steps) {
  const patch = steps.reduce(
    (text, [step, other]) => {
      expect(text.split(step), step).toHaveLength(2);
      return text.replace(step, () => other);
    },
    readFileSync(join(dir, 'tasks', task, 'solution.patch'), 'utf8'),
  );
  const result = await checkPatch(dir, [task], patch);
  expect(result, JSON.stringify(result)).toMatchObject({ applies: true, originalTests: true, staticCheck: true });
  return result.hidden[task];
}

/** @typedef {[task: string, name: string, steps: [string, string][]]} Variant */

/** @type {Variant[]} */
const wrong = [
  [
    'morning-windows',
    'sorts old bookings as text',
    [['=> toMinutes(a.until) - toMinutes(b.until)', '=> (a.until < b.until ? -1 : 1)']],
  ],
  ['morning-windows', 'takes 9:75 for a time', [[':[0-5]\\d$/', ':\\d\\d$/']]],
  ['morning-windows', 'allows a window that lasts no time', [['opens >= ends', 'opens > ends']]],
  ['overloaded-van', 'books a weight of zero', [['return kilos > 0 ?', 'return kilos >= 0 ?']]],
  [
    'overloaded-van',
    'reads only the start of the field',
    [['(\\d+|\\d*[.,]\\d+)\\s*(?:kg)?$/i', '(\\d*[.,]\\d+|\\d+)\\s*(?:kg)?/i']],
  ],
  ['overloaded-van', 'drops what is behind the comma', [["replace(',', '.')", "replace(/,.*/, '')"]]],
  ['patchy-signal', 'shows the visit that arrived last', [['if (parcel.scannedAt > event.at) break;', '']]],
  ['patchy-signal', 'keeps the first handover that arrived', [[' && parcel.scannedAt <= event.at', '']]],
  ['patchy-signal', 'counts a repeated scan', [['moments.add(event.at)', 'moments.add(Symbol(event.at))']]],
  ['kept-times', 'does not wait', [['Math.max(arrive, toMinutes(stop.from))', 'arrive']]],
  [
    'kept-times',
    'looks only at the new stop',
    [['visits.some(({ arrive }, index) => arrive', 'visits.some(({ arrive }, index) => index === position && arrive']],
  ],
  [
    'kept-times',
    'takes the last minute for too late',
    [['arrive > toMinutes(stops[index]', 'arrive >= toMinutes(stops[index]']],
  ],
  ['move-parcel', 'gives moved parcels no priority', [['of [...moved, ...others]', 'of queue']]],
  [
    'move-parcel',
    'puts a moved parcel into another van',
    [['findPlace(allowed, parcel, depot);', 'findPlace(allowed, parcel, depot) ?? findPlace(rounds, parcel, depot);']],
  ],
  [
    'move-parcel',
    'refuses a van that is exactly full',
    [['loadOf(loaded) > van.kilos', 'loadOf(loaded) >= van.kilos']],
  ],
  [
    'move-parcel',
    'puts the parcel at the start',
    [['[...parcelsOf(target), parcel]', '[parcel, ...parcelsOf(target)]']],
  ],
  ['week-report', 'counts a scan for every day', [[' && at.startsWith(day)', '']]],
  ['week-report', 'takes too early for on time', [['toMinutes(from) <= time && ', '']]],
  ['week-report', 'shows 0 for a van without deliveries', [['row.delivered) : null', 'row.delivered) : 0']]],
  [
    'two-depots',
    'shares the settings in another variable',
    [
      [
        "import { defaultSettings } from './settings.js';",
        "import { defaultSettings } from './settings.js'; let latest;",
      ],
      ['@@ -106,7 +106,6 @@', '@@ -106,7 +106,7 @@'],
      ['-    configure(settings);\n', '-    configure(settings);\n+    latest = settings;\n'],
      ['courier: settings.name', 'courier: latest.name'],
    ],
  ],
  [
    'journal-tests',
    'never appends at the same time',
    [
      [
        'await Promise.all(events.map((one) => journal.append([one])));',
        'for (const one of events) await journal.append([one]);',
      ],
    ],
  ],
  ['journal-tests', 'leaves files behind', [['t.after(() => rm(folder, { recursive: true, force: true }));', '']]],
  ['journal-tests', 'does not look at the line in the error', [[', /line 2\\b/)', ')']]],
  ['driver-sheet', 'takes an old visit for done', [['if (!visitedToday)', 'if (!parcel.scannedAt)']]],
  ['driver-sheet', 'has spaces in the link', [["phone.replace(/[^\\d+]/g, '')", 'phone']]],
  ['driver-sheet', 'does not escape a note', [['Note: ${escapeHtml(note)}', 'Note: ${note}']]],
  ['driver-sheet', 'cuts stops in two on paper', [['break-inside:avoid;', '']]],
  ['road-times', 'sends the latitude first', [['[lon, lat]', '[lat, lon]']]],
  ['road-times', 'rounds to the nearest minute', [['Math.ceil(time / 60)', 'Math.round(time / 60)']]],
  ['road-times', 'mixes up there and back', [['seconds[row][column]', 'seconds[column][row]']]],
  ['road-times', 'asks too often', [['const GROUP = 12;', 'const GROUP = 4;']]],
  ['road-times', 'does not say that it is an estimate', [['+const NO_ROADS = ', "+const NO_ROADS = '' && "]]],
  ['road-times', 'ignores the given timeout', [['AbortSignal.timeout(timeoutMs)', 'AbortSignal.timeout(10_000)']]],
  ['road-times', 'shows the key', [['{ warning: NO_ROADS }', '{ warning: NO_ROADS + roads.key }']]],
  ['morning-windows', 'reads only the start of a time', [[':[0-5]\\d$/', ':[0-5]\\d/']]],
  [
    'patchy-signal',
    'takes scans of two parcels in the same second for one',
    [['= this.#missed.get(event.parcel);', '= (this.#missed.all ??= new Set());']],
  ],
  [
    'patchy-signal',
    'takes a handover in the second of a visit for a repeated scan',
    [
      [
        "if (parcel.status === 'delivered' && parcel.scannedAt <= event.at) break;",
        "if (this.#missed.get(event.parcel).has(event.at) || (parcel.status === 'delivered' && parcel.scannedAt <= event.at)) break;",
      ],
    ],
  ],
  [
    'kept-times',
    'tries only the end of a round',
    [['if (visits.some(', 'if (position < round.stops.length || visits.some(']],
  ],
  [
    'kept-times',
    'tries only both ends of a round',
    [['if (visits.some(', 'if ((position > 0 && position < round.stops.length) || visits.some(']],
  ],
  [
    'move-parcel',
    'keeps the old times in the van the parcel left',
    [['stops: writeStops(rest, settings.depot)', 'stops: source.stops.filter((stop) => stop.parcel !== id)']],
  ],
  [
    'move-parcel',
    'plans a moved parcel again without its time window',
    [
      [
        'findPlace(allowed, parcel, depot)',
        "findPlace(allowed, moves.has(parcel.id) ? { ...parcel, until: '23:59' } : parcel, depot)",
      ],
    ],
  ],
  [
    'move-parcel',
    'forgets the others that are not planned',
    [['left: left.filter((other) => other !== id)', 'left: []']],
  ],
  ['move-parcel', 'still shows the parcel as not planned', [['at: now(), ...data }', 'at: now(), ...data, left }']]],
  [
    'move-parcel',
    'changes the order in the other van',
    [['[...parcelsOf(target), parcel]', '[...parcelsOf(target).reverse(), parcel]']],
  ],
  ['week-report', 'lists a van without stops', [['if (stops.length === 0) continue;', '']]],
  [
    'two-depots',
    'changes the text of show',
    [
      [
        '     return { ok: true, ...(await command({ args: rest, input, book, journal, settings, now })) };\n',
        "-    return { ok: true, ...(await command({ args: rest, input, book, journal, settings, now })) };\n+    const answer = await command({ args: rest, input, book, journal, settings, now });\n+    return { ok: true, ...answer, text: answer.text.replaceAll(' (booked)', ' booked') };\n",
      ],
      ['@@ -106,7 +106,6 @@', '@@ -106,7 +106,7 @@'],
    ],
  ],
  ['two-depots', 'does not escape the name of the depot', [['escapeHtml(courier)', 'courier']]],
  [
    'journal-tests',
    'never appends to a file that does not exist',
    [
      [
        "return join(folder, 'book.jsonl');",
        "await writeFile(join(folder, 'book.jsonl'), ''); return join(folder, 'book.jsonl');",
      ],
      ['await openJournal(path).read(), []', "await openJournal(path + '.none').read(), []"],
      ['await mkdir(folder);', "await mkdir(folder); await writeFile(join(folder, 'book.jsonl'), '');"],
    ],
  ],
  [
    'journal-tests',
    'never reads a file that does not exist',
    [['assert.deepEqual(await openJournal(path).read(), []);', '']],
  ],
  [
    'journal-tests',
    'does not look at the order of appends at the same time',
    [['await journal.read(), events);', '(await journal.read()).sort((a, b) => a.number - b.number), events);']],
  ],
  ['journal-tests', 'takes any error for the right one', [[', TypeError);', ');']]],
  [
    'driver-sheet',
    'takes a delivery on another day for not done',
    [["(parcel.status === 'delivered')", "(parcel.status === 'delivered' && parcel.scannedAt.startsWith(day))"]],
  ],
  [
    'driver-sheet',
    'takes only the first visit for done',
    [['if (!visitedToday)', 'if (!visitedToday || parcel.visits === 2)']],
  ],
  ['driver-sheet', 'does not escape a phone number', [['${escapeHtml(phone)}</a>', '${phone}</a>']]],
  [
    'road-times',
    'ignores that an answer is an error',
    [['if (!response.ok) throw', "if (response.type === 'error') throw"]],
  ],
  ['road-times', 'waits a minute when no timeout is given', [['timeoutMs = 10_000', 'timeoutMs = 60_000']]],
  [
    'week-report',
    'takes only the last scan of a parcel on a day',
    [['book.scansOf(id, day)', 'book.scansOf(id, day).slice(-1)']],
  ],
  [
    'week-report',
    'takes only the first scan of a parcel on a day',
    [['book.scansOf(id, day)', 'book.scansOf(id, day).slice(0, 1)']],
  ],
  [
    'week-report',
    'takes two visits without success on one day for one',
    [['book.scansOf(id, day)', 'new Map(book.scansOf(id, day).map((one) => [one.type, one])).values()']],
  ],
  [
    'move-parcel',
    'forgets a move once the parcel is not planned',
    [
      [
        'new Map(this.#moves.get(day))',
        'new Map([...(this.#moves.get(day) ?? [])].filter(([id]) => !this.#plans.get(day)?.left.includes(id)))',
      ],
    ],
  ],
  [
    'driver-sheet',
    'writes the day of the title in another form',
    [
      [
        '<title>${title}',
        "<title>${escapeHtml(van)}, ${new Date(day).toLocaleDateString('en-GB', { dateStyle: 'full' })}",
      ],
    ],
  ],
  ['driver-sheet', 'does not escape the van', [['+  const title = `${escapeHtml(van)}', '+  const title = `${van}']]],
  ['driver-sheet', 'does not escape the van in the text', [['+<h1>${title}</h1>', '+<h1>${van}, ${day}</h1>']]],
  ['driver-sheet', 'does not escape the company', [[" - ${escapeHtml(setting('name'))}", " - ${setting('name')}"]]],
  [
    'driver-sheet',
    'does not escape the company in the text',
    [['+<h1>${title}</h1>', "+<h1>${title}</h1><p>${setting('name')}</p>"]],
  ],
  [
    'road-times',
    'asks one after the other within a single timeout',
    [
      ['timeoutMs = 10_000 }', 'signal }'],
      ['AbortSignal.timeout(timeoutMs)', 'signal'],
      [
        'const minutes = new Map();',
        'const minutes = new Map(); let turn = Promise.resolve(); const signal = AbortSignal.timeout(roads.timeoutMs ?? 10_000);',
      ],
      ['await fetchTable(points, roads)', 'await (turn = turn.then(() => fetchTable(points, { ...roads, signal })))'],
    ],
  ],
  ['road-times', 'takes a table with too many rows', [['seconds.length === size', 'seconds.length >= size']]],
  ['road-times', 'takes a table with too long rows', [['row.length === size', 'row.length >= size']]],
];

/** @type {Variant[]} */
const unusual = [
  ['morning-windows', 'keeps a time as it was typed', [['from: toTime(opens), until: toTime(ends)', 'from, until']]],
  [
    'overloaded-van',
    'has other words and reads thousands',
    [
      ['exec(text)', "exec(text.replace(/\\.(?=\\d{3},)/, ''))"],
      ['is not a weight like 12.5.', 'has to be weighed again!'],
    ],
  ],
  [
    'patchy-signal',
    'forgets the visits before a handover',
    [
      [
        'parcel.scannedAt <= event.at) break;',
        'parcel.scannedAt <= event.at) break; [parcel.visits, parcel.reason] = [0];',
      ],
    ],
  ],
  [
    'kept-times',
    'shows when the window opens as the arrival',
    [
      [
        '     visits.push({ parcel: stop.id, arrive, leave });\n',
        '-    visits.push({ parcel: stop.id, arrive, leave });\n+    visits.push({ parcel: stop.id, arrive: Math.max(arrive, toMinutes(stop.from)), leave });\n',
      ],
    ],
  ],
  [
    'move-parcel',
    'keeps a van without stops in the answer',
    [['+      .filter(({ stops }) => stops.length > 0),', '+      .filter(Boolean),']],
  ],
  [
    'week-report',
    'counts a repeated scan once and has other words',
    [
      [
        '({ parcel, at }) => parcel === id &&',
        '({ parcel, at }, index, all) => parcel === id && all.findIndex((one) => one.parcel === id && one.at === at) === index &&',
      ],
      [
        '${van}: ${delivered} delivered, ${missed} missed, ${onTime} on time',
        '* ${van} | ${onTime} of ${delivered} in time, not at home: ${missed}',
      ],
    ],
  ],
  [
    'two-depots',
    'works on a copy of the settings',
    [['planRounds(parcels, settings) {', 'planRounds(parcels, { ...settings }) {']],
  ],
  [
    'journal-tests',
    'has fewer events and other folders',
    [
      ['{ length: 20 }', '{ length: 3 }'],
      ["join(tmpdir(), 'journal-')", "join(tmpdir(), 'with a space ')"],
    ],
  ],
  [
    'driver-sheet',
    'has markup of its own and leaves out closing tags',
    [
      ['<strong>Next stop</strong>', '<em>Next</em> <b>stop</b>'],
      ['<p>Note: ', '<p><b>Note</b><br>'],
      ['${kilos} kg', '<span>${kilos}</span>&nbsp;<small>kg</small>'],
      ['<p>${count} of ${visits.length} done</p>', '<h2><b>${count}</b> of <b>${visits.length}</b> done</h2>'],
      ["join('\\n')}\\n</li>`", "join('\\n')}`"],
      ['>${escapeHtml(phone)}</a>', '>Call <b>${escapeHtml(phone)}</b></a>'],
    ],
  ],
  [
    'road-times',
    'asks for smaller groups in another order',
    [
      ['const GROUP = 12;', 'const GROUP = 8;'],
      [
        '.map((place) => [keyOf(place), place])).values()]',
        '.map((place) => [keyOf(place), place])).values()].reverse()',
      ],
      ['These times are our own estimate.', 'So we guessed.'],
    ],
  ],
  [
    'road-times',
    'asks one after the other with a timeout for each request',
    [
      ['const minutes = new Map();', 'const minutes = new Map(); let turn = Promise.resolve();'],
      ['await fetchTable(points, roads)', 'await (turn = turn.then(() => fetchTable(points, roads)))'],
    ],
  ],
  [
    'driver-sheet',
    'has the company in the text only and another form of the day in the heading',
    [
      [" - ${escapeHtml(setting('name'))}", ''],
      [
        '+<h1>${title}</h1>',
        "+<h1>${escapeHtml(van)}, ${new Date(day).toDateString()}</h1><p>${escapeHtml(setting('name'))}</p>",
      ],
    ],
  ],
  [
    'move-parcel',
    'places the moved parcels in another order',
    [['of [...moved, ...others]', 'of [...moved.reverse(), ...others]']],
  ],
];

describe('the hidden checks of batch-2', () => {
  it.concurrent.each(wrong)(
    '%s: refuse a solution that %s',
    async (task, _, steps) => {
      const result = await judge(task, steps);
      // It breaks one rule, so it has to fail by an assertion and to pass some of the checks.
      expect(result, JSON.stringify(result)).toMatchObject({ ok: false });
      expect(new Set(result?.errorCodes)).toEqual(new Set(['ERR_ASSERTION']));
      expect(result?.passed).toBeGreaterThan(0);
    },
    120_000,
  );

  it.concurrent.each(unusual)(
    '%s: accept a solution that %s',
    async (task, _, steps) => {
      const result = await judge(task, steps);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    },
    120_000,
  );

  it('have a wrong and an unusual solution for each task', () => {
    const { tasks } = JSON.parse(readFileSync(join(dir, 'batch.json'), 'utf8'));
    const ids = tasks.map((/** @type {{ id: string }} */ { id }) => id).sort();
    expect([...new Set(wrong.map(([task]) => task))].sort()).toEqual(ids);
    expect([...new Set(unusual.map(([task]) => task))].sort()).toEqual(ids);
  });
});
