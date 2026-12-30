import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { Principal } from '../src/auth/verifier.js';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';
import { registerSkillCompatTools } from '../src/tools/skill-compat-tools.js';

const principal: Principal = {
  subject: 'user-1',
  clientId: 'client-1',
  scopes: ['skills:read'],
  expiresAt: 0,
  kind: 'user',
};

async function connect(notices: string[]) {
  const server = new McpServer({ name: 'in-memory', version: '1.0.0' });
  const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
  registerSkillCompatTools(server, { skills, principal, notices: async () => notices });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'in-memory-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

describe('skill listing notices', () => {
  it.each([
    { name: 'skills_list_available', arguments: {} },
    { name: 'skills_search', arguments: { query: 'nothing-matches-this' } },
  ])('$name says why skills are missing, and nothing when all is well', async (call) => {
    const failed = await connect(['AgentKit kit skills are missing.']);
    expect((await failed.callTool(call)).structuredContent).toMatchObject({
      notices: ['AgentKit kit skills are missing.'],
    });
    await failed.close();
    const fine = await connect([]);
    expect((await fine.callTool(call)).structuredContent).not.toHaveProperty('notices');
    await fine.close();
  });
});
