import { describe, expect, it } from 'vitest';
import { SCOPES } from '../../src/auth/scopes.js';
import { createStaticSkillProvider } from '../../src/skills/skill-provider.js';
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
});
