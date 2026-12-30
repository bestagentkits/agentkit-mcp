import { DEEPSEEK_PRICE_VERSION, WORKSPACE_PRICE_VERSION } from '@agentkit-mcp/swarm';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/artifacts/artifact-service.js';
import { canonicalJson } from '../../src/policy/canonical-json.js';
import { type ModelPreset, SWARM_CAPABILITIES, SWARM_LIMITS, SWARM_MODEL_PRESET } from '../../src/swarm/limits.js';
import type { SwarmService } from '../../src/swarm/service.js';
import { digestOf, type SwarmTerms } from '../../src/swarm/terms.js';
import {
  agent,
  code,
  createFilesHarness,
  createSwarmHarness,
  leaveLittle,
  owner,
  task,
  text,
  value,
} from './swarm-harness.js';

const NEXT_PRESET: ModelPreset = {
  model: { provider: 'deepseek', model: 'deepseek-next' },
  priceVersion: 'later-prices',
  approvedForPrivate: false,
};
type Harness = Awaited<ReturnType<typeof createSwarmHarness>>;

const ask = async (service: SwarmService, input = task()) => {
  await leaveLittle(service, agent());
  const asked = value(await service.start(agent(), input, 'mcp'));
  if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
  return asked.approval;
};

/** The digest earlier releases stored: it also covered the presets of their time. */
async function earlierDigest(terms: SwarmTerms): Promise<string> {
  const { files, retention: _, ...rest } = terms;
  return `sha256:${await sha256Hex(text(canonicalJson({ ...rest, files: files.map(({ id }) => id) })))}`;
}
/** Turn the stored request, and its run if there is one, into rows of an earlier release. */
async function asEarlierRelease(h: Pick<Harness, 'rows'>): Promise<void> {
  const [row] = await h.rows<{ terms: string }>('SELECT terms FROM swarm_approvals');
  const terms: SwarmTerms = { ...JSON.parse(row?.terms ?? ''), priceVersion: 'simulated-1' };
  const digest = await earlierDigest(terms);
  await h.rows('UPDATE swarm_approvals SET terms = ?, terms_digest = ?', JSON.stringify(terms), digest);
  await h.rows(
    "UPDATE swarm_runs SET request = json_set(request, '$.budget.priceVersion', 'simulated-1'), request_digest = ?",
    digest,
  );
}

