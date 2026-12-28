import { afterEach, describe, expect, it } from 'vitest';
import { createNodeGateway } from '../src/index.js';

const ON = {
  MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp',
  OAUTH_ISSUER: 'https://as.test',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'node-test',
  AGENTKIT_MCP_HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_PATH: ':memory:',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) }),
  CONSOLE_ENABLED: 'true',
  CONSOLE_OAUTH_CLIENT_ID: 'console',
  SWARM_ENABLED: 'true',
  SWARM_RUNTIME_KEY: 'k'.repeat(32),
  SWARM_RUNTIME_URL: 'https://runtime.test',
};
const open: { close(): void }[] = [];
afterEach(() => {
  for (const gateway of open.splice(0)) gateway.close();
});

async function capabilities(env: Record<string, string>) {
  const gateway = await createNodeGateway(env);
  open.push(gateway);
  const answer = await gateway.app.fetch(new Request('http://127.0.0.1:8787/api/v1/capabilities'));
  return { gateway, text: await answer.text() };
}

describe('Swarm on Node', () => {
  it('serves the module and its scheduled pass with a runtime address', async () => {
    const { gateway, text } = await capabilities(ON);
    expect(text).toContain('swarm_start');
    expect((await gateway.runScheduled?.())?.failed).toEqual([]);
  });

  it('refuses to start without a runtime address, naming the setting', async () => {
    const { SWARM_RUNTIME_URL: _url, ...rest } = ON;
    await expect(createNodeGateway(rest)).rejects.toThrow('SWARM_RUNTIME_URL');
  });

  it('starts with GitHub connections on, which need Swarm', async () => {
    const { gateway } = await capabilities({ ...ON, SWARM_GITHUB_ENABLED: 'true' });
    const answer = await gateway.app.fetch(new Request('http://127.0.0.1:8787/api/v1/swarm/github'));
    expect(answer.status).toBe(401);
    await expect(createNodeGateway({ ...ON, SWARM_ENABLED: 'false', SWARM_GITHUB_ENABLED: 'true' })).rejects.toThrow(
      'SWARM_GITHUB_ENABLED',
    );
  });

  it('adds nothing with the flag off', async () => {
    const { text } = await capabilities({ ...ON, SWARM_ENABLED: 'false' });
    expect(text).not.toContain('swarm_');
  });

  it('serves the Swarm skill only with the flag on', async () => {
    const files = async (env: Record<string, string>) => {
      const { gateway } = await capabilities(env);
      const answer = await gateway.app.fetch(
        new Request(ON.MCP_RESOURCE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'skills_read', arguments: { uri: 'skill://swarm/SKILL.md' } },
          }),
        }),
      );
      return answer.text();
    };
    expect(await files(ON)).toContain('# Swarm');
    expect(await files({ ...ON, SWARM_ENABLED: 'false' })).toContain('skill_not_found');
  });
});
