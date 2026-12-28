// Replay only checkpoint and draft creation offsets. The runtime events, intermediate states, text,
// repository, issue numbers and links are synthetic. This module never reads a URL or any credential.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const SIZE = 10;
const idOf = (number) => `issue-${number}`;

function traceOf(mode) {
  if (mode === '--sample') {
    return {
      source: 'synthetic checkpoint and draft times',
      tasks: Array.from({ length: SIZE }, (_, i) => ({
        task: i + 1,
        state: 'succeeded',
        checkpointMs: i * 500,
        prCreatedMs: i * 500 + 6000,
      })),
    };
  }
  // Only this narrow, redacted shape may be played. Reject stray text and never log the input.
  const trace = JSON.parse(readFileSync(0, 'utf8'));
  assert.deepEqual(Object.keys(trace).sort(), ['outcome', 'review', 'source', 'tasks']);
  assert.equal(trace.source, 'staging-checkpoints-and-pr-times');
  assert.equal(trace.outcome, 'completed');
  assert.equal(trace.review, 'succeeded');
  assert(Array.isArray(trace.tasks) && trace.tasks.length === SIZE);
  for (const [i, row] of trace.tasks.entries()) {
    assert.deepEqual(Object.keys(row).sort(), [
      'after',
      'artifacts',
      'attempts',
      'checkpointMs',
      'prCreatedMs',
      'state',
      'task',
    ]);
    assert(row.task === i + 1 && row.state === 'succeeded' && row.attempts === 1 && row.artifacts === 1);
    assert.deepEqual(row.after, []);
    const { checkpointMs, prCreatedMs } = row;
    assert(Number.isInteger(checkpointMs) && Number.isInteger(prCreatedMs));
    assert(checkpointMs >= 0 && checkpointMs < prCreatedMs && prCreatedMs <= 8 * 3_600_000);
  }
  return trace;
}

async function painted(page, number, label, start) {
  await page.waitForFunction(
    ({ href, label }) => {
      const link = document.querySelector(`.swarm-issues a[href="${href}"]`);
      if (!link?.textContent.includes(label) || !link.checkVisibility() || document.hidden) return false;
      const { top, bottom } = link.getBoundingClientRect();
      if (top < 0 || bottom > innerHeight) return false;
      return new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(() => painted(true))));
    },
    { href: `#task-${idOf(number)}`, label },
    { timeout: 15_000 },
  );
  return Math.ceil(performance.now() - start);
}

export function reviewReplay(mode, run, events) {
  const { source, tasks } = traceOf(mode);
  run.profile = 'coding';
  run.repository = 'example/shop';
  run.goal = 'Review ten changes';
  run.content = { state: 'available', availableUntil: run.expiresAt, runtimeDeletion: null };
  run.assignments = tasks.map(({ task }) => ({
    id: idOf(task),
    number: task,
    title: `Change ${task}`,
    state: 'pending',
    attempts: 0,
    dependsOn: [],
    reason: null,
    effects: [],
    actualMicros: 0,
  }));
  const markers = tasks
    .flatMap(({ task, checkpointMs, prCreatedMs }) => [
      { number: task, at: checkpointMs, draft: false },
      { number: task, at: prCreatedMs, draft: true },
    ])
    .sort((a, b) => a.at - b.at);
  const result = () => ({
    ...run,
    assignments: run.assignments.map((task) => ({ ...task, summary: `Finished change ${task.number}` })),
    files: [],
    spendSettled: true,
  });

  async function play(page) {
    const index = page.getByRole('list', { name: 'Jump to an issue' });
    await index.evaluate((list) => list.scrollIntoView({ block: 'center' }));
    // Skip only the lead-in. Let observations overlap so a slow poll never delays the next event.
    const start = performance.now() - markers[0].at;
    const abort = new AbortController();
    try {
      const samples = await Promise.all(
        markers.map(async ({ number, at, draft }) => {
          await delay(Math.max(0, start + at - performance.now()), undefined, { signal: abort.signal });
          const sent = performance.now();
          const task = run.assignments[number - 1];
          task.attempts = 1;
          task.state = 'running';
          if (draft) {
            const target = `https://github.com/${run.repository}`;
            task.effects.push({ kind: 'pull_request', target: `${target}/pulls`, receipt: `${target}/pull/${number}` });
          }
          events.push({
            version: 1,
            seq: ++run.lastSeq,
            at: Date.now(),
            type: draft ? 'effect.applied' : 'checkpoint.saved',
            assignmentId: task.id,
            attemptId: null,
            text: null,
            data: {},
          });
          return painted(page, number, draft ? 'Draft PR' : 'Saved', sent);
        }),
      );
      // Final status is known, but the original transition times are not. Check the final summary
      // separately after all samples, through the same status and result requests the page uses.
      for (const [i, task] of run.assignments.entries()) task.state = tasks[i].state;
      run.finished = true;
      run.state = 'completed';
      await index.getByRole('link', { name: '#10 Done · Draft PR' }).waitFor();
      await page.getByText('Finished change 10', { exact: true }).first().waitFor();
      const drafts = page.locator('.swarm-tasks').getByRole('link', { name: 'Open the draft pull request' });
      assert.equal(await drafts.count(), SIZE);
      return samples;
    } finally {
      abort.abort();
    }
  }

  return { source, result, play };
}
