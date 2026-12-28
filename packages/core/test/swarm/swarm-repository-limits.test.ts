import { describe, expect, it } from 'vitest';
import { LowerLimitsBody, SetLimitsBody } from '../../src/modules/swarm/schemas.js';
import { ensureSchema } from '../../src/store/sql.js';
import { inputsFor } from '../../src/swarm/terms.js';
import { createGitHubFake } from './github-fake.js';
import { ACCOUNT_PAGE, agent, code, createSwarmHarness, interrupting, owner, task, value } from './swarm-harness.js';

const USD = 1_000_000;
const account = () => agent({ clientId: ACCOUNT_PAGE, grantId: 'account', scopes: ['mcp:manage'] });
const other = () => agent({ clientId: 'other-client', grantId: 'other-grant' });

async function harness(hang = false) {
  const h = await createSwarmHarness(hang ? [{ do: 'hang' }] : undefined);
  const github = createGitHubFake();
  const options = { connector: github.connector, origin: 'https://gw.test' };
  const service = h.serviceOver(h.db, undefined, options);
  const { url } = value(await service.connectGitHub(owner()));
  value(await service.completeGitHub(owner(), github.signIn(url, 101)));
  const coding = (idempotencyKey = 'code-1', capMicros?: number, repository = github.app.name) =>
    inputsFor(true).start.parse({
      idempotencyKey,
      goal: 'Fix the login',
      profile: 'coding',
      repository: { repository },
      capMicros,
    });
  const lower = (amounts: Record<string, number>) =>
    service.lowerLimits(owner(), { repositoryId: github.app.id, ...amounts });
  const started = async (capMicros?: number) => {
    const answer = value(await service.start(agent(), coding('code-1', capMicros), 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a started run');
    return answer.run;
  };
  return { ...h, service, github, options, coding, lower, started };
}

describe('the owner’s repository limits', () => {
  it('keeps repository limits private, audits changes and lets only the account page raise or remove one', async () => {
    const h = await harness();
    const limits = { repositoryId: 7001, perRunMicros: 2 * USD, perDayMicros: null, perMonthMicros: null };
    expect(code(await h.service.lowerLimits(agent(), limits))).toBe('principal_not_allowed');
    const { version } = value(await h.lower({ perRunMicros: 2 * USD }));
    expect(value(await h.service.limits(owner()))).toMatchObject({
      repositories: [limits],
      perRunMicros: null,
      apps: [],
    });
    expect(value(await h.service.limits(agent()))).not.toHaveProperty('repositories');
    expect(value(await h.service.limits(owner({ subject: 'user-2' }))).repositories).toEqual([]);
    expect(code(await h.lower({ perRunMicros: 3 * USD }))).toBe('limit_not_lowered');
    const larger = { ...limits, perRunMicros: 3 * USD, version };
    expect(code(await h.service.setLimits(owner({ scopes: ['swarm:manage', 'mcp:manage'] }), larger))).toBe(
      'separation_of_duties',
    );
    expect(value(await h.service.setLimits(account(), larger)).repositories).toMatchObject([{ perRunMicros: 3 * USD }]);
    expect(code(await h.service.setLimits(account(), { ...larger, perRunMicros: null }))).toBe('limits_changed');
    expect(
      value(await h.service.setLimits(account(), { ...larger, perRunMicros: null, version: version + 1 })).repositories,
    ).toEqual([]);
    const rows = await h.rows<{ detail: string }>(
      "SELECT detail FROM audit_events WHERE action LIKE 'swarm.limits.%' AND outcome='success' ORDER BY rowid",
    );
    expect(rows.map(({ detail }) => JSON.parse(detail))).toMatchObject([
      { repositoryId: 7001, perRunMicros: 2 * USD },
      { repositoryId: 7001, fromPerRunMicros: 2 * USD, perRunMicros: 3 * USD },
      { repositoryId: 7001, fromPerRunMicros: 3 * USD, perRunMicros: null },
    ]);
  });

  it('follows the GitHub id across renames and apps and leaves unrelated work alone', async () => {
    const h = await harness();
    value(await h.lower({ perRunMicros: 2 * USD }));
    h.github.app.name = 'acme/renamed';
    expect(value(await h.service.preview(agent(), h.coding())).terms.capMicros).toBe(2 * USD);
    const request = h.coding('too-much', 3 * USD);
    expect(code(await h.service.preview(other(), request))).toBe('limit_reached');
    expect(code(await h.service.start(other(), request, 'mcp'))).toBe('limit_reached');
    expect(await h.rows('SELECT * FROM swarm_approvals')).toEqual([]);
    const second = h.github.repositories[1];
    if (!second) throw new Error('Expected another repository');
    second.push.add(101);
    expect(
      value(await h.service.preview(agent(), h.coding('another', undefined, second.name))).terms.capMicros,
    ).toBeNull();
    expect(value(await h.service.preview(agent(), task())).terms.capMicros).toBe(5 * USD);
    expect((await h.started()).spend.capMicros).toBe(2 * USD);
  });

  it('cannot claim a different repository by supplying a raw target after GitHub is turned off', async () => {
    const h = await harness();
    const offline = h.serviceOver(h.db);
    const request = task('manual', {
      profile: 'coding',
      repository: {
        provider: 'github',
        repositoryId: 7002,
        repository: 'acme/app',
        issue: null,
        baseBranch: 'main',
        baseSha: 'a'.repeat(40),
      },
    });
    expect(value(await offline.preview(agent(), request)).terms.capMicros).toBe(5 * USD);
    value(await h.lower({ perRunMicros: USD }));
    expect(code(await offline.start(agent(), request, 'mcp'))).toBe('limit_reached');
    expect(await h.rows('SELECT * FROM swarm_runs')).toEqual([]);
    expect(value(await offline.preview(agent(), task())).terms.capMicros).toBe(5 * USD);
  });

  it('counts settled charges after record deletion, across apps and UTC periods', async () => {
    const h = await harness();
    value(await h.lower({ perDayMicros: 2 * USD, perMonthMicros: 3 * USD }));
    const run = await h.started();
    expect(run.spend.capMicros).toBe(2 * USD);
    await h.later();
    await h.service.status(agent(), run.runId);
    await h.later();
    await h.service.status(agent(), run.runId);
    const { settle } = await h.ledger(run.runId);
    expect(settle).toBe(30_000);
    const preview = async () => value(await h.service.preview(other(), h.coding())).terms.capMicros;
    expect(await preview()).toBe(2 * USD - settle);
    value(await h.service.control(owner(), run.runId, { action: 'purge' }));
    expect(await preview()).toBe(2 * USD - settle);
    await h.rows('DELETE FROM swarm_runs WHERE id = ?', run.runId);
    expect(await preview()).toBe(2 * USD - settle);
    h.clock.now = Date.parse('2026-12-21T00:00:00Z');
    expect(await preview()).toBe(2 * USD);
    value(await h.lower({ perMonthMicros: USD }));
    expect(await preview()).toBe(USD - settle);
    h.clock.now = Date.parse('2027-01-01T00:00:00Z');
    expect(await preview()).toBe(USD);
  });

  it('rechecks the remaining amount after a person approves an exception to an app limit', async () => {
    const h = await harness();
    value(await h.lower({ perDayMicros: 2 * USD }));
    value(await h.service.lowerLimits(agent(), { clientId: 'agent-client', perRunMicros: USD }));
    const asked = h.coding('review', 2 * USD);
    const wait = value(await h.service.start(agent(), asked, 'mcp'));
    if (wait.status !== 'approval_required') throw new Error('Expected the app limit to ask first');
    value(await h.service.decideApproval(owner(), wait.approval.approvalId, 'approved'));
    const taken = value(await h.service.start(other(), h.coding('meanwhile', USD), 'mcp'));
    if (taken.status !== 'started') throw new Error('Expected another app to start');
    await h.later();
    value(await h.service.status(other(), taken.run.runId));
    await h.later();
    value(await h.service.status(other(), taken.run.runId));
    expect(code(await h.service.start(agent(), asked, 'mcp'))).toBe('limit_reached');
    expect(await h.rows('SELECT id FROM swarm_runs')).toHaveLength(1);
  });

  it('never lets another app spend a concurrent hold twice', async () => {
    const h = await harness(true);
    value(await h.lower({ perDayMicros: 2 * USD }));
    const requests = [agent(), other()].map((who, i) => h.service.start(who, h.coding(`code-${i}`, 2 * USD), 'mcp'));
    const answers = await Promise.all(requests);
    expect(answers.filter((a) => a.ok && a.value.status === 'started')).toHaveLength(1);
    expect(await h.rows('SELECT repository_id,amount_micros FROM swarm_ledger WHERE seq=0')).toEqual([
      { repository_id: 7001, amount_micros: 2 * USD },
    ]);
    expect(code(await h.service.preview(agent(), h.coding()))).toBe('limit_reached');
  });

  it('protects the original period on cap increases and rechecks the limit inside the ledger write', async () => {
    const h = await harness(true);
    value(await h.lower({ perDayMicros: 3 * USD }));
    const { runId } = await h.started(USD);
    expect(value(await h.service.status(owner(), runId)).raisableToMicros).toBe(3 * USD);
    const raise = (capMicros: number) => ({ action: 'raise_cap' as const, capMicros });
    expect(code(await h.service.decide(owner(), runId, raise(4 * USD)))).toBe('limit_reached');
    const { db, state } = interrupting(
      h.db,
      (sql) => sql.startsWith('INSERT INTO swarm_ledger'),
      async () => {
        value(await h.lower({ perRunMicros: 2 * USD }));
      },
    );
    await ensureSchema(db);
    const racing = h.serviceOver(db, undefined, h.options);
    expect(code(await racing.decide(owner(), runId, raise(3 * USD)))).toBe('limit_reached');
    expect(state.fired).toBe(true);
    expect((await h.ledger(runId)).hold).toBe(USD);
    value(await h.service.decide(owner(), runId, raise(2 * USD)));
    expect((await h.ledger(runId)).hold).toBe(2 * USD);
  });
});

describe('project ceilings', () => {
  const project = {
    projectRepositoryIds: [7002, 7001],
    perRunMicros: null,
    perDayMicros: 2 * USD,
    perMonthMicros: 3 * USD,
  };

  it('requires a single scope and a bounded set of distinct GitHub IDs', () => {
    for (const input of [
      { clientId: 'app' },
      { repositoryId: 7001 },
      { projectRepositoryIds: [7001] },
      { projectRepositoryIds: [7001, 7001] },
      { projectRepositoryIds: [0, 7001] },
      { projectRepositoryIds: Array.from({ length: 21 }, (_, i) => i + 1) },
    ]) {
      expect(LowerLimitsBody.safeParse({ ...project, ...input }).success).toBe(false);
      expect(SetLimitsBody.safeParse({ ...project, ...input, version: 0 }).success).toBe(false);
    }
    expect(LowerLimitsBody.safeParse(project).success).toBe(true);
    expect(SetLimitsBody.safeParse({ ...project, version: 0 }).success).toBe(true);
  });

  it('keeps membership private, uses a stable set key, audits and guards changes', async () => {
    const h = await harness();
    expect(code(await h.service.lowerLimits(agent(), project))).toBe('principal_not_allowed');
    const { version, projects } = value(await h.service.lowerLimits(owner(), project));
    const ordered = { ...project, projectRepositoryIds: [7001, 7002] };
    expect(projects).toEqual([ordered]);
    expect(value(await h.service.limits(agent()))).not.toHaveProperty('projects');
    expect(value(await h.service.limits(owner({ subject: 'user-2' }))).projects).toEqual([]);
    expect(code(await h.service.lowerLimits(owner(), { ...ordered, perDayMicros: 4 * USD }))).toBe('limit_not_lowered');
    const clear = { ...ordered, perDayMicros: null, perMonthMicros: null };
    expect(code(await h.service.setLimits(account(), { ...clear, version: version - 1 }))).toBe('limits_changed');
    expect(value(await h.service.setLimits(account(), { ...clear, version })).projects).toEqual([]);
    const rows = await h.rows<{ detail: string }>(
      "SELECT detail FROM audit_events WHERE action LIKE 'swarm.limits.%' AND outcome='success' ORDER BY rowid",
    );
    expect(rows.map(({ detail }) => JSON.parse(detail))).toMatchObject(
      [ordered, clear].map((limit) => ({ ...limit, projectRepositoryIds: '7001,7002' })),
    );
  });

  it('shares settled charges across clients and repositories after deletion and combines overlapping limits', async () => {
    const h = await harness();
    const second = h.github.repositories[1];
    if (!second) throw new Error('Expected another repository');
    second.push.add(101);
    value(await h.service.lowerLimits(owner(), project));
    const run = await h.started();
    expect(run.spend.capMicros).toBe(2 * USD);
    await h.later();
    await h.service.status(agent(), run.runId);
    await h.later();
    await h.service.status(agent(), run.runId);
    const { settle } = await h.ledger(run.runId);
    expect(settle).toBe(30_000);
    const preview = async () =>
      value(await h.service.preview(other(), h.coding('two', undefined, second.name))).terms.capMicros;
    expect(await preview()).toBe(2 * USD - settle);
    value(await h.service.control(owner(), run.runId, { action: 'purge' }));
    await h.rows('DELETE FROM swarm_runs WHERE id = ?', run.runId);
    expect(await preview()).toBe(2 * USD - settle);
    h.clock.now = Date.parse('2026-12-21T00:00:00Z');
    value(await h.service.lowerLimits(owner(), { projectRepositoryIds: [7001, 7002], perMonthMicros: 2 * USD }));
    expect(await preview()).toBe(2 * USD - settle);
    h.clock.now = Date.parse('2027-01-01T00:00:00Z');
    expect(await preview()).toBe(2 * USD);
    value(await h.service.lowerLimits(owner(), { projectRepositoryIds: [7002, 7003], perRunMicros: USD }));
    expect(await preview()).toBe(USD);
    value(await h.service.lowerLimits(owner(), { repositoryId: 7002, perRunMicros: USD / 2 }));
    expect(await preview()).toBe(USD / 2);
    expect(value(await h.service.preview(agent(), h.coding())).terms.capMicros).toBe(2 * USD);
    expect(value(await h.service.preview(agent(), task())).terms.capMicros).toBe(5 * USD);
  });

  it('checks project membership again inside a racing increase of the hold', async () => {
    const h = await harness(true);
    const { runId } = await h.started(USD);
    const { db, state } = interrupting(
      h.db,
      (sql) => sql.startsWith('INSERT INTO swarm_ledger'),
      async () => {
        value(await h.service.lowerLimits(owner(), project));
      },
    );
    await ensureSchema(db);
    const racing = h.serviceOver(db, undefined, h.options);
    expect(code(await racing.decide(owner(), runId, { action: 'raise_cap', capMicros: 3 * USD }))).toBe(
      'limit_reached',
    );
    expect(state.fired).toBe(true);
    expect((await h.ledger(runId)).hold).toBe(USD);
    value(await h.service.decide(owner(), runId, { action: 'raise_cap', capMicros: 2 * USD }));
    expect((await h.ledger(runId)).hold).toBe(2 * USD);
  });
});
