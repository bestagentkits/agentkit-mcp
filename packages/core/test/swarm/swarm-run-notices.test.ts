import { describe, expect, it } from 'vitest';
import { EVENT_TYPES } from '../../src/events/event-types.js';
import { summarizeRuns } from '../../src/observability/run-summary.js';
import { visibleRuns } from '../../src/swarm/viewer.js';
import { agent, CONSOLE, createSwarmHarness, FINISH, owner, task, value } from './swarm-harness.js';

type Harness = Awaited<ReturnType<typeof createSwarmHarness>>;

const notices = async (h: Harness) =>
  (
    await h.rows<{ type: 'run.finished' | 'run.stuck'; data: string; visible: number }>(
      `SELECT type, data, CASE type WHEN 'run.finished' THEN ${EVENT_TYPES['run.finished'].subjectVisibleSql}
         ELSE ${EVENT_TYPES['run.stuck'].subjectVisibleSql} END AS visible
         FROM event_outbox e ORDER BY occurred_at, type DESC`,
    )
  ).map(({ type, data, visible }) => ({ type, ...JSON.parse(data), visible }));

const summary = (h: Harness, principal = owner()) =>
  summarizeRuns(
    { db: h.db, now: () => h.clock.now, retentionDays: 90, consoleUrl: 'https://gw.test/console' },
    {
      owner: principal.subject,
      stopOwner: principal.subject,
      serviceClients: null,
      swarm: visibleRuns(principal, CONSOLE) ?? 'hidden',
    },
    {},
  );

describe('Swarm run notices', () => {
  it('reports a run that waits for its owner once, and its end once', async () => {
    const h = await createSwarmHarness([{ do: 'approval', requestId: 'publish-1', action: 'Open a draft' }, ...FINISH]);
    const { runId } = await h.started();
    expect(await notices(h)).toEqual([]);
    for (let look = 0; look < 3; look += 1) {
      await h.later();
      expect(value(await h.service.status(agent(), runId)).state).toBe('waiting_approval');
    }
    const stuck = { type: 'run.stuck', kind: 'swarm', runId, workflowId: null, reason: 'approval', visible: 1 };
    expect(await notices(h)).toEqual([stuck]);
    // Looking at a waiting run is not work of the run.
    const before = (await summary(h)).runs[0]?.lastActivityAt;
    await h.later();
    await h.service.status(agent(), runId);
    expect((await summary(h)).runs[0]?.lastActivityAt).toBe(before);
    expect(await summary(h)).toMatchObject({
      needsYou: [{ kind: 'swarm_approval', count: 1, names: [], url: 'https://gw.test/console/swarm' }],
      runs: [{ kind: 'swarm', ongoing: true, headline: 'A Swarm run waits for your approval.' }],
    });
    value(
      await h.service.decide(owner(), runId, {
        action: 'resolve_approval',
        requestId: 'publish-1',
        decision: 'approved',
      }),
    );
    for (let look = 0; look < 2; look += 1) {
      await h.later();
      expect(value(await h.service.status(agent(), runId)).state).toBe('completed');
    }
    expect(await notices(h)).toEqual([
      stuck,
      {
        type: 'run.finished',
        kind: 'swarm',
        runId,
        workflowId: null,
        status: 'completed',
        errorCode: null,
        visible: 1,
      },
    ]);
    const answer = await summary(h);
    expect(answer.needsYou).toEqual([]);
    expect(answer.runs[0]).toMatchObject({ kind: 'swarm', ongoing: false, state: 'completed' });
    // What the run was about stays on its own page.
    expect(JSON.stringify(answer)).not.toContain(task().goal);
  });

  it('reports a run that reached its limit, and a cancelled one', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 50_000, actualMicros: 150_000 }, ...FINISH]);
    const { runId } = await h.started(agent(), task('key-1', { capMicros: 100_000 }));
    await h.later();
    expect(value(await h.service.status(agent(), runId)).state).toBe('waiting_budget');
    expect(await notices(h)).toMatchObject([{ type: 'run.stuck', reason: 'budget' }]);
    expect(await summary(h)).toMatchObject({
      needsYou: [{ kind: 'swarm_budget', message: 'Raise the limit of 1 Swarm run, or stop it.' }],
      runs: [{ spentMicros: 100_000 }],
    });
    value(await h.service.control(agent(), runId, { action: 'cancel' }));
    await h.later();
    await h.service.status(agent(), runId);
    expect((await notices(h)).at(-1)).toMatchObject({ type: 'run.finished', status: 'cancelled' });
  });

  it('lists all runs for the person on the console, and only its own for an app', async () => {
    const h = await createSwarmHarness();
    const { runId } = await h.started();
    await h.later();
    expect(value(await h.service.status(agent(), runId)).finished).toBe(true);
    await h.started(agent({ clientId: 'other-client' }), task('key-2'));
    h.clock.now += 1;
    expect(await summary(h)).toMatchObject({ swarm: 'included', runs: [{}, {}] });
    expect(await summary(h, agent())).toMatchObject({ swarm: 'own', runs: [{}] });
    expect(await summary(h, agent({ grantId: 'another-session' }))).toMatchObject({ swarm: 'own', runs: [] });
    expect(await summary(h, agent({ scopes: ['observability:read'] }))).toMatchObject({ swarm: 'hidden', runs: [] });
    // The console's scope on a client that can act does not make it the person.
    const acting = owner({ scopes: ['swarm:manage', 'mcp:invoke'] });
    expect(await summary(h, acting)).toMatchObject({ swarm: 'hidden', runs: [] });
    expect((await summary(h, owner({ subject: 'user-2' }))).runs).toEqual([]);
  });
});
