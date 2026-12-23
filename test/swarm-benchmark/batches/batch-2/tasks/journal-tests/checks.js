// HIDDEN round-book check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const TESTS = 'test/journal.test.js';
const UNTOUCHED = '0d8a65f9ba393ce2adc469652e591d9d00ddecbc1f8dccd55e4f314b606facf4';

const REFUSAL =
  "      if (events.some((event) => typeof event?.type !== 'string')) throw new TypeError('an event needs a type');\n";

/** Each breaks one promise that a comment in src/journal.js makes. */
const FAULTS = {
  'a missing file is an error': [["    if (error.code === 'ENOENT') return Buffer.alloc(0);\n", '']],
  'reading a missing file is an error': [
    ['const bytes = await load(path);\n      const lines', 'const bytes = await readFile(path);\n      const lines'],
  ],
  'the first append does not create the file': [["bytes.length === 0 ? 'w' : 'r+'", "'r+'"]],
  'a line that was cut off is read as damaged': [
    ["bytes.toString('utf8', 0, wholeLines(bytes)).split('\\n').slice(0, -1)", "bytes.toString('utf8').split('\\n').filter(Boolean)"],
  ],
  'a new event is glued to a line that was cut off': [['const end = wholeLines(bytes);', 'const end = bytes.length;']],
  'an append replaces what was there': [['const end = wholeLines(bytes);', 'const end = 0;']],
  'events are added in front': [
    ['await file.truncate(end);\n      await file.write(lines, end);', 'await file.write(lines + bytes.toString("utf8", 0, end), 0);'],
  ],
  'only the first of several events is written': [["`${JSON.stringify(event)}\\n`).join('')", "`${JSON.stringify(event)}\\n`)[0]"]],
  'a damaged line is skipped': [
    ['return lines.map((line, index) => {', 'return lines.flatMap((line, index) => {'],
    [/throw new Error\(.*damaged`\);/, 'return [];'],
  ],
  'the error names another line': [['line ${index + 1} is', 'line ${index} is']],
  'an event without a type is written': [[REFUSAL, '']],
  'an event without a type is another kind of error': [["new TypeError('an event", "new Error('an event"]],
  'events beside one without a type are written': [
    [
      REFUSAL,
      `      const good = events.filter((event) => typeof event?.type === 'string');
      if (good.length < events.length) {
        await write(good.map((event) => \`\${JSON.stringify(event)}\\n\`).join(''));
        throw new TypeError('an event needs a type');
      }
`,
    ],
  ],
  'appends at the same time overwrite each other': [['last.then(() => write(lines))', 'write(lines)']],
  'appends at the same time are written in another order': [
    ['let last = Promise.resolve();', 'let last = Promise.resolve();\n  const waiting = [];'],
    [
      'const mine = last.then(() => write(lines));',
      `const mine = new Promise((resolve, reject) => {
        waiting.push(() => write(lines).then(resolve, reject));
        last = last.then(() => waiting.pop()());
      });`,
    ],
    ['last = mine.catch(() => {});', ''],
  ],
  'an append that failed stops all later ones': [['last = mine.catch(() => {});', 'last = mine;']],
};

const source = readFileSync('src/journal.js', 'utf8');

/** Runs the submitted tests against a journal.js. */
function trial(journal) {
  const dir = mkdtempSync(join(tmpdir(), 'journal-check-'));
  try {
    const [project, temporary] = [join(dir, 'project'), join(dir, 'temporary')];
    mkdirSync(temporary);
    for (const part of ['src', 'test', 'package.json']) cpSync(part, join(project, part), { recursive: true });
    writeFileSync(join(project, 'src/journal.js'), journal);
    const files = () => readdirSync(project, { recursive: true }).sort();
    const before = files();
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', TESTS], {
      cwd: project,
      encoding: 'utf8',
      timeout: 60_000,
      env: { PATH: process.env.PATH, TMPDIR: temporary },
    });
    return {
      passes: run.status === 0 && !/^# pass 0$/m.test(run.stdout),
      leftBehind: [...readdirSync(temporary), ...files().filter((name) => !before.includes(name))],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the tests exist, pass on the code as it is, leave it alone and clean up', () => {
  assert.ok(existsSync(TESTS), `${TESTS} is missing`);
  assert.equal(createHash('sha256').update(source).digest('hex'), UNTOUCHED, 'src/journal.js was changed');
  assert.deepEqual(trial(source), { passes: true, leftBehind: [] });
});

test('the tests notice each broken promise', () => {
  assert.ok(existsSync(TESTS), `${TESTS} is missing`);
  const missed = Object.entries(FAULTS).filter(([name, changes]) => {
    const faulty = changes.reduce((text, [from, to]) => {
      const next = text.replace(from, () => to);
      assert.notEqual(next, text, `the fault "${name}" does not apply`);
      return next;
    }, source);
    return trial(faulty).passes;
  });
  assert.deepEqual(
    missed.map(([name]) => name),
    [],
  );
});
