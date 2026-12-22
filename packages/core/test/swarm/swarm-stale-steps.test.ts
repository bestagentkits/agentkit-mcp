import { afterEach, describe, expect, it, vi } from 'vitest';
import { ensureSchema } from '../../src/store/sql.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import {
  agent,
  createFilesHarness,
  interrupting,
  mortal,
  type OutputFile,
  owner,
  task,
  text,
  value,
} from './swarm-harness.js';

type Harness = Awaited<ReturnType<typeof createFilesHarness>>;

const PATCH: OutputFile = { kind: 'patch', mediaType: 'text/x-diff', content: text('+ MARKER-patch\n') };
const DAY = 86_400_000;
const PRIVACIES = ['standard', 'private'] as const;

async function finished(privacy: (typeof PRIVACIES)[number]) {
  const h = await createFilesHarness([PATCH]);
  const runId = await h.started(task('key-1', { privacy }));
  await h.later();
  return { h, runId };
}
/** Another caller deletes the content and completes that, long after the lease of the first is over. */
async function deleteMeanwhile(h: Harness, runId: string) {
  value(await h.service.control(agent(), runId, { action: 'purge' }));
  h.clock.now += SWARM_LIMITS.contentLeaseMs + 1_000;
  await h.maintain();
  await h.maintain();
  expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
  expect(h.objects.size).toBe(0);
}
/** Nothing of the file is left, and the deletion was reported once. */
async function expectGone(h: Harness, runId: string) {
  expect(h.objects.size).toBe(0);
  expect(await h.rows('SELECT id, status FROM artifacts')).toEqual([]);
  const states = await h.rows<{ state: string }>('SELECT DISTINCT state FROM swarm_files');
  expect(states).toEqual([{ state: 'deleted' }]);
  expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
  expect(await h.rows(`SELECT id FROM audit_events WHERE action = 'swarm.run.content_deleted'`)).toHaveLength(1);
}

/** Where a storing step can sleep, and how to put it to sleep there. */
const PAUSES = {
  'before the artifact row': (sql: string) => sql.includes('INSERT INTO artifacts'),
  'before the write to storage': null,
  'before it settles': (sql: string) => sql.includes('quarantine_reason = ?'),
};
/** A service whose next storing step sleeps at `pause` while `meanwhile` happens. */
async function sleeping(h: Harness, pause: keyof typeof PAUSES, meanwhile: () => Promise<void>) {
  const matches = PAUSES[pause];
  if (matches) {
    const { db, state } = interrupting(h.db, matches, meanwhile);
    await ensureSchema(db);
    return { service: h.serviceOver(db), slept: () => state.fired };
  }
  let fired = false;
  h.storage.onPut = async (write) => {
    fired = true;
    await meanwhile();
    return write();
  };
  return { service: h.service, slept: () => fired };
}
const cases = (Object.keys(PAUSES) as (keyof typeof PAUSES)[]).flatMap((pause) =>
  PRIVACIES.map((privacy) => ({ pause, privacy })),
);

