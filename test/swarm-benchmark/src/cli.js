// The benchmark commands. None of them starts a run, calls a model or spends money.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { batchDir, checkPatch, exportInput, readBatch, verifyBatch } from './batch.js';

const USAGE = `node src/cli.js <command>
  verify <batch>                    check that a batch is unchanged and print its hash
  export <batch> <new directory>    write the starting repository and the issues, nothing hidden
  check <batch> <task> <patch>      run every check on a submitted patch; it runs the submitted code,
                                    so use it in a sandbox without network
  blind <records> <evidence> <new directory> <new key file>
                                    prepare the deliveries for a reviewer who must not know the arms
  review <records> <reviewed directory> <key file> <person|agent> <name>
                                    write the answers of that reviewer into the records
  evaluate <directory>              judge the records of one series`;

/** @param {string[]} args @returns {Promise<{ text: string, ok: boolean }>} */
export async function main([command, ...args]) {
  // pnpm changes the working directory; paths are meant from where the person is.
  const path = (/** @type {string} */ name) => resolve(process.env.INIT_CWD ?? '.', name);
  const [first = '', second = '', third = '', fourth = '', fifth = ''] = args;
  if (command === 'verify' && args.length === 1) return { text: verifyBatch(batchDir(first)), ok: true };
  if (command === 'export' && args.length === 2) {
    const { sha256, commit } = await exportInput(batchDir(first), path(second));
    return { text: `batch ${sha256}\ncommit ${commit}`, ok: true };
  }
  if (command === 'check' && args.length === 3) {
    const dir = batchDir(first);
    verifyBatch(dir);
    if (!readBatch(dir).tasks.some(({ id }) => id === second)) throw new Error(`${first} has no task "${second}"`);
    if (!existsSync(path(third))) throw new Error(`There is no patch at ${path(third)}`);
    const { ok, hidden, changedChecks, ...rest } = await checkPatch(dir, [second], readFileSync(path(third)));
    const checks = { ...rest, hidden: hidden[second]?.ok ?? false };
    return { text: JSON.stringify({ checks, changedChecks }, null, 2), ok };
  }
  // The rest is loaded here because it needs a package that the sandbox image does not have.
  if (command === 'blind' && args.length === 4) {
    const { prepareReview } = await import('./review.js');
    if (existsSync(path(fourth))) throw new Error(`${path(fourth)} exists already`);
    writeFileSync(path(fourth), JSON.stringify(prepareReview(path(first), path(second), path(third))));
    return { text: `Give the reviewer ${path(third)} and nothing else`, ok: true };
  }
  if (command === 'review' && args.length === 5 && (fourth === 'person' || fourth === 'agent')) {
    const { recordReview } = await import('./review.js');
    recordReview(path(first), path(second), JSON.parse(readFileSync(path(third), 'utf8')), {
      reviewer: fifth,
      kind: fourth,
    });
    return { text: 'The answers are in the records', ok: true };
  }
  if (command === 'evaluate' && args.length === 1) {
    const { evaluate, readSeries, report } = await import('./evaluate.js');
    const evaluation = evaluate(readSeries(path(first)));
    return { text: report(evaluation), ok: evaluation.verdict === 'pass' };
  }
  throw new Error(`Usage:\n${USAGE}`);
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  try {
    const { text, ok } = await main(process.argv.slice(2));
    console.log(text);
    if (!ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
