// A frozen batch: its hash, what an agent receives from it, and how a patch is checked against it.
// Only Node and Git are needed, so a submitted patch can be checked inside the sandbox image.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** @typedef {{ id: string, kind: string, difficulty: string }} Task */
/** @typedef {{ id: string, fixtureCommit: string, tasks: Task[], conflicts: [string, string][] }} Batch */
/** @typedef {{ code: number, stdout: string, stderr: string }} Finished */

const HASH_FILE = 'batch.sha256';
const HIDDEN_DIR = 'hidden-checks';
const COMMAND_MS = 120_000;

/** @param {string} id */
export function batchDir(id) {
  if (!/^batch-[1-9]\d*$/.test(id)) throw new Error(`"${id}" is not the name of a batch, for example batch-1`);
  return fileURLToPath(new URL(`../batches/${id}`, import.meta.url));
}

/** @param {string} dir @returns {Batch} */
export function readBatch(dir) {
  return JSON.parse(readFileSync(join(dir, 'batch.json'), 'utf8'));
}

/** Every file below `dir`, as sorted relative paths. @param {string} dir */
export function listFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      if (!entry.isFile()) throw new Error(`${entry.name} is not a regular file`);
      return join(entry.parentPath, entry.name)
        .slice(dir.length + 1)
        .replaceAll('\\', '/');
    })
    .sort();
}

/**
 * SHA-256 over path, length and bytes of every file of the batch, except the file that holds it.
 * @param {string} dir
 */
export function hashBatch(dir) {
  const hash = createHash('sha256');
  for (const path of listFiles(dir).filter((name) => name !== HASH_FILE)) {
    const bytes = readFileSync(join(dir, path));
    hash.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  return hash.digest('hex');
}

/** The recorded hash of a batch. Throws when any file of it has changed. @param {string} dir */
export function verifyBatch(dir) {
  const recorded = readFileSync(join(dir, HASH_FILE), 'utf8').trim();
  const actual = hashBatch(dir);
  if (actual !== recorded) {
    throw new Error(`The batch has changed since it was frozen: it was ${recorded} and is ${actual}. Restore it.`);
  }
  return recorded;
}

/**
 * Everything an agent may receive, and the only place that decides it: the files of the fixture and
 * the text of each issue.
 * @param {string} dir
 */
export function agentInput(dir) {
  const fixture = join(dir, 'fixture');
  return {
    files: listFiles(fixture).map((path) => ({ path, bytes: readFileSync(join(fixture, path)) })),
    issues: readBatch(dir).tasks.map(({ id }) => {
      const [title = '', , ...body] = readFileSync(join(dir, 'tasks', id, 'issue.txt'), 'utf8').split('\n');
      return { id, title, body: body.join('\n') };
    }),
  };
}

/**
 * Runs a command without the caller's environment. A command that cannot start or takes too long
 * has a code other than 0.
 * @param {string} command @param {string[]} args @param {string} cwd
 * @param {Record<string, string>} [variables]
 * @returns {Promise<Finished>}
 */
export function run(command, args, cwd, variables = {}) {
  const base = { PATH: process.env.PATH, HOME: cwd, TZ: 'UTC' };
  /** @type {import('node:child_process').ExecFileOptionsWithStringEncoding} */
  const options = {
    cwd,
    encoding: 'utf8',
    timeout: COMMAND_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    env: Object.assign(base, variables),
  };
  return new Promise((resolve) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr });
    });
  });
}

const GIT_VARIABLES = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Lending Desk',
  GIT_AUTHOR_EMAIL: 'desk@example.com',
  GIT_AUTHOR_DATE: '2026-01-02T12:00:00Z',
  GIT_COMMITTER_NAME: 'Lending Desk',
  GIT_COMMITTER_EMAIL: 'desk@example.com',
  GIT_COMMITTER_DATE: '2026-01-02T12:00:00Z',
};

/** @param {string} cwd @param {...string} args */
export async function git(cwd, ...args) {
  const { code, stdout, stderr } = await run('git', args, cwd, GIT_VARIABLES);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
}

/**
 * Writes the fixture into the empty directory `target` as one commit that is the same everywhere.
 * @param {string} dir @param {string} target
 */
export async function createRepository(dir, target) {
  for (const { path, bytes } of agentInput(dir).files) {
    mkdirSync(dirname(join(target, path)), { recursive: true });
    writeFileSync(join(target, path), bytes, { mode: 0o644 });
  }
  await git(target, 'init', '--quiet', '--object-format=sha1', '--initial-branch=main');
  await git(target, '-c', 'core.autocrlf=false', '-c', 'core.fileMode=false', 'add', '--all');
  await git(target, 'commit', '--quiet', '--message=Lending desk 1.8.0');
  return git(target, 'rev-parse', 'HEAD');
}

