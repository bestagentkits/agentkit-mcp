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
];

describe('the hidden checks of batch-2', () => {
  it.concurrent.each(wrong)('%s: refuse a solution that %s', async (task, _, steps) => {
    const result = await judge(task, steps);
    // It breaks one rule, so it has to fail by an assertion and to pass some of the checks.
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false });
    expect(new Set(result?.errorCodes)).toEqual(new Set(['ERR_ASSERTION']));
    expect(result?.passed).toBeGreaterThan(0);
  });

  it.concurrent.each(unusual)('%s: accept a solution that %s', async (task, _, steps) => {
    const result = await judge(task, steps);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  });

  it('have a wrong and an unusual solution for each task', () => {
    const { tasks } = JSON.parse(readFileSync(join(dir, 'batch.json'), 'utf8'));
    const ids = tasks.map((/** @type {{ id: string }} */ { id }) => id).sort();
    expect([...new Set(wrong.map(([task]) => task))].sort()).toEqual(ids);
    expect([...new Set(unusual.map(([task]) => task))].sort()).toEqual(ids);
  });
});
