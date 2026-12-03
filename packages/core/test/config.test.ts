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

describe('parseConfig SCHEDULED_REFRESH_LIMIT', () => {
  it('leaves the limit to the gateway default when unset or empty', () => {
    expect(parseConfig(base, { version: '1' }).scheduledRefreshLimit).toBeUndefined();
    expect(
      parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: ' ' }, { version: '1' }).scheduledRefreshLimit,
    ).toBeUndefined();
  });

  it('parses a whole number from 1 to 100', () => {
    expect(parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: '1' }, { version: '1' }).scheduledRefreshLimit).toBe(1);
    expect(parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: ' 50 ' }, { version: '1' }).scheduledRefreshLimit).toBe(50);
    expect(parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: '100' }, { version: '1' }).scheduledRefreshLimit).toBe(100);
  });

  it('refuses other values without echoing them', () => {
    for (const value of ['0', '101', '2.5', '-3', '1e2', 'ten', '0x10', '99999']) {
      let message = '';
      try {
        parseConfig({ ...base, SCHEDULED_REFRESH_LIMIT: value }, { version: '1' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe('SCHEDULED_REFRESH_LIMIT must be a whole number from 1 to 100');
    }
  });
});

describe('parseConfig SkillX settings', () => {
  const PIN = `@publisher/review-guardrails@1.2.0@sha256:${'a'.repeat(64)}`;

  it('leaves SkillX off when no package is configured', () => {
    expect(parseConfig(base, { version: '1' }).skillx).toBeUndefined();
  });

  it('parses pinned packages and defaults the registry to skillx.sh', () => {
    const config = parseConfig({ ...base, SKILLX_PACKAGES: ` ${PIN} , ${PIN}` }, { version: '1' });
    expect(config.skillx).toEqual({ baseUrl: 'https://skillx.sh', packages: [PIN] });
  });

  it('accepts a custom registry origin', () => {
    const config = parseConfig(
      { ...base, SKILLX_PACKAGES: PIN, SKILLX_BASE_URL: 'https://registry.example' },
      { version: '1' },
    );
    expect(config.skillx?.baseUrl).toBe('https://registry.example');
  });

  it('refuses an entitlement token without echoing it', () => {
    const token = 'sx_secret_value_never_echoed';
    let message = '';
    try {
      parseConfig({ ...base, SKILLX_PACKAGES: PIN, SKILLX_TOKEN: token }, { version: '1' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/SKILLX_TOKEN is not supported/);
    expect(message).not.toContain(token);
    expect(() => parseConfig({ ...base, SKILLX_TOKEN: token }, { version: '1' })).toThrow(/SKILLX_TOKEN/);
  });

  it.each([
    ['an unpinned identity', '@publisher/review-guardrails', /exact version and digest/],
    ['a version without a digest', '@publisher/review-guardrails@1.2.0', /exact version and digest/],
    ['an invalid version', `@publisher/review-guardrails@latest@sha256:${'a'.repeat(64)}`, /exact version/],
    ['a malformed identity', 'review-guardrails', /is invalid/],
    ['the reserved publisher', `@agentkit/kit@1.0.0@sha256:${'a'.repeat(64)}`, /reserved/],
    ['a reserved alias', `@publisher/ak-tools@1.0.0@sha256:${'a'.repeat(64)}`, /reserved/],
  ])('refuses %s', (_label, ref, pattern) => {
    expect(() => parseConfig({ ...base, SKILLX_PACKAGES: ref }, { version: '1' })).toThrow(pattern);
  });

  it('refuses two pins of one package', () => {
    const other = `@publisher/review-guardrails@1.3.0@sha256:${'b'.repeat(64)}`;
    expect(() => parseConfig({ ...base, SKILLX_PACKAGES: `${PIN},${other}` }, { version: '1' })).toThrow(
      /more than once/,
    );
  });

  it.each(['http://registry.example', 'https://registry.example/api', 'https://127.0.0.1', 'not a url'])(
    'refuses the registry URL %s',
    (url) => {
      expect(() => parseConfig({ ...base, SKILLX_PACKAGES: PIN, SKILLX_BASE_URL: url }, { version: '1' })).toThrow(
        /SKILLX_BASE_URL is invalid/,
      );
    },
  );

  it('refuses a registry URL without packages', () => {
    expect(() => parseConfig({ ...base, SKILLX_BASE_URL: 'https://registry.example' }, { version: '1' })).toThrow(
      /SKILLX_PACKAGES is empty/,
    );
  });
});
