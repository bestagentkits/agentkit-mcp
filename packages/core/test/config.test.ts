import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';

const base = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
};

describe('parseConfig', () => {
  it('parses a valid environment and defaults to required auth', () => {
    const config = parseConfig(base, { version: '1.0.0' });
    expect(config).toMatchObject({
      resourceUrl: 'https://staging.mcp.agentkit.best/mcp',
      issuer: 'https://staging.agentkit.best',
      authMode: 'required',
      allowedHosts: ['staging.mcp.agentkit.best'],
      version: '1.0.0',
    });
  });

  it('refuses disabled auth on a public host', () => {
    expect(() => parseConfig({ ...base, AUTH_MODE: 'disabled' }, { version: '1' })).toThrow(/loopback/);
  });

  it('allows disabled auth on loopback', () => {
    const config = parseConfig(
      { MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp', OAUTH_ISSUER: 'https://agentkit.best', AUTH_MODE: 'disabled' },
      { version: '1' },
    );
    expect(config.authMode).toBe('disabled');
  });

  it.each([
    ['plain http', { ...base, MCP_RESOURCE_URL: 'http://example.com/mcp' }, /https/],
    ['credentials in url', { ...base, OAUTH_ISSUER: 'https://u:p@agentkit.best' }, /credentials/],
    ['missing issuer', { MCP_RESOURCE_URL: base.MCP_RESOURCE_URL }, /OAUTH_ISSUER is required/],
    ['bad auth mode', { ...base, AUTH_MODE: 'open' }, /AUTH_MODE/],
  ])('rejects %s', (_label, env, message) => {
    expect(() => parseConfig(env as Record<string, string>, { version: '1' })).toThrow(message);
  });
});
