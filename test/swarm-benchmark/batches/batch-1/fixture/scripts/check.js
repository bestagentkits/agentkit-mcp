// Syntax of every file, and no test that is skipped, unfinished or focused.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';

const run = promisify(execFile);
const files = ['src', 'test', 'scripts'].flatMap((dir) =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true })
        .map((name) => `${dir}/${name}`)
        .filter((name) => name.endsWith('.js'))
    : [],
);

const problems = [];
await Promise.all(
  files.map((file) =>
    run(process.execPath, ['--check', file]).catch((error) => problems.push(`${file}: ${error.stderr.trim()}`)),
  ),
);
for (const file of files.filter((name) => name.startsWith('test/'))) {
  if (/\.(skip|only|todo)\(|\b(skip|only|todo): *(true|'|")/.test(readFileSync(file, 'utf8'))) {
    problems.push(`${file}: a test is skipped, unfinished or focused`);
  }
}
for (const problem of problems) console.error(problem);
process.exitCode = problems.length ? 1 : 0;