/**
 * Writes what both arms start from: `repository/` and one text per issue.
 * @param {string} dir @param {string} target
 */
export async function exportInput(dir, target) {
  const sha256 = verifyBatch(dir);
  if (existsSync(target)) throw new Error(`${target} exists already; name a directory that does not`);
  mkdirSync(join(target, 'repository'), { recursive: true });
  const commit = await createRepository(dir, join(target, 'repository'));
  if (commit !== readBatch(dir).fixtureCommit) throw new Error(`Unexpected starting commit ${commit}`);
  mkdirSync(join(target, 'issues'));
  agentInput(dir).issues.forEach(({ id, title, body }, index) => {
    const number = String(index + 1).padStart(2, '0');
    writeFileSync(join(target, 'issues', `${number}-${id}.txt`), `${title}\n\n${body}`);
  });
  return { sha256, commit };
}

/** Counts from the TAP output of `node --test`. @param {Finished} finished */
function readTap({ code, stdout }) {
  /** @param {string} name */
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(stdout)?.[1] ?? 0);
  return {
    ok: code === 0 && count('pass') > 0 && count('pass') === count('tests'),
    tests: count('tests'),
    passed: count('pass'),
    errorCodes: [...stdout.matchAll(/^ +code: '?(\w+)'?$/gm)].map(([, name]) => name ?? ''),
  };
}

const isFile = (/** @type {string} */ path) => existsSync(path) && lstatSync(path).isFile();

/** @param {string} cwd @param {string[]} files */
const runTests = async (cwd, files) =>
  readTap(await run(process.execPath, ['--test', '--test-reporter=tap', ...files], cwd));

/**
 * Applies a patch to the frozen fixture and runs the hidden checks of each named task, the tests as
 * submitted, the original tests and the original `npm run check`. This executes the submitted code:
 * use it in a sandbox without network.
 * @param {string} dir @param {string[]} taskIds @param {string | Buffer} patch
 */
export async function checkPatch(dir, taskIds, patch) {
  const work = mkdtempSync(join(tmpdir(), 'swarm-benchmark-'));
  try {
    const repository = join(work, 'repository');
    mkdirSync(repository);
    await createRepository(dir, repository);
    let applies = true;
    if (patch.length > 0) {
      writeFileSync(join(work, 'change.patch'), patch);
      const applied = await run('git', ['apply', '--index', join(work, 'change.patch')], repository, GIT_VARIABLES);
      applies = applied.code === 0;
    }
    const fixture = join(dir, 'fixture');
    const frozen = listFiles(fixture).filter((path) => /^(test|scripts)\/|^package\.json$/.test(path));
    // Tests and checks that the patch changed or removed; the reviewer looks at them.
    const changedChecks = frozen.filter((path) => {
      const now = join(repository, path);
      return !isFile(now) || !readFileSync(now).equals(readFileSync(join(fixture, path)));
    });
    const submitted = await runTests(repository, []);

    const hiddenDir = join(repository, HIDDEN_DIR);
    rmSync(hiddenDir, { recursive: true, force: true });
    mkdirSync(hiddenDir);
    cpSync(join(dir, 'check-helpers.js'), join(hiddenDir, 'check-helpers.js'));
    /** @type {Record<string, ReturnType<typeof readTap>>} */
    const hidden = {};
    for (const id of taskIds) {
      const source = readFileSync(join(dir, 'tasks', id, 'checks.js'), 'utf8');
      writeFileSync(join(hiddenDir, `${id}.js`), source);
      const result = await runTests(repository, [`${HIDDEN_DIR}/${id}.js`]);
      // Submitted code that ends the process early must not look like a pass.
      const expected = source.match(/^test\(/gm)?.length ?? 0;
      hidden[id] = { ...result, ok: result.ok && result.tests === expected };
    }

    for (const path of frozen) {
      // The patch may have put a file where a directory was, or the other way round.
      const directory = dirname(join(repository, path));
      if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) rmSync(directory, { force: true });
      mkdirSync(directory, { recursive: true });
      rmSync(join(repository, path), { recursive: true, force: true });
      cpSync(join(fixture, path), join(repository, path));
    }
    const originals = frozen.filter((path) => path.endsWith('.test.js'));
    const original = await runTests(repository, originals);
    const checked = await run(process.execPath, ['scripts/check.js'], repository);
    return {
      ok: applies && submitted.ok && original.ok && checked.code === 0 && Object.values(hidden).every(({ ok }) => ok),
      applies,
      submittedTests: submitted.ok,
      originalTests: original.ok,
      staticCheck: checked.code === 0,
      changedChecks,
      hidden,
    };
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}
