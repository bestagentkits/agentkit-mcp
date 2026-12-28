// Prepares the deliveries of a series for a reviewer who must not know which arm made them, and writes the
// answers back into the records. The key that names the arms stays with whoever prepared it.
import { randomInt } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentInput, batchDir, readBatch } from './batch.js';
import { ARMS, runSchema } from './records.js';

/** @typedef {import('./records.js').Run} Run */
/** @typedef {Record<string, Record<string, Run['arm']>>} Key The arm of each group, by batch. */

const QUESTIONS = /** @type {const} */ (['criteriaMet', 'noDisabledChecks', 'noUnrelatedChange', 'noMajorRework']);

const read = (/** @type {string} */ path) => JSON.parse(readFileSync(path, 'utf8'));
/** @param {string} path @param {unknown} value */
const write = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
/** @param {string} records @param {string} batch @param {string} arm @returns {Run} */
const readRun = (records, batch, arm) => runSchema.parse(read(join(records, `${batch}-${arm}.json`)));
/** What passed every automatic check. The rest is not accepted, whatever a reviewer would say. @param {Run['tasks'][number]} task */
const isOpen = ({ outcome, checks }) =>
  outcome === 'delivered' && checks !== null && !Object.values(checks).includes(false);

/**
 * Writes one directory per batch, with the starting repository, the issues, the rubric and two groups of
 * patches. Costs, times and the name of the arm are left out, and chance decides which group is which.
 * @param {string} records @param {string} evidence Holds `<batch>-<arm>/<task>.patch` and `<task>.txt`.
 * @param {string} target A new directory. @returns {Key}
 */
export function prepareReview(records, evidence, target) {
  if (existsSync(target)) throw new Error(`${target} exists already; name a directory that does not`);
  /** @type {Key} */
  const key = {};
  for (const { id } of read(join(records, 'plan.json')).batches) {
    const dir = join(target, id);
    mkdirSync(join(dir, 'issues'), { recursive: true });
    cpSync(join(batchDir(id), 'rubric.txt'), join(dir, 'rubric.txt'));
    const { files, issues } = agentInput(batchDir(id));
    for (const { path, bytes } of files) {
      mkdirSync(join(dir, 'repository', path, '..'), { recursive: true });
      writeFileSync(join(dir, 'repository', path), bytes);
    }
    for (const issue of issues)
      writeFileSync(join(dir, 'issues', `${issue.id}.txt`), `${issue.title}\n\n${issue.body}`);
    const arms = randomInt(2) === 0 ? ARMS : [...ARMS].reverse();
    key[id] = {};
    for (const [index, name] of ['group-a', 'group-b'].entries()) {
      const arm = arms[index] ?? 'swarm';
      key[id][name] = arm;
      const group = join(dir, name);
      mkdirSync(group);
      const open = readRun(records, id, arm).tasks.filter(isOpen);
      for (const task of open) {
        for (const end of ['patch', 'txt']) {
          cpSync(join(evidence, `${id}-${arm}`, `${task.id}.${end}`), join(group, `${task.id}.${end}`));
        }
      }
      // The reviewer fills this in. null is no answer.
      const blank = { ...Object.fromEntries(QUESTIONS.map((question) => [question, null])), why: '' };
      write(join(group, 'review.json'), Object.fromEntries(open.map((task) => [task.id, blank])));
    }
  }
  return key;
}

/**
 * Writes the answers into the records. Every delivery that passed the checks needs all four.
 * @param {string} records @param {string} reviews @param {Key} key @param {{ reviewer: string, kind: 'person' | 'agent' }} by
 */
export function recordReview(records, reviews, key, by) {
  for (const [batch, groups] of Object.entries(key)) {
    const known = readBatch(batchDir(batch)).tasks.map(({ id }) => id);
    for (const [group, arm] of Object.entries(groups)) {
      const run = readRun(records, batch, arm);
      const answers = read(join(reviews, batch, group, 'review.json'));
      const extra = Object.keys(answers).filter((id) => !known.includes(id));
      if (extra.length > 0) throw new Error(`${batch} ${group} answers for unknown tasks: ${extra.join(', ')}`);
      for (const task of run.tasks.filter(isOpen)) {
        const given = answers[task.id];
        if (!QUESTIONS.every((question) => typeof given?.[question] === 'boolean')) {
          throw new Error(`${batch} ${group} ${task.id}: every question needs true or false`);
        }
        const own = {
          criteriaMet: given.criteriaMet,
          noDisabledChecks: given.noDisabledChecks,
          noUnrelatedChange: given.noUnrelatedChange,
          noMajorRework: given.noMajorRework,
        };
        const isMergeable = Object.values(own).every(Boolean);
        task.review = {
          ...by,
          blinded: true,
          verdict: isMergeable ? 'mergeable' : 'needs_rework',
          minutes: null,
          answers: own,
        };
      }
      write(join(records, `${batch}-${arm}.json`), run);
    }
  }
}
