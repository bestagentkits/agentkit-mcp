import { expect } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { createRateLimiter } from '../../src/modules/gateway/rate-limit.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import { createStatusComments } from '../../src/swarm/triggers/comments.js';
import type { GitHubDelivery } from '../../src/swarm/triggers/github-delivery.js';
import { createTriggerService } from '../../src/swarm/triggers/service.js';
import { purgeTriggerRecords } from '../../src/swarm/triggers/store.js';
import { createGitHubFake } from './github-fake.js';
import { CONSOLE, createSwarmHarness, owner, value } from './swarm-harness.js';

/** Triggers that arrive together, or while their rule is changed, on any database the gateway runs on. */
export function triggerRaces(open: () => SqlDatabase | Promise<SqlDatabase>) {
  async function ready() {
    const h = await createSwarmHarness([{ do: 'hang' }], await open());
    const github = createGitHubFake();
    const service = h.serviceOver(h.db, undefined, { connector: github.connector, origin: 'https://gw.test' });
    // A person of their own, so that one test never meets the rows of another.
    const person = owner({ subject: `person-${crypto.randomUUID()}` });
    const { url } = value(await service.connectGitHub(person));
    value(await service.completeGitHub(person, github.signIn(url, 101)));
    /** How often the GitHub Worker was asked to write. */
    const written: string[] = [];
    const comments = createStatusComments({
      db: h.db,
      now: () => h.clock.now,
      consoleUrl: 'https://gw.test/console/swarm',
      connector: {
        permitted: async () => ({ ok: true, permitted: true }),
        comment: async (request) => {
          written.push(request.key);
          return { ok: true, commentId: 1 };
        },
      },
    });
    const triggers = createTriggerService({
      comments,
      db: h.db,
      audit: sqlAuditSink(h.db),
      now: () => h.clock.now,
      deciderClientId: CONSOLE,
      swarm: service,
      github: github.connector,
      rateLimiter: createRateLimiter(h.db, { now: () => h.clock.now }),
    });
    const made = value(
      await triggers.create(person, {
        repository: 'acme/app',
        perRunMicros: 5_000_000,
        perDayMicros: 20_000_000,
        activate: true,
      }),
    ).trigger;
    if (!made) throw new Error('Expected a rule');
    const delivery = (kind: 'labeled' | 'comment'): GitHubDelivery => ({
      kind,
      repositoryId: 7001,
      installationId: 501,
      issue: 12,
      sender: { id: 101, login: 'octo-ann' },
      assignee: null,
      occurredAt: h.clock.now,
    });
    const send = (kind: 'labeled' | 'comment') => triggers.deliver(delivery(kind), new TextEncoder().encode(kind));
    const working = () =>
      h.rows<{ id: string; ending: string | null }>(
        `SELECT id, ending FROM swarm_runs WHERE owner = '${person.subject}'`,
      );
    return { ...h, triggers, comments, written, person, rule: made, send, working };
  }

  return {
    async twoDeliveries() {
      const h = await ready();
      const outcomes = await Promise.all([h.send('labeled'), h.send('comment')]);
      expect(await h.working()).toHaveLength(1);
      expect(outcomes.filter(({ outcome }) => outcome === 'started').length).toBeLessThanOrEqual(1);
      const list = value(await h.triggers.list(h.person, { limit: 5, offset: 0 }));
      expect(list.triggers[0]?.lastOutcomes).toHaveLength(2);
      await purgeTriggerRecords(h.db, h.clock.now + 2 * 86_400_000, 100);
      expect(await h.rows('SELECT * FROM swarm_trigger_deliveries')).toEqual([]);
    },

    async twoCommentPosts() {
      const h = await ready();
      await h.send('labeled');
      await Promise.all([h.comments.postDue(5), h.comments.postDue(5)]);
      expect(h.written.filter((key) => key.startsWith(h.rule.id))).toHaveLength(1);
    },

    async againstPauseAndRevoke() {
      for (const action of ['pause', 'revoke'] as const) {
        const h = await ready();
        const [outcome] = await Promise.all([h.send('labeled'), h.triggers.change(h.person, h.rule.id, action)]);
        const runs = await h.working();
        // Either the change came first and nothing started, or the run exists and a revoke ends it.
        if (outcome.outcome !== 'started') expect(runs).toEqual([]);
        else if (action === 'revoke') expect(runs).toMatchObject([{ ending: 'revoke' }]);
        value(await h.triggers.change(h.person, h.rule.id, 'revoke'));
        h.clock.now += 1_000;
        expect(await h.send('comment')).toEqual({ outcome: 'ignored', reason: 'no_rule' });
      }
    },
  };
}