describe('A storing step that outlives its lease', () => {
  afterEach(() => void vi.useRealTimers());

  it.each(cases)('leaves nothing behind when it wakes $pause of a deleted $privacy run', async ({ pause, privacy }) => {
    const { h, runId } = await finished(privacy);
    const { service, slept } = await sleeping(h, pause, () => deleteMeanwhile(h, runId));
    await service.result(agent(), runId);
    expect(slept()).toBe(true);
    await expectGone(h, runId);
    h.clock.now += DAY;
    await h.maintain();
    await expectGone(h, runId);
    expect(await h.rows('SELECT * FROM swarm_file_writes')).toEqual([]);
  });

  it.each(cases)('changes nothing when it wakes $pause and another caller stored the $privacy file', async (at) => {
    const { h, runId } = await finished(at.privacy);
    const { service } = await sleeping(h, at.pause, async () => {
      h.clock.now += SWARM_LIMITS.contentLeaseMs + 1_000;
      await h.maintain();
    });
    await service.result(agent(), runId);
    const { files, content } = value(await h.service.result(agent(), runId));
    expect(content.state).toBe('available');
    expect(files.map((file) => file.state)).toEqual(['ready']);
    expect(h.objects.size).toBe(1);
    expect(await h.rows('SELECT id FROM artifacts')).toHaveLength(1);
    // Forgetting that the key was written never touches a file that is in use.
    h.clock.now += DAY / 2;
    if (at.privacy === 'standard') {
      await h.maintain();
      expect(h.objects.size).toBe(1);
      expect(await h.rows('SELECT * FROM swarm_file_writes')).toEqual([]);
    }
  });

  it.each(PRIVACIES)(
    'is cleaned up after a crash right after the write, before or after a deletion (%s)',
    async (p) => {
      for (const deleted of ['before', 'after']) {
        const { h, runId } = await finished(p);
        const { db, state } = mortal(h.db);
        await ensureSchema(db);
        h.storage.onPut = async (write) => {
          if (deleted === 'before') await deleteMeanwhile(h, runId);
          await write();
          state.dead = true;
        };
        await h
          .serviceOver(db)
          .result(agent(), runId)
          .catch(() => undefined);
        expect(state.dead).toBe(true);
        expect(h.objects.size, deleted).toBe(1);
        if (deleted === 'after') value(await h.service.control(agent(), runId, { action: 'purge' }));
        h.clock.now += SWARM_LIMITS.contentWriteWatchMs + SWARM_LIMITS.contentLeaseMs;
        await h.maintain();
        await h.maintain();
        await expectGone(h, runId);
        h.clock.now += DAY;
        await h.maintain();
        expect(await h.rows('SELECT * FROM swarm_file_writes'), deleted).toEqual([]);
      }
    },
  );

  it.each(['delete', 'pretend'] as const)('keeps trying while storage fails to delete its file (%s)', async (fails) => {
    for (const privacy of PRIVACIES) {
      const { h, runId } = await finished(privacy);
      h.storage.onPut = async (write) => {
        await deleteMeanwhile(h, runId);
        // Longer than the key is watched, so that nothing but this step can know about it.
        h.clock.now += DAY;
        await h.maintain();
        await write();
        h.storage.fails = fails;
      };
      await h.service.result(agent(), runId);
      for (let passes = 0; passes < 3; passes += 1) {
        h.clock.now += DAY;
        await h.maintain();
        expect(h.objects.size, privacy).toBe(1);
      }
      h.storage.fails = null;
      h.clock.now += DAY;
      await h.maintain();
      await expectGone(h, runId);
      expect(await h.rows('SELECT * FROM swarm_file_writes'), privacy).toEqual([]);
    }
  });

  it('gives up on storage that does not answer while it still holds the run, and removes a write that lands late', async () => {
    expect(2 * SWARM_LIMITS.storageTimeoutMs).toBeLessThan(SWARM_LIMITS.contentLeaseMs);
    const { h, runId } = await finished('private');
    let land: (() => Promise<unknown>) | null = null;
    h.storage.onPut = (write) => {
      land = write;
      return new Promise(() => undefined);
    };
    const realTimeout = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let answered = false;
    const asked = h.service.result(agent(), runId).finally(() => {
      answered = true;
    });
    let waited = 0;
    while (!answered && waited < SWARM_LIMITS.contentLeaseMs) {
      await new Promise((resolve) => realTimeout(resolve, 1));
      if (!land) continue;
      await vi.advanceTimersByTimeAsync(1_000);
      waited += 1_000;
    }
    expect(waited).toBeLessThan(SWARM_LIMITS.contentLeaseMs);
    vi.useRealTimers();
    expect(value(await asked).files[0]?.state).toBe('pending');
    await deleteMeanwhile(h, runId);
    await (land as (() => Promise<unknown>) | null)?.();
    expect(h.objects.size).toBe(1);
    h.clock.now += SWARM_LIMITS.contentWriteWatchMs;
    await h.maintain();
    await expectGone(h, runId);
  });

  it('does not begin a write its lease no longer covers', async () => {
    const { h, runId } = await finished('standard');
    const { db } = interrupting(
      h.db,
      (sql) => sql.includes('INSERT INTO artifacts'),
      async () => {
        h.clock.now += SWARM_LIMITS.contentLeaseMs;
      },
    );
    await ensureSchema(db);
    let written = false;
    h.storage.onPut = (write) => {
      written = true;
      return write();
    };
    await h.serviceOver(db).result(agent(), runId);
    expect(written).toBe(false);
    h.storage.onPut = null;
    h.clock.now += SWARM_LIMITS.contentRetryMs * 4;
    await h.maintain();
    expect(value(await h.service.result(owner(), runId)).files[0]?.state).toBe('ready');
    expect(h.objects.size).toBe(1);
  });
});