describe('the OpenCode Go subscription of one person', () => {
  const DEEPSEEK = SWARM_MODEL_PRESET.model;
  const GO = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
  const setup = async () => {
    const h = await createSwarmHarness();
    const naming = (owner?: string) => h.serviceOver(h.db, SWARM_MODEL_PRESET, undefined, undefined, undefined, owner);
    return { h, naming, sent: () => h.link.state.submitted.map(({ model }) => model) };
  };

  it('is used for that person only and named before anything starts', async () => {
    const { naming, sent } = await setup();
    const service = naming('user-1');
    const { terms, dataHandling } = value(await service.preview(agent(), task()));
    expect(terms).toMatchObject({ model: GO, priceVersion: WORKSPACE_PRICE_VERSION });
    expect(dataHandling.sharedWith[0]?.name).toBe('OpenCode Go');
    expect(dataHandling.notes.join(' ')).toMatch(/DeepSeek V4\.1 Flash through your own OpenCode Go subscription/);
    expect(dataHandling.notes.join(' ')).toMatch(/counted at DeepSeek's peak price/);
    const mine = value(await service.start(agent(), task(), 'mcp'));
    expect(mine).toMatchObject({
      status: 'started',
      message: expect.stringContaining('DeepSeek V4.1 Flash through your own OpenCode Go subscription'),
    });
    const other = value(await service.start(agent({ subject: 'user-2' }), task(), 'mcp'));
    expect(other).toMatchObject({
      status: 'started',
      message: expect.stringContaining('DeepSeek Flash from DeepSeek'),
    });
    expect(sent()).toEqual([GO, DEEPSEEK]);
    // Whose subscription it is stays with the gateway.
    expect(JSON.stringify([terms, dataHandling, other])).not.toContain('user-1');
  });

  it.each([undefined, '', 'user-10', 'User-1'])('is not used when the setting is %j', async (named) => {
    const { naming, sent } = await setup();
    value(await naming(named).start(agent(), task(), 'mcp'));
    expect(sent()).toEqual([DEEPSEEK]);
  });

  it('says in the request for approval which model it is about', async () => {
    const { naming } = await setup();
    const service = naming('user-1');
    await leaveLittle(service, agent());
    expect(value(await service.start(agent(), task(), 'mcp'))).toMatchObject({
      status: 'approval_required',
      message: expect.stringContaining('It uses DeepSeek V4.1 Flash through your own OpenCode Go subscription.'),
    });
  });

  it('starts with the model that was approved, also after the person is named', async () => {
    const { naming, sent } = await setup();
    const { approvalId } = await ask(naming());
    value(await naming().decideApproval(owner(), approvalId, 'approved'));
    expect(value(await naming('user-1').start(agent(), task(), 'mcp')).status).toBe('started');
    expect(sent()).toEqual([DEEPSEEK]);
  });

  it('never moves an approved request to DeepSeek once the person is no longer named', async () => {
    const { naming, sent } = await setup();
    const { approvalId } = await ask(naming('user-1'));
    value(await naming('user-1').decideApproval(owner(), approvalId, 'approved'));
    for (const service of [naming(), naming('user-2')]) {
      expect(code(await service.start(agent(), task(), 'mcp'))).toBe('approval_expired');
    }
    expect(sent()).toEqual([]);
    expect(value(await naming('user-1').start(agent(), task(), 'mcp')).status).toBe('started');
    expect(sent()).toEqual([GO]);
  });

  it('is not used for private work', async () => {
    const h = await createSwarmHarness();
    const service = h.serviceOver(h.db, undefined, undefined, undefined, undefined, 'user-1');
    const refused = await service.start(agent(), task('key-1', { privacy: 'private' }), 'mcp');
    expect(refused.ok).toBe(false);
    expect(h.link.state.submitted).toEqual([]);
  });
});

describe('repeated requests and changed presets', () => {
  it('offers the model and prices of the preset, with one owner of the price version', async () => {
    const h = await createSwarmHarness();
    const { terms } = value(await h.serviceOver(h.db, SWARM_MODEL_PRESET).preview(agent(), task()));
    expect(terms).toMatchObject({
      model: SWARM_MODEL_PRESET.model,
      priceVersion: WORKSPACE_PRICE_VERSION,
      capMicros: SWARM_LIMITS.defaultCapMicros,
    });
  });

  it('refuses an open request whose fixed terms no longer run, without using its approval', async () => {
    const h = await createSwarmHarness();
    const { approvalId } = await ask(h.service);
    const changed: ModelPreset[] = [
      { ...SWARM_MODEL_PRESET, priceVersion: NEXT_PRESET.priceVersion },
      { ...SWARM_MODEL_PRESET, model: NEXT_PRESET.model },
    ];
    const state = async () => (await h.rows<{ state: string }>('SELECT state FROM swarm_approvals'))[0]?.state;
    const refusedByAll = async () => {
      for (const preset of changed) {
        expect(await h.serviceOver(h.db, preset).start(agent(), task(), 'mcp')).toMatchObject({
          ok: false,
          error: {
            code: 'approval_expired',
            retryable: false,
            message: expect.stringContaining('AI model, its prices or its limits changed'),
            remediation: 'Ask again with a new idempotencyKey.',
          },
        });
      }
    };
    // Nobody is asked to approve what cannot run.
    await refusedByAll();
    expect(await state()).toBe('pending');
    value(await h.service.decideApproval(owner(), approvalId, 'approved'));
    await refusedByAll();
    expect(await state()).toBe('approved');
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
    expect(h.link.state.submitted).toEqual([]);
    // A new key asks a person to approve the new terms.
    expect((await ask(h.serviceOver(h.db, NEXT_PRESET), task('key-2'))).terms).toMatchObject({
      model: NEXT_PRESET.model,
      priceVersion: NEXT_PRESET.priceVersion,
    });
    // The approval was left alone, so it still starts where its terms run.
    expect(value(await h.service.start(agent(), task(), 'mcp')).status).toBe('started');
  });

  it('lets no approval of the model prices alone pay for workspace time', async () => {
    const h = await createSwarmHarness();
    const before = h.serviceOver(h.db, { ...SWARM_MODEL_PRESET, priceVersion: DEEPSEEK_PRICE_VERSION });
    const { approvalId } = await ask(before);
    value(await before.decideApproval(owner(), approvalId, 'approved'));
    const now = h.serviceOver(h.db, SWARM_MODEL_PRESET);
    expect(code(await now.start(agent(), task(), 'mcp'))).toBe('approval_expired');
    expect(h.link.state.submitted).toEqual([]);
    expect((await ask(now, task('key-2'))).terms.priceVersion).toBe(WORKSPACE_PRICE_VERSION);
  });

  it('ends and settles a run under the prices it started with', async () => {
    const h = await createSwarmHarness();
    const before = h.serviceOver(h.db, { ...SWARM_MODEL_PRESET, priceVersion: DEEPSEEK_PRICE_VERSION });
    const first = value(await before.start(agent(), task(), 'mcp'));
    if (first.status !== 'started') throw new Error('Expected a started run');
    const now = h.serviceOver(h.db, SWARM_MODEL_PRESET);
    expect(value(await now.start(agent(), task(), 'mcp'))).toMatchObject({ status: 'started', replayed: true });
    await h.later();
    const { runId } = first.run;
    expect(value(await now.status(agent(), runId)).state).toBe('completed');
    const { spend, spendSettled } = value(await now.result(agent(), runId));
    expect(spendSettled).toBe(true);
    expect(spend).not.toHaveProperty('workspaceMicros');
    expect(h.link.state.submitted.map(({ budget }) => budget.priceVersion)).toEqual([DEEPSEEK_PRICE_VERSION]);
    expect(await h.rows('SELECT DISTINCT price_version AS v FROM swarm_ledger')).toEqual([
      { v: DEEPSEEK_PRICE_VERSION },
    ]);
    expect((await h.ledger(runId)).open).toBe(0);
  });

  it.each([
    ['capabilities', ['web.search', 'effect.publish']],
    ['maxDurationMs', SWARM_LIMITS.runCeilingMs + 1],
    ['capMicros', SWARM_LIMITS.largestLimitMicros + 1],
  ])('refuses an approved request whose %s this gateway no longer allows', async (term, stored) => {
    const h = await createSwarmHarness();
    await h.approved();
    const [row] = await h.rows<{ terms: string }>('SELECT terms FROM swarm_approvals');
    const terms: SwarmTerms = { ...JSON.parse(row?.terms ?? ''), [term]: stored };
    const digest = await digestOf(task(), terms);
    await h.rows('UPDATE swarm_approvals SET terms = ?, terms_digest = ?', JSON.stringify(terms), digest);
    expect(code(await h.service.start(agent(), task(), 'mcp'))).toBe('approval_expired');
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
  });

  it('finds a started run again after the presets changed', async () => {
    const h = await createSwarmHarness();
    const run = await h.started();
    const later = h.serviceOver(h.db, NEXT_PRESET);
    expect(value(await later.start(agent(), task(), 'mcp'))).toMatchObject({
      status: 'started',
      replayed: true,
      run: { runId: run.runId },
    });
    expect(code(await later.start(agent(), task('key-1', { goal: 'Other work' }), 'mcp'))).toBe('idempotency_conflict');
  });

  it('takes a cap that was left out as the one of the request, and never another amount', async () => {
    const h = await createSwarmHarness();
    const { approvalId } = await ask(h.service, task('key-1', { capMicros: undefined }));
    // The preset amount of the time the request was made.
    const sameAmount = task('key-1', { capMicros: SWARM_LIMITS.defaultCapMicros });
    expect((await ask(h.service, sameAmount)).approvalId).toBe(approvalId);
    const other = task('key-1', { capMicros: SWARM_LIMITS.defaultCapMicros + 1 });
    expect(code(await h.service.start(agent(), other, 'mcp'))).toBe('approval_mismatch');
    await ask(h.service, task('key-2', { capMicros: 1_000_000 }));
    expect((await ask(h.service, task('key-2', { capMicros: undefined }))).terms.capMicros).toBe(1_000_000);
  });

  it('recognizes a request that an earlier release stored, and refuses it once its prices are gone', async () => {
    const h = await createSwarmHarness();
    const { approvalId } = await ask(h.service);
    await asEarlierRelease(h);
    const earlier = h.serviceOver(h.db, { ...SWARM_MODEL_PRESET, priceVersion: 'simulated-1' });
    expect((await ask(earlier)).approvalId).toBe(approvalId);
    expect(code(await h.service.start(agent(), task('key-1', { goal: 'Other work' }), 'mcp'))).toBe(
      'approval_mismatch',
    );
    value(await h.service.decideApproval(owner(), approvalId, 'approved'));
    expect(code(await h.service.start(agent(), task(), 'mcp'))).toBe('approval_expired');
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
    expect(value(await earlier.start(agent(), task(), 'mcp')).status).toBe('started');
    expect(h.link.state.submitted[0]?.budget.priceVersion).toBe('simulated-1');
  });

  it('still finds a run that an earlier release stored, also after its content was deleted', async () => {
    const h = await createFilesHarness();
    const input = task('key-1', { files: [await h.uploaded('notes.txt', text('Some notes'))] });
    const { approvalId } = await ask(h.service, input);
    value(await h.service.decideApproval(owner(), approvalId, 'approved'));
    const runId = await h.started(input);
    await asEarlierRelease(h);
    const again = async () => value(await h.service.start(agent(), input, 'mcp'));
    expect(await again()).toMatchObject({ replayed: true, run: { runId } });
    await h.later();
    value(await h.service.status(agent(), runId));
    value(await h.service.control(agent(), runId, { action: 'purge', requestId: 'delete-it' }));
    expect(await h.rows("SELECT id FROM swarm_runs WHERE json_extract(request, '$.goal') = 'Deleted'")).toHaveLength(1);
    expect(await again()).toMatchObject({ replayed: true, run: { runId } });
    expect(code(await h.service.start(agent(), task('key-1'), 'mcp'))).toBe('idempotency_conflict');
  });
});

describe('private runs and the model', () => {
  const secretWork = task('key-1', { privacy: 'private' });

  it('refuses private work with the shipped model, at the preview and at the start', async () => {
    const h = await createSwarmHarness();
    const shipped = h.serviceOver(h.db, SWARM_MODEL_PRESET);
    for (const refused of [
      await shipped.preview(agent(), secretWork),
      await shipped.start(agent(), secretWork, 'mcp'),
    ]) {
      expect(refused).toMatchObject({
        ok: false,
        error: { code: 'private_unavailable', retryable: false, message: expect.stringContaining('not available yet') },
      });
    }
    expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
    expect(value(await shipped.preview(agent(), task())).terms.privacy).toBe('standard');
  });

  it('offers private work with an approved model', async () => {
    const h = await createSwarmHarness();
    expect(value(await h.service.preview(agent(), secretWork))).toMatchObject({
      terms: { privacy: 'private', capabilities: [...SWARM_CAPABILITIES.research] },
      blockedBy: null,
    });
    expect((await h.started(agent(), secretWork)).state).not.toBe('failed');
  });

  it('starts no approved private request once its model is not approved, but still finds its runs', async () => {
    const h = await createSwarmHarness();
    await h.approved(agent(), secretWork);
    const other: ModelPreset = { ...NEXT_PRESET, approvedForPrivate: true };
    for (const preset of [SWARM_MODEL_PRESET, other]) {
      expect(code(await h.serviceOver(h.db, preset).start(agent(), secretWork, 'mcp'))).toBe('private_unavailable');
    }
    expect(h.link.state.submitted).toEqual([]);
    value(await h.service.start(agent(), secretWork, 'mcp'));
    const replay = await h.serviceOver(h.db, SWARM_MODEL_PRESET).start(agent(), secretWork, 'mcp');
    expect(value(replay)).toMatchObject({ status: 'started', replayed: true });
  });
});

describe('priced workspace consent', () => {
  const repository = {
    provider: 'github',
    repositoryId: 7,
    repository: 'acme/shop',
    issue: null,
    baseBranch: 'main',
    baseSha: 'a'.repeat(40),
  };
  it('quotes the image and rate, binds approval and requires a replacement after a change', async () => {
    const h = await createSwarmHarness();
    let image = 'sha256:' + 'a'.repeat(64);
    Object.assign(h.link.runtime, { web: async () => ({ ok: true, search: null, workspaceImage: image }) });
    const service = h.serviceOver(h.db, SWARM_MODEL_PRESET);
    const build = task('ws-priced', { profile: 'coding', repository, workspace: 'standard-4' });
    const quote = value(await service.preview(agent(), build));
    expect(quote.terms.priceVersion).toBe('ws1.' + WORKSPACE_PRICE_VERSION + '.standard-4.' + image);
    expect(JSON.stringify(quote)).toContain('0.03342 USD per 5 minutes');
    const approved = await ask(service, build);
    expect(approved.terms.priceVersion).toBe(quote.terms.priceVersion);
    value(await service.decideApproval(owner(), approved.approvalId, 'approved'));
    image = 'sha256:' + 'b'.repeat(64);
    expect(code(await service.start(agent(), build, 'mcp'))).toBe('approval_expired');
    expect(h.link.state.submitted).toEqual([]);
    image = 'sha256:' + 'a'.repeat(64);
    expect(value(await service.start(agent(), build, 'mcp')).status).toBe('started');
    expect(h.link.state.submitted[0]?.budget.priceVersion).toBe(quote.terms.priceVersion);
  });
  it('keeps an old runtime and research out of priced workspaces', async () => {
    const h = await createSwarmHarness();
    const service = h.serviceOver(h.db, SWARM_MODEL_PRESET);
    expect(
      code(await service.preview(agent(), task('old', { profile: 'coding', repository, workspace: 'standard-3' }))),
    ).toBe('coding_unavailable');
    Object.assign(h.link.runtime, {
      web: async () => ({ ok: true, search: null, workspaceImage: 'sha256:' + 'a'.repeat(64) }),
    });
    const unpriced = h.serviceOver(h.db, NEXT_PRESET);
    expect(
      code(
        await unpriced.preview(
          agent(),
          task('unsupported', { profile: 'coding', repository, workspace: 'standard-1' }),
        ),
      ),
    ).toBe('coding_unavailable');
    expect(code(await service.preview(agent(), task('research', { workspace: 'standard-3' })))).toBe(
      'coding_unavailable',
    );
    expect(value(await service.preview(agent(), task())).terms.priceVersion).toBe(WORKSPACE_PRICE_VERSION);
  });
});
