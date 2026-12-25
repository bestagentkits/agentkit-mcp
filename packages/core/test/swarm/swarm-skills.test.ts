import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { SCOPES } from '../../src/auth/scopes.js';
import { DEFAULT_DECISION_CONFIG } from '../../src/decisions/decision-config.js';
import { writeDecisionConfig } from '../../src/modules/gateway/decision-store.js';
import { createStaticSkillProvider, type SkillProvider } from '../../src/skills/skill-provider.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { runSkillSources } from '../../src/swarm/run-skills.js';
import { inputsFor } from '../../src/swarm/terms.js';
import { agent, code, createFilesHarness, owner, task, value } from './swarm-harness.js';

const COMMITS = 'skill://conventional-commits/SKILL.md';
const TOOLS = 'skill://mcp-tool-design/SKILL.md';
const reader = () => agent({ scopes: [SCOPES.swarmRead, SCOPES.swarmRun, SCOPES.skillsRead] });
const gateway = async () => createFilesHarness([], undefined, { skills: await runSkillSources(undefined) });

describe('Skills of a Swarm run', () => {
  it('copies the named skills into the run, names them and says where their text goes', async () => {
    const h = await gateway();
    const work = { ...task(), skills: [TOOLS] };
    const quote = value(await h.service.preview(reader(), work));
    expect(quote.terms.files).toMatchObject([{ name: 'mcp-tool-design', kind: 'skill', sha256: expect.any(String) }]);
    expect(quote.plan?.join(' ')).toContain('Skills for the agent: mcp-tool-design');
    expect(quote.dataHandling.notes.join(' ')).toContain('their text goes to the AI model');
    // A preview stores nothing.
    expect(h.objects.size).toBe(0);

    const answer = value(await h.service.start(reader(), work, 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a run');
    expect(answer.message).toContain('mcp-tool-design');
    const [row] = await h.rows<{ request: string }>('SELECT request FROM swarm_runs');
    const [input] = JSON.parse(row?.request ?? '{}').inputs;
    expect(input).toMatchObject({ name: 'mcp-tool-design', kind: 'skill', description: expect.any(String) });
    expect(input).not.toHaveProperty('uri');
    expect(input.sha256).toBe(quote.terms.files[0]?.sha256);
    // The runtime got the snapshot with every file of the skill.
    const bytes = h.files.inputs.get(answer.run.runId)?.files.get(input.id);
    expect(new TextDecoder().decode(bytes)).toContain('references/annotations.md');
    // Repeating the call finds the run.
    expect(value(await h.service.start(reader(), work, 'mcp'))).toMatchObject({ replayed: true });
    expect(code(await h.service.start(reader(), { ...work, skills: [COMMITS] }, 'mcp'))).toBe('idempotency_conflict');
  });

  it('starts an approved run with the snapshot the person was shown', async () => {
    const h = await gateway();
    await h.asking(reader());
    const work = { ...task(), skills: [TOOLS] };
    const asked = value(await h.service.start(reader(), work, 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected a request');
    expect(asked.approval.plan?.join(' ')).toContain('mcp-tool-design');
    value(await h.service.decideApproval(owner(), asked.approval.approvalId, 'approved'));
    // Repeating while nothing changed stores no second copy.
    const stored = h.objects.size;
    expect(value(await h.service.start(reader(), work, 'mcp'))).toMatchObject({ status: 'started' });
    expect(h.objects.size).toBe(stored);
  });

  it('takes only a skill the request names, and none when asked for none', async () => {
    const h = await gateway();
    const goal = 'Review our commit messages against conventional commits';
    const names = async (input: Parameters<typeof h.service.preview>[1]) =>
      value(await h.service.preview(reader(), input)).terms.files.map(({ name }) => name);
    expect(await names(task('key-1', { goal }))).toEqual(['conventional-commits']);
    expect(await names({ ...task('key-1', { goal }), skills: [] })).toEqual([]);
    expect(await names(task('key-1', { goal: 'Compare the prices of three tools' }))).toEqual([]);
    // Without the scope nothing is read.
    expect(value(await h.service.preview(agent(), task('key-1', { goal }))).terms.files).toEqual([]);
  });

  it('keeps the terms and digest of a run without skills as they were', async () => {
    const h = await gateway();
    const plain = await createFilesHarness();
    const work = task();
    await h.service.start(reader(), work, 'mcp');
    await plain.service.start(reader(), work, 'mcp');
    const digest = async (from: typeof h) =>
      (await from.rows<{ request_digest: string }>('SELECT request_digest FROM swarm_runs'))[0]?.request_digest;
    expect(await digest(h)).toBe(await digest(plain));
  });

  it('refuses a skill that is not built in or installed, such as a paid kit skill', async () => {
    const h = await gateway();
    const paid = { ...task(), skills: ['skill://agentkit/seo/SKILL.md'] };
    const refused = await h.service.start(reader(), paid, 'mcp');
    expect(code(refused)).toBe('file_not_usable');
    expect(refused.ok ? '' : refused.error.message).toContain('paid kit skills cannot');
    expect(await h.rows('SELECT 1 FROM swarm_runs')).toEqual([]);
    expect(code(await h.service.preview(agent(), { ...task(), skills: [TOOLS] }))).toBe('insufficient_scope');
  });

  it('refuses a skill that holds a credential', async () => {
    const secret = ['ghp', 'A1b2C3d4'.repeat(5).slice(0, 36)].join('_');
    const skills = await createStaticSkillProvider({
      'leaky/SKILL.md': `---\nname: leaky\ndescription: A skill.\n---\ntoken ${secret}\n`,
    });
    const h = await createFilesHarness([], undefined, { skills });
    const refused = await h.service.preview(reader(), { ...task(), skills: ['skill://leaky/SKILL.md'] });
    expect(code(refused)).toBe('file_holds_secret');
    expect(JSON.stringify(refused)).not.toContain(secret);
  });

  it('keeps room for only as many skills as inputs allow', () => {
    const input = inputsFor(false, true).start;
    const four = ['a', 'b', 'c', 'd'];
    expect(input.safeParse({ idempotencyKey: 'k', goal: 'g', skills: four }).success).toBe(false);
    expect(inputsFor(false).start.safeParse({ idempotencyKey: 'k', goal: 'g', skills: [] }).success).toBe(false);
  });

  const picked = async (h: Awaited<ReturnType<typeof gateway>>, goal: string, instructions?: string) =>
    value(await h.service.preview(reader(), task('key-1', { goal, instructions }))).terms.files.map(({ name }) => name);

  it('takes a skill only for its name as a phrase, never negated', async () => {
    const h = await gateway();
    for (const goal of [
      'Walk through the release checklist for our service',
      'Follow the release-checklist before promoting',
    ]) {
      expect(await picked(h, goal), goal).toEqual(['release-checklist']);
    }
    for (const goal of [
      'Do not use the release checklist here',
      'Leave the release checklist out of this',
      'Ship it without the release checklist',
      'Don’t follow the release checklist',
      'Đừng dùng release checklist cho việc này',
      'Release checklist: not needed this time',
      'Leave out the release checklist',
      'Leave the release checklist alone',
      'The release checklist is unnecessary here',
      'Do not use e.g. the release checklist',
      'Skip these, i.e. the release checklist',
      'Do not use:\n\nthe release checklist',
      'Check the list before the release',
      'Our release. Checklist items are attached',
      'Update docs/release-checklist.md',
      `Read the release checklist ${'and more '.repeat(150)}`.concat('but never follow it'),
    ]) {
      expect(await picked(h, goal), goal).toEqual([]);
    }
    expect(await picked(h, 'Walk through the release checklist', 'Push nothing, and do not merge')).toEqual([
      'release-checklist',
    ]);
  });

  it('takes a skill with a one-word name only when it is called a skill', async () => {
    const skills = await createStaticSkillProvider({
      'research/SKILL.md': '---\nname: research\ndescription: Research prices of tools and compare them.\n---\nx\n',
    });
    const h = await createFilesHarness([], undefined, { skills });
    expect(await picked(h, 'Research the prices of three tools and compare them')).toEqual([]);
    expect(await picked(h, 'Use the research skill to compare prices')).toEqual(['research']);
    expect(await picked(h, 'Compare prices without the research skill')).toEqual([]);
  });

  it('takes no skill the owner prefers to avoid', async () => {
    const h = await gateway();
    const goal = 'Walk through the release checklist for our service';
    const rules = [{ effect: 'avoid' as const, kind: 'skill' as const }];
    const audit = sqlAuditSink(h.db);
    await writeDecisionConfig(h.db, audit, reader(), { ...DEFAULT_DECISION_CONFIG, rules }, undefined, 1);
    expect(await picked(h, goal)).toEqual([]);
  });

  /** A library whose skill is installed but not loaded: no listing shows it, its URI answers. */
  async function library(overrides: Partial<SkillProvider> = {}) {
    const loaded = await createStaticSkillProvider({
      'acme/SKILL.md': '---\nname: acme\ndescription: Acme house style.\n---\nx\n',
    });
    const uri = 'skill://pub/acme/SKILL.md';
    const [entry] = await loaded.list(undefined);
    const provider: SkillProvider = {
      list: async () => [],
      get: async (asked) => (asked === uri && entry ? { ...entry, uri, resources: [] } : undefined),
      read: async () => loaded.read('skill://acme/SKILL.md', undefined),
      ...overrides,
    };
    return { uri, h: await createFilesHarness([], undefined, { skills: await runSkillSources(provider) }) };
  }

  it('takes an installed skill that no listing shows yet, and names its publisher', async () => {
    const { h, uri } = await library();
    const quote = value(await h.service.preview(reader(), { ...task(), skills: [uri] }));
    expect(quote.plan?.join(' ')).toContain('acme (pub/acme from your library)');
  });

  it('says that a skill could not be read when its source fails', async () => {
    const { h, uri } = await library({
      read: async () => {
        throw new Error('unreachable');
      },
    });
    const refused = await h.service.preview(reader(), { ...task(), skills: [uri] });
    expect(code(refused)).toBe('file_not_usable');
    expect(refused.ok ? '' : refused.error.message).toContain('could not be read completely');
  });

  it('starts without a chosen skill that cannot be stored, but not without a named one', async () => {
    const h = await gateway();
    const goal = 'Walk through the release checklist';
    h.storage.fails = 'put';
    const named = { ...task('key-2', { goal }), skills: [TOOLS] };
    expect(code(await h.service.start(reader(), named, 'mcp'))).toBe('runtime_unavailable');
    const answer = value(await h.service.start(reader(), task('key-1', { goal }), 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a run');
    expect(answer.message).not.toContain('can read the skills');
    const [row] = await h.rows<{ request: string }>('SELECT request FROM swarm_runs');
    expect(JSON.parse(row?.request ?? '{}').inputs).toBeUndefined();
    expect(await h.rows('SELECT 1 FROM artifacts')).toEqual([]);
  });

  it('leaves no copy behind when another run is still running', async () => {
    const h = await gateway();
    const skills = [TOOLS];
    value(await h.service.start(reader(), task('key-1'), 'mcp'));
    for (let run = 2; run <= SWARM_LIMITS.runningRunsPerOwner; run += 1) {
      value(await h.service.start(reader(), task(`key-${run}`), 'mcp'));
    }
    const refused = await h.service.start(reader(), { ...task('key-last'), skills }, 'mcp');
    expect(code(refused)).toBe('run_limit');
    expect(h.objects.size).toBe(0);
    expect(await h.rows('SELECT 1 FROM artifacts')).toEqual([]);
  });
});
