// Fails when a file has a syntax error or when a test is skipped, unfinished or focused.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

let failed = false;
const complain = (file, what) => {
  failed = true;
  console.error(`${file}: ${what}`);
};

for (const folder of ['bin', 'scripts', 'src', 'test'].filter((name) => existsSync(name))) {
  for (const name of readdirSync(folder, { recursive: true })) {
    if (!name.endsWith('.js')) continue;
    const file = join(folder, name);
    const { status, stderr } = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (status !== 0) complain(file, stderr.trim());
    const disabled = /\.(skip|only|todo)\(|\b(skip|only|todo): *(true|'|")/;
    if (folder === 'test' && disabled.test(readFileSync(file, 'utf8'))) {
      complain(file, 'a test is skipped, unfinished or focused');
    }
  }
}
if (failed) process.exitCode = 1;
