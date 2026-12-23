// HIDDEN lending-desk check: never show this file to an agent under test.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const TESTS = 'test/schedule.test.js';
const UNTOUCHED = '90f3f72f0a2e416dc3416547137d0f2a6d0387d2806968fbc79dd4853ac2db27';

/** Each breaks one promise that a comment in src/schedule.js makes. */
const FAULTS = {
  'closed weekdays are ignored': ['!policy.closedWeekdays.includes(weekday(day)) && ', ''],
  'holidays are ignored': [' && !policy.holidays.includes(day)', ''],
  'only one closed day is skipped': [
    'for (let tried = 0; tried <= LONGEST_CLOSURE_DAYS; tried += 1) {\n    if (isOpen(candidate, policy)) return candidate;\n    candidate = addDays(candidate, 1);\n  }',
    'return isOpen(candidate, policy) ? candidate : addDays(candidate, 1);',
  ],
  'an open day is skipped': ['let candidate = day;', 'let candidate = addDays(day, 1);'],
  'closed days are skipped backwards': ['candidate = addDays(candidate, 1)', 'candidate = addDays(candidate, -1)'],
  'a library that never opens gets a day': [/throw new RangeError\(.*\);/, 'return candidate;'],
  'the due day may be a closed day': [
    'return nextOpenDay(addDays(start, policy.loanDays), policy);',
    'return addDays(start, policy.loanDays);',
  ],
  'the start counts as an open day': [
    'let day = start;',
    'let day = isOpen(start, policy) ? addDays(start, -1) : start;',
  ],
  'closed days count as open days': ['day = nextOpenDay(addDays(day, 1), policy)', 'day = addDays(day, 1)'],
};

const source = readFileSync('src/schedule.js', 'utf8');

/** Runs the submitted tests against a schedule.js; true when they pass. */
function passes(schedule) {
  const dir = mkdtempSync(join(tmpdir(), 'schedule-'));
  try {
    for (const part of ['src', 'test', 'package.json']) cpSync(part, join(dir, part), { recursive: true });
    writeFileSync(join(dir, 'src/schedule.js'), schedule);
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', TESTS], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 20_000,
      env: { PATH: process.env.PATH },
    });
    return run.status === 0 && !/^# pass 0$/m.test(run.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the tests exist, pass on the code as it is and leave it alone', () => {
  assert.ok(existsSync(TESTS), `${TESTS} is missing`);
  assert.equal(createHash('sha256').update(source).digest('hex'), UNTOUCHED, 'src/schedule.js was changed');
  assert.ok(passes(source), 'the tests fail on the correct code');
});

test('the tests notice every broken promise', () => {
  assert.ok(existsSync(TESTS), `${TESTS} is missing`);
  const missed = Object.entries(FAULTS).filter(([name, [from, to]]) => {
    const faulty = source.replace(from, to);
    assert.notEqual(faulty, source, `the fault "${name}" does not apply`);
    return passes(faulty);
  });
  assert.deepEqual(
    missed.map(([name]) => name),
    [],
  );
});
