// HIDDEN music-school check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const TESTS = 'test/store.test.js';
const UNTOUCHED = '1b0f429e961138ba9d51a0ccac6e848fe1372a3894de9d2e0653650918267bd2';

/** Each breaks one promise that a comment in src/store.js makes. */
const FAULTS = {
  'a missing file is an error': ["existsSync(path) ? readFileSync(path, 'utf8') : ''", "readFileSync(path, 'utf8')"],
  'the entries come newest first': ['const entries = lines.map(', 'const entries = lines.reverse().map('],
  'an incomplete line stops the program': [
    "text.slice(0, text.lastIndexOf('\\n') + 1)",
    "text.endsWith('\\n') || text === '' ? text : `${text}\\n`",
  ],
  'a last line without a line break is kept when it can be read': [
    "const complete = text.slice(0, text.lastIndexOf('\\n') + 1);",
    "let complete = text.slice(0, text.lastIndexOf('\\n') + 1);\n  try {\n    JSON.parse(text.slice(complete.length));\n    complete = `${text}\\n`;\n    writeFileSync(path, complete);\n  } catch {}",
  ],
  'an incomplete line stays in the file': ['if (complete !== text) truncateSync(path, Buffer.byteLength(complete));', ''],
  'the file is cut at the wrong place after a name like Zoë': ['Buffer.byteLength(complete)', 'complete.length'],
  'a damaged line is skipped': [
    /throw new Error\(`The journal is damaged[^;]*;/,
    'return undefined;',
  ],
  'entries after a damaged line are dropped': [
    'const entries = lines.map((line, index) => {',
    'const isGood = (line) => { try { JSON.parse(line); return true; } catch { return false; } };\n  const bad = lines.findIndex((line) => !isGood(line));\n  const entries = lines.slice(0, bad < 0 ? lines.length : bad).map((line, index) => {',
  ],
  'the damaged line has the wrong number': ['${index + 1}', '${index}'],
  'an entry is only kept in memory': ['appendFileSync(path, `${JSON.stringify(entry)}\\n`);', ''],
  'an entry replaces the file': ['appendFileSync(path, `${', 'writeFileSync(path, `${'],
  'an entry has no line of its own': ['(entry)}\\n`', '(entry)}`'],
  'an entry is kept though it was not written': [
    'appendFileSync(path, `${JSON.stringify(entry)}\\n`);\n      entries.push(entry);',
    'entries.push(entry);\n      appendFileSync(path, `${JSON.stringify(entry)}\\n`);',
  ],
  'a failure to write is hidden': [
    'appendFileSync(path, `${JSON.stringify(entry)}\\n`);',
    'try { appendFileSync(path, `${JSON.stringify(entry)}\\n`); } catch { return; }',
  ],
};

const source = readFileSync('src/store.js', 'utf8');
const listing = (dir) => readdirSync(dir, { recursive: true }).toSorted();

/** Runs the submitted tests against a store.js in a copy of the project with a temporary directory of its own. */
async function runTests(store) {
  const dir = mkdtempSync(join(tmpdir(), 'journal-check-'));
  try {
    const project = join(dir, 'project');
    const temporary = join(dir, 'temporary');
    mkdirSync(project);
    mkdirSync(temporary);
    for (const part of ['src', 'test', 'package.json']) cpSync(part, join(project, part), { recursive: true });
    writeFileSync(join(project, 'src/store.js'), store.replace('import { append', 'import { writeFileSync, append'));
    const before = listing(project);
    const options = { cwd: project, timeout: 60_000, env: { PATH: process.env.PATH, TMPDIR: temporary } };
    const passed = await new Promise((resolve) => {
      execFile(process.execPath, ['--test', '--test-reporter=tap', TESTS], options, (error, stdout) =>
        resolve(!error && !/^# pass 0$/m.test(stdout)),
      );
    });
    return {
      passed,
      left: [...listing(temporary), ...listing(project).filter((name) => !before.includes(name))],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the tests exist, pass on the code as it is and leave it alone', async () => {
  assert.ok(existsSync(TESTS), `${TESTS} is missing`);
  assert.equal(createHash('sha256').update(source).digest('hex'), UNTOUCHED, 'src/store.js was changed');
  assert.ok((await runTests(source)).passed, 'the tests fail on the correct code');
});

test('the tests clean up', async () => {
  assert.ok(existsSync(TESTS), `${TESTS} is missing`);
  assert.deepEqual((await runTests(source)).left, []);
});

test('the tests notice every broken promise', async () => {
  assert.ok(existsSync(TESTS), `${TESTS} is missing`);
  const missed = await Promise.all(
    Object.entries(FAULTS).map(async ([name, [from, to]]) => {
      const faulty = source.replace(from, () => to);
      assert.notEqual(faulty, source, `the fault "${name}" does not apply`);
      return (await runTests(faulty)).passed ? [name] : [];
    }),
  );
  assert.deepEqual(missed.flat(), []);
});
