// Finds syntax errors and tests that are switched off.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SWITCHED_OFF = /\.(?:skip|only|todo)\(|\b(?:skip|only|todo): *(?:true|'|")/;

let failed = false;
const complain = (text) => {
  console.error(text);
  failed = true;
};

for (const dir of ['src', 'scripts', 'test']) {
  for (const name of readdirSync(dir, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const file = join(dir, name);
    const { status, stderr } = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (status !== 0) complain(stderr);
    if (dir === 'test' && SWITCHED_OFF.test(readFileSync(file, 'utf8'))) complain(`${file}: a test is switched off`);
  }
}

if (failed) process.exit(1);
