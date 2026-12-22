import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { expect, it } from 'vitest';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';
import { registerSkillCompatTools } from '../src/tools/skill-compat-tools.js';

const skill = (name: string, description: string) => ({
  [`${name}/SKILL.md`]: `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`,
});

it.each([
  ['go', ['golang-patterns']],
  ['go concurrency', ['golang-patterns']],
  ['db', ['data-store']],
  ['js', ['web-app']],
  // A real match keeps the loose ones out.
  ['go checks', ['reviewer']],
  ['how is the weather', []],
])('finds the skill for "%s"', async (query, names) => {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  const skills = await createStaticSkillProvider({
    ...skill('golang-patterns', 'Idiomatic Golang code.'),
    ...skill('data-store', 'Tune PostgresDB.'),
    ...skill('web-app', 'Build pages with ReactJS.'),
    ...skill('reviewer', 'Run checks.'),
  });
  registerSkillCompatTools(server, { skills, principal: undefined });
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const { structuredContent } = await client.callTool({ name: 'skills_search', arguments: { query } });
  const { results } = structuredContent as { results: { name: string }[] };
  expect(results.map(({ name }) => name)).toEqual(names);
  await client.close();
});
