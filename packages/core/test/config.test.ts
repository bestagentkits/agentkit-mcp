import { describe, expect, it } from 'vitest';
import { DEFAULT_UPSTREAM_MAX_RESULT_BYTES, MAX_UPSTREAM_MAX_RESULT_BYTES, parseConfig } from '../src/config.js';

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

  it('defaults UPSTREAM_MAX_RESULT_BYTES to 2 MiB and accepts values up to the maximum', () => {
    expect(parseConfig(base, { version: '1' }).upstreamMaxResultBytes).toBe(DEFAULT_UPSTREAM_MAX_RESULT_BYTES);
    expect(DEFAULT_UPSTREAM_MAX_RESULT_BYTES).toBe(2 * 1024 * 1024);
    expect(parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: '' }, { version: '1' }).upstreamMaxResultBytes).toBe(
      DEFAULT_UPSTREAM_MAX_RESULT_BYTES,
    );
    expect(
      parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: ' 65536 ' }, { version: '1' }).upstreamMaxResultBytes,
    ).toBe(65536);
    expect(
      parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: String(MAX_UPSTREAM_MAX_RESULT_BYTES) }, { version: '1' })
        .upstreamMaxResultBytes,
    ).toBe(32 * 1024 * 1024);
  });

  it.each(['0', '-1', '1.5', '1e6', 'abc', String(32 * 1024 * 1024 + 1)])(
    'refuses UPSTREAM_MAX_RESULT_BYTES=%s',
    (value) => {
      expect(() => parseConfig({ ...base, UPSTREAM_MAX_RESULT_BYTES: value }, { version: '1' })).toThrow(
        /UPSTREAM_MAX_RESULT_BYTES must be a whole number of bytes from 1 to 33554432/,
      );
    },
  );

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
