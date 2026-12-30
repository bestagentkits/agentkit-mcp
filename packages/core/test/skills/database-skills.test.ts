import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SKILLS_EXTENSION_ID, SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/tools/skill-compat-tools.js';
import { createGatewayHarness, payload } from '../gateway/gateway-harness.js';
import { connectClient, createTestApp, RESOURCE } from '../helpers.js';

const cases = [
  ['database-setup', 'ket noi co so du lieu', 'mcp:manage'],
  ['database-query', 'tra cứu đơn hàng', 'order_ref'],
  ['database-debug', 'truy vet loi', 'observability_get_invocation'],
] as const;

describe('Database skills', () => {
  it('discovers the same verified instructions with native and compatibility clients', async () => {
    const h = await createGatewayHarness();
    const token = await h.token('skills:read');
    const client = new Client(
      { name: 'native-skills', version: '1' },
      { capabilities: { extensions: { [SKILLS_EXTENSION_ID]: {} } } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        fetch: h.fetchApp,
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const compat = await h.mcp(token);
    try {
      const native = new SkillsClient(client);
      const { skills } = await native.list();
      for (const [name, query, instruction] of cases) {
        const uri = `skill://${name}/SKILL.md`;
        const { skill } = await native.get(uri);
        expect(skills).toContainEqual(skill);
        const file = await native.read(skill);
        expect(file.verified).toBe(true);
        expect(file.body).toContain(instruction);
        const found = payload(await compat.callTool({ name: 'skills_search', arguments: { query } }));
        expect(found.results[0]).toMatchObject({ name, uri });
        const read = payload(await compat.callTool({ name: 'skills_read', arguments: { uri } }));
        expect(read).toMatchObject({ text: file.text, digest: `sha256:${await sha256Hex(file.bytes)}` });
      }
    } finally {
      await Promise.all([client.close(), compat.close()]);
    }
  });

  it('keeps database skills out of a skills-only instance', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const client = await connectClient(fetchApp, await issuer.sign());
    try {
      const listed = payload(await client.callTool({ name: 'skills_search', arguments: { query: 'database' } }));
      for (const [name] of cases) {
        expect(listed.results).not.toContainEqual(expect.objectContaining({ name }));
        const uri = `skill://${name}/SKILL.md`;
        expect((await client.callTool({ name: 'skills_read', arguments: { uri } })).isError).toBe(true);
      }
    } finally {
      await client.close();
    }
  });
});
